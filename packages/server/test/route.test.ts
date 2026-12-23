import { describe, it, expect, vi, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import {
  RouteTimeoutError,
  buildFreeroutingArgs,
  buildFreeroutingConfig,
  createRouteProgressParser,
  ensureFreerouting,
  parseRouteLine,
  resolveRouteThreads,
  resolveRouteTimeoutMs,
  runFreerouting,
  type RouteProgress,
} from '../src/route.js';

// Real freerouting stdout lines (id prefix included, since the parser must NOT
// depend on it). Backslash in the "[SESSION\JOB]" prefix is escaped for JS.
const LINE_START = "[F9645E\\C0D71A] Starting routing of 'blinker' on 15 threads...";
const LINE_PASS =
  "[F9645E\\C0D71A] Auto-router pass #1 on board 'x' was completed in 0.27 seconds with the score of 942.92 (4 unrouted).";
const LINE_SESSION =
  '[F9645E\\C0D71A] Auto-router session completed: started with 25 unrouted nets, completed in 0.38 seconds, final score: 958.44 (3 unrouted).';

describe('parseRouteLine', () => {
  it('parses a "starting" line with the thread count', () => {
    expect(parseRouteLine(LINE_START)).toEqual({ kind: 'started', threads: 15 });
  });

  it('parses a per-pass line (pass number, score, unrouted)', () => {
    expect(parseRouteLine(LINE_PASS)).toEqual({ kind: 'pass', pass: 1, score: 942.92, unrouted: 4 });
  });

  it('parses a session-completed line (final score, unrouted)', () => {
    expect(parseRouteLine(LINE_SESSION)).toEqual({ kind: 'session-done', score: 958.44, unrouted: 3 });
  });

  // Freerouting 2.6 reworded every line the parser keys on.
  it('parses the Freerouting 2.6 wording of the same three lines', () => {
    expect(
      parseRouteLine("[63C9DA\\D3F2D2] Auto-routing stage started on board 'aa' with baseline score 573.33 for 8 unrouted items."),
    ).toEqual({ kind: 'started' });
    expect(
      parseRouteLine(
        "[63C9DA\\D3F2D2] Auto-routing pass #3 on board 'aa' was completed in 2.74 seconds with score 987.42 (2 unrouted and 1 violation), using 19.11 CPU seconds.",
      ),
    ).toEqual({ kind: 'pass', pass: 3, score: 987.42, unrouted: 2 });
    expect(
      parseRouteLine(
        '[63C9DA\\D3F2D2] Auto-routing stage completed: started with 212 unrouted nets, completed in 23.51 seconds, final score: 1000.00 (0 unrouted and 1 violation), using 22.08 total CPU seconds.',
      ),
    ).toEqual({ kind: 'session-done', score: 1000, unrouted: 0 });
  });

  it('does not take a 2.6 fanout pass, or the end of the fanout stage, for a router pass', () => {
    expect(
      parseRouteLine("[63C9DA\\D3F2D2] Fanout pass #2 on board 'aa' completed in 0.59 seconds with 14 SMD pins fanouted, 2 not routed."),
    ).toBeNull();
    expect(
      parseRouteLine('[63C9DA\\D3F2D2] Fanout stage completed: started with 304 total SMD pins, completed in 6.09 seconds.'),
    ).toBeNull();
  });

  it('returns null for lines it does not recognise', () => {
    expect(parseRouteLine('[..] Reading DSN file...')).toBeNull();
    expect(parseRouteLine('')).toBeNull();
  });
});

describe('createRouteProgressParser (line buffering)', () => {
  it('emits one event per line even when chunks split lines mid-token', () => {
    const events: RouteProgress[] = [];
    const p = createRouteProgressParser((ev) => events.push(ev));
    // Deliberately split every line across a chunk boundary.
    p.push(LINE_START.slice(0, 30));
    p.push(LINE_START.slice(30) + '\n' + LINE_PASS.slice(0, 20));
    p.push(LINE_PASS.slice(20) + '\n' + LINE_SESSION.slice(0, 40));
    p.push(LINE_SESSION.slice(40) + '\n');
    expect(events).toEqual([
      { kind: 'started', threads: 15 },
      { kind: 'pass', pass: 1, score: 942.92, unrouted: 4 },
      { kind: 'session-done', score: 958.44, unrouted: 3 },
    ]);
  });

  it('does not emit a partial line until its newline arrives; flush() drains the tail', () => {
    const events: RouteProgress[] = [];
    const p = createRouteProgressParser((ev) => events.push(ev));
    p.push(LINE_PASS); // no trailing newline yet
    expect(events).toEqual([]); // still buffered
    p.flush();
    expect(events).toEqual([{ kind: 'pass', pass: 1, score: 942.92, unrouted: 4 }]);
  });
});

describe('ensureFreerouting jar validation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rejects and cleans up an invalid (too small / non-zip) download', async () => {
    // Fresh path that does not exist yet, so ensureFreerouting attempts a download.
    const jarPath = join(tmpdir(), `flamingo-jar-test-${randomUUID()}.jar`);
    const releases = {
      tag_name: 'v9.9.9',
      assets: [
        { name: 'freerouting-9.9.9.jar', browser_download_url: 'https://example.invalid/f.jar' },
      ],
    };
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes('api.github.com')) {
        return new Response(JSON.stringify(releases), { status: 200 });
      }
      // The "jar": a tiny HTML error page — not a PK zip, and well under 1MB.
      return new Response('<html>not a jar</html>', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(ensureFreerouting(jarPath)).rejects.toThrow(/invalid|retry|github/i);
    // No jar was committed at the target path (the temp file was removed).
    await expect(stat(jarPath)).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Threads, timeout and the timeout error. No JVM: `java` is a shell script
// (test/fixtures/fake-java.sh) that records its arguments and the config it
// was given, prints Freerouting 2.6 progress lines, and either writes an SES
// or hangs with a child process of its own.
// ---------------------------------------------------------------------------

const FAKE_JAVA = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-java.sh');
const posixOnly = process.platform === 'win32' ? describe.skip : describe;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('route threads / timeout resolution', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to one thread; FLAMINGO_ROUTE_THREADS and the per-call option raise it, the option winning', () => {
    vi.stubEnv('FLAMINGO_ROUTE_THREADS', '');
    expect(resolveRouteThreads()).toBe(1);
    vi.stubEnv('FLAMINGO_ROUTE_THREADS', '6');
    expect(resolveRouteThreads()).toBe(6);
    expect(resolveRouteThreads(3)).toBe(3);
    vi.stubEnv('FLAMINGO_ROUTE_THREADS', 'lots');
    expect(resolveRouteThreads()).toBe(1);
    expect(resolveRouteThreads(0)).toBe(1);
  });

  it('timeout: per-call option, else FLAMINGO_ROUTE_TIMEOUT_MS, else 300 s', () => {
    vi.stubEnv('FLAMINGO_ROUTE_TIMEOUT_MS', '');
    expect(resolveRouteTimeoutMs()).toBe(300_000);
    vi.stubEnv('FLAMINGO_ROUTE_TIMEOUT_MS', '900000');
    expect(resolveRouteTimeoutMs()).toBe(900_000);
    expect(resolveRouteTimeoutMs(1500)).toBe(1500);
  });

  it('the config and command line carry the thread count; one thread turns multi_threading off', () => {
    const one = buildFreeroutingConfig('/tmp/x') as {
      router: { max_threads: number; optimizer: { enabled: boolean } };
      feature_flags: { multi_threading: boolean };
    };
    expect(one.router.max_threads).toBe(1);
    expect(one.feature_flags.multi_threading).toBe(false);
    expect(one.router.optimizer.enabled).toBe(false);
    const four = buildFreeroutingConfig('/tmp/x', 4) as typeof one;
    expect(four.router.max_threads).toBe(4);
    expect(four.feature_flags.multi_threading).toBe(true);
    expect(four.router.optimizer.enabled).toBe(false);

    const args = buildFreeroutingArgs({ jar: 'f.jar', inPath: 'in.dsn', outPath: 'out.ses', passes: 7, threads: 4 });
    expect(args).toEqual(['-Djava.awt.headless=true', '-jar', 'f.jar', '-de', 'in.dsn', '-do', 'out.ses', '-mp', '7', '-mt', '4']);
  });
});

posixOnly('runFreerouting with a fake java', () => {
  let rec = '';
  const setup = async (mode: 'ok' | 'hang' | 'quiet'): Promise<void> => {
    rec = await mkdtemp(join(tmpdir(), 'flamingo-fake-java-'));
    vi.stubEnv('FAKE_JAVA_DIR', rec);
    vi.stubEnv('FAKE_JAVA_MODE', mode);
    vi.stubEnv('FLAMINGO_ROUTE_THREADS', '');
    vi.stubEnv('FLAMINGO_ROUTE_TIMEOUT_MS', '');
  };
  const recorded = async (): Promise<{ args: string[]; config: Record<string, any> }> => ({
    args: (await readFile(join(rec, 'args.txt'), 'utf8')).trim().split('\n'),
    config: JSON.parse(await readFile(join(rec, 'freerouting.json'), 'utf8')),
  });
  const flagValue = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (rec) await rm(rec, { recursive: true, force: true });
    rec = '';
  });

  it('runs single-threaded by default and returns the SES', async () => {
    await setup('ok');
    const events: RouteProgress[] = [];
    const ses = await runFreerouting('(pcb x)', { java: FAKE_JAVA, jarPath: 'fake.jar', onProgress: (ev) => events.push(ev) });
    expect(ses).toContain('(session in');

    const { args, config } = await recorded();
    expect(args[0]).toBe('-Djava.awt.headless=true');
    expect(flagValue(args, '-jar')).toBe('fake.jar');
    expect(flagValue(args, '-mp')).toBe('20');
    expect(flagValue(args, '-mt')).toBe('1');
    expect(config.router.max_threads).toBe(1);
    expect(config.feature_flags.multi_threading).toBe(false);
    expect(config.router.optimizer.enabled).toBe(false);
    // Nothing that would make the result depend on the clock or a seed is set.
    expect(config.router.job_timeout).toBeUndefined();

    // The fanout pass is not reported as a router pass.
    expect(events).toEqual([
      { kind: 'started' },
      { kind: 'pass', pass: 1, score: 905.66, unrouted: 15 },
      { kind: 'pass', pass: 2, score: 949.69, unrouted: 8 },
      { kind: 'session-done', score: 1000, unrouted: 0 },
    ]);
  });

  it('passes the per-call passes and threads through, the option beating FLAMINGO_ROUTE_THREADS', async () => {
    await setup('ok');
    vi.stubEnv('FLAMINGO_ROUTE_THREADS', '8');
    await runFreerouting('(pcb x)', { java: FAKE_JAVA, jarPath: 'fake.jar', passes: 5, threads: 4 });
    let { args, config } = await recorded();
    expect(flagValue(args, '-mp')).toBe('5');
    expect(flagValue(args, '-mt')).toBe('4');
    expect(config.router.max_threads).toBe(4);
    expect(config.feature_flags.multi_threading).toBe(true);

    await runFreerouting('(pcb x)', { java: FAKE_JAVA, jarPath: 'fake.jar' });
    ({ args, config } = await recorded());
    expect(flagValue(args, '-mt')).toBe('8');
    expect(config.router.max_threads).toBe(8);
  });

  it('on timeout throws a RouteTimeoutError saying how far it got, and leaves no process behind', async () => {
    await setup('hang');
    const t0 = Date.now();
    // No onProgress: the last pass must be tracked regardless.
    const err = await runFreerouting('(pcb x)', { java: FAKE_JAVA, jarPath: 'fake.jar', timeoutMs: 700, passes: 20 }).then(
      () => null,
      (e: unknown) => e,
    );
    const waited = Date.now() - t0;

    expect(err).toBeInstanceOf(RouteTimeoutError);
    const e = err as RouteTimeoutError;
    expect(e.name).toBe('RouteTimeoutError');
    expect(e.timeoutMs).toBe(700);
    expect(e.lastPass).toBe(2);
    expect(e.lastUnrouted).toBe(8);
    expect(e.elapsedMs).toBeGreaterThanOrEqual(700);
    expect(e.elapsedMs).toBeLessThan(4000);
    expect(e.message).toBe(
      'Freerouting was stopped after 0.7 s (timeout) after pass 2 of 20 with 8 connections still unrouted; ' +
        'nothing was applied. Raise timeoutMs / FLAMINGO_ROUTE_TIMEOUT_MS or lower passes.',
    );

    // The script's own child (standing in for a JVM behind a launcher script)
    // held the stdout pipe. It was killed with the script: the call came back
    // promptly instead of waiting out the 60 s sleep or the 5 s grace timer...
    expect(waited).toBeLessThan(4000);
    // ...and the pid is gone.
    const childPid = Number((await readFile(join(rec, 'child.pid'), 'utf8')).trim());
    expect(childPid).toBeGreaterThan(0);
    for (let i = 0; i < 40 && alive(childPid); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(childPid)).toBe(false);
  });

  it('takes its default timeout from FLAMINGO_ROUTE_TIMEOUT_MS, and says so when no pass finished', async () => {
    await setup('quiet');
    vi.stubEnv('FLAMINGO_ROUTE_TIMEOUT_MS', '500');
    const err = await runFreerouting('(pcb x)', { java: FAKE_JAVA, jarPath: 'fake.jar' }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RouteTimeoutError);
    const e = err as RouteTimeoutError;
    expect(e.timeoutMs).toBe(500);
    expect(e.lastPass).toBeUndefined();
    expect(e.lastUnrouted).toBeUndefined();
    expect(e.message).toBe(
      'Freerouting was stopped after 0.5 s (timeout) before the first routing pass finished; ' +
        'nothing was applied. Raise timeoutMs / FLAMINGO_ROUTE_TIMEOUT_MS or lower passes.',
    );
  });
});

describe('RouteTimeoutError', () => {
  it('words whole seconds, a single connection, and an unknown unrouted count', () => {
    expect(new RouteTimeoutError({ timeoutMs: 300_000, elapsedMs: 300_012, lastPass: 7, lastUnrouted: 12 }).message).toBe(
      'Freerouting was stopped after 300 s (timeout) after pass 7 with 12 connections still unrouted; ' +
        'nothing was applied. Raise timeoutMs / FLAMINGO_ROUTE_TIMEOUT_MS or lower passes.',
    );
    expect(new RouteTimeoutError({ timeoutMs: 60_000, elapsedMs: 60_001, lastPass: 1, lastUnrouted: 1 }).message).toContain(
      'after pass 1 with 1 connection still unrouted;',
    );
    const e = new RouteTimeoutError({ timeoutMs: 60_000, elapsedMs: 60_001, lastPass: 4 });
    expect(e.message).toContain('(timeout) after pass 4; nothing was applied.');
    expect(e).toBeInstanceOf(Error);
    expect(e.elapsedMs).toBe(60_001);
  });
});
