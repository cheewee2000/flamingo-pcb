/**
 * Freerouting runner.
 *
 * Locates a Java runtime and the freerouting.jar (downloading the jar from
 * GitHub releases on first use), then runs freerouting in batch mode over a
 * Specctra DSN and returns the resulting SES text.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const FLAMINGO_DIR = join(homedir(), '.flamingo');
const JAR_PATH = join(FLAMINGO_DIR, 'freerouting.jar');
const RELEASES_API = 'https://api.github.com/repos/freerouting/freerouting/releases/latest';
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_PASSES = 20;
/**
 * Freerouting worker threads. 1 keeps the run on the one code path that was
 * measured to be reproducible (see FREEROUTING_CONFIG); more is an opt-in.
 */
const DEFAULT_THREADS = 1;
/** How long to wait for the killed process to close its pipes before giving up on it. */
const KILL_GRACE_MS = 5_000;

export interface RunFreeroutingOptions {
  /** Max auto-router passes (`-mp`). Default 20. */
  passes?: number;
  /** Override the jar path (tests). */
  jarPath?: string;
  /** Override the java binary (tests). */
  java?: string;
  /**
   * Wall-clock limit for the whole Freerouting process, in ms. When it expires
   * the process tree is killed and a `RouteTimeoutError` is thrown; no partial
   * result is returned. Default: `FLAMINGO_ROUTE_TIMEOUT_MS`, else 300000.
   */
  timeoutMs?: number;
  /**
   * Freerouting thread-pool size (`router.max_threads` / `-mt`). Default:
   * `FLAMINGO_ROUTE_THREADS`, else 1 (deterministic).
   */
  threads?: number;
  /** Live progress parsed from freerouting's stdout (started / per-pass / session-done). */
  onProgress?: (ev: RouteProgress) => void;
}

// ---------------------------------------------------------------------------
// Live progress parsing
//
// Freerouting emits INFO lines to stdout during routing. We line-buffer the
// stdout stream (chunks split lines) and pull structured events out of the
// recognised lines. Regexes stay tolerant -- they match on the salient
// keywords/numbers, NOT the "[SESSION\JOB]" id prefix, whose format varies.
// Sample lines:
//   [F9645E\C0D71A] Starting routing of 'blinker' on 15 threads...
//   [..] Auto-router pass #1 on board '…' was completed in 0.27 seconds with the score of 942.92 (4 unrouted).
//   [..] Auto-router session completed: started with 25 unrouted nets, completed in 0.38 seconds, final score: 958.44 (3 unrouted).
// Freerouting 2.6 renamed them ("Auto-routing", "stage", "with score") and
// added a fanout stage whose "Fanout pass #N" lines are NOT router passes:
//   [..] Auto-routing stage started on board '…' with baseline score 573.33 for 8 unrouted items.
//   [..] Auto-routing pass #1 on board '…' was completed in 6.92 seconds with score 905.66 (15 unrouted and 1 violation), using …
//   [..] Auto-routing stage completed: started with 212 unrouted nets, completed in 23.51 seconds, final score: 1000.00 (0 unrouted and 1 violation), using …
// Both generations are recognised.
// ---------------------------------------------------------------------------

export type RouteProgress =
  | { kind: 'started'; threads?: number }
  | { kind: 'pass'; pass: number; score?: number; unrouted?: number }
  | { kind: 'session-done'; score?: number; unrouted?: number };

/** Parse a single freerouting stdout line into a progress event, or null if it isn't one we track. */
export function parseRouteLine(line: string): RouteProgress | null {
  const score = (): number | undefined => {
    const m = /(?:score of|final score:|with score)\s*([0-9]+(?:\.[0-9]+)?)/i.exec(line);
    return m ? Number(m[1]) : undefined;
  };
  const unrouted = (): number | undefined => {
    const m = /\(\s*([0-9]+)\s*unrouted/i.exec(line);
    return m ? Number(m[1]) : undefined;
  };

  if (/session\s+completed|auto-?routing\s+stage\s+completed/i.test(line)) {
    return { kind: 'session-done', score: score(), unrouted: unrouted() };
  }
  const pass = /auto-?rout(?:er|ing)\s+pass\s*#?\s*([0-9]+)/i.exec(line);
  if (pass) {
    return { kind: 'pass', pass: Number(pass[1]), score: score(), unrouted: unrouted() };
  }
  if (/starting\s+routing|auto-?routing\s+stage\s+started/i.test(line)) {
    const t = /on\s+([0-9]+)\s+threads?/i.exec(line);
    return t ? { kind: 'started', threads: Number(t[1]) } : { kind: 'started' };
  }
  return null;
}

/**
 * Line-buffering wrapper over `parseRouteLine`: feed it raw stdout chunks (which
 * can split a line across two chunks) via `push`, and `flush` any trailing
 * partial line when the stream ends. Emits a progress event per recognised line.
 */
export function createRouteProgressParser(onProgress: (ev: RouteProgress) => void): {
  push(chunk: string): void;
  flush(): void;
} {
  let buf = '';
  const handle = (line: string): void => {
    const ev = parseRouteLine(line);
    if (ev) onProgress(ev);
  };
  return {
    push(chunk: string): void {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        handle(buf.slice(0, idx).replace(/\r$/, ''));
        buf = buf.slice(idx + 1);
      }
    },
    flush(): void {
      if (buf.length > 0) {
        handle(buf.replace(/\r$/, ''));
        buf = '';
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Java location
// ---------------------------------------------------------------------------

function javaWorks(bin: string): boolean {
  try {
    const r = spawnSync(bin, ['-version'], { stdio: 'ignore' });
    return r.status === 0;
  } catch {
    return false;
  }
}

/**
 * Locate a usable `java` binary, or null if none is found. Tries, in order:
 * $JAVA_HOME/bin/java, `java` on PATH, and the standard Homebrew openjdk
 * locations (Apple Silicon then Intel).
 */
export function findJava(): string | null {
  const candidates: string[] = [];
  if (process.env.JAVA_HOME) candidates.push(join(process.env.JAVA_HOME, 'bin', 'java'));
  candidates.push('java');
  candidates.push('/opt/homebrew/opt/openjdk/bin/java');
  candidates.push('/usr/local/opt/openjdk/bin/java');
  for (const c of candidates) {
    if (javaWorks(c)) return c;
  }
  return null;
}

const JAVA_INSTALL_HINT =
  'Java runtime not found. Install it with:\n' +
  '  brew install openjdk\n' +
  '(openjdk is keg-only; either add /opt/homebrew/opt/openjdk/bin to PATH or set ' +
  'JAVA_HOME=/opt/homebrew/opt/openjdk).';

// ---------------------------------------------------------------------------
// Headless configuration
// ---------------------------------------------------------------------------

/**
 * Freerouting 2.x is GUI/analytics-first and, run naively in batch mode, hangs
 * in two places that make it unusable as a subprocess:
 *
 *  1. On startup it POSTs a telemetry "app started" event; with no reachable
 *     analytics server that call blocks before routing ever begins.
 *  2. After the auto-router converges it runs a *route optimizer* pass whose
 *     batch loop can deadlock and never return — so the job never reaches the
 *     COMPLETED state, the SES output is never written, and the process spins
 *     forever (empirically reproduced with v2.2.4 on JDK 26).
 *
 * We neutralise both by pointing freerouting at a throwaway user-data dir that
 * contains a `freerouting.json` disabling the GUI, analytics and the optimizer.
 * The auto-router alone fully connects the board (the optimizer only shortens
 * traces / removes vias), which is all we need. `profile.id` must be a real
 * UUID and the profile block must be present, or freerouting NPEs on a null
 * userId. Analytics is also disabled via env var as belt-and-suspenders.
 *
 * Caveat: `gui.enabled: false` here is aspirational — 2.2.4 resets it to true
 * on load whenever a display is available, so the real GUI suppression is the
 * `-Djava.awt.headless=true` JVM flag passed in `runFreerouting` (see the
 * comment there). The optimizer/analytics settings in this file DO merge and
 * take effect.
 *
 * Determinism (measured on v2.6.0, the jar `ensureFreerouting` fetched in
 * Dec 2026): with the optimizer off, the same DSN gives a byte-identical SES
 * on every run, on an idle machine and on a CPU-starved one, whatever the
 * thread setting -- 2.6.0 logs "autorouter pass is single-threaded" and
 * `router.max_threads` only sizes the (disabled) optimizer pool. Threads are
 * pinned to 1 by default anyway, because older jars did route on several
 * threads and a newer one may again, and a thread pool is the one setting here
 * that can reorder work. There is a seed, `router.autorouter.item_order_seed`:
 * each value shuffles the routing order its own repeatable way (0, 1 and 7
 * gave three different boards; 1 twice gave the same one), and leaving it out,
 * as here, keeps the unshuffled order, which is just as repeatable. Do not add
 * it without meaning to change every routed board. What is NOT reproducible is anything
 * cut short by a wall clock: Freerouting's own `router.job_timeout` (default
 * 12 h, left alone) stops gracefully and writes whatever it has, so its
 * result would depend on machine load. Our timeout therefore kills the run and
 * throws instead of returning a partial board.
 */
const FREEROUTING_CONFIG = {
  profile: { id: '00000000-0000-4000-8000-000000000000', email: '', allow_telemetry: false, allow_contact: false },
  gui: { enabled: false, input_directory: '', dialog_confirmation_timeout: 5 },
  router: { optimizer: { enabled: false }, scoring: {} },
  usage_and_diagnostic_data: { disable_analytics: true },
  feature_flags: { multi_threading: false, inspection_mode: false, other_menu: false, save_jobs: false },
  api_server: { enabled: false },
};

function positiveInt(v: unknown): number | undefined {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined;
}

/** Thread count for a run: the per-call option, else `FLAMINGO_ROUTE_THREADS`, else 1. */
export function resolveRouteThreads(threads?: number): number {
  return positiveInt(threads) ?? positiveInt(process.env.FLAMINGO_ROUTE_THREADS) ?? DEFAULT_THREADS;
}

/** Timeout for a run: the per-call option, else `FLAMINGO_ROUTE_TIMEOUT_MS`, else 300000. */
export function resolveRouteTimeoutMs(timeoutMs?: number): number {
  return positiveInt(timeoutMs) ?? positiveInt(process.env.FLAMINGO_ROUTE_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS;
}

/** The freerouting.json for one run (exported for tests). */
export function buildFreeroutingConfig(dir: string, threads: number = DEFAULT_THREADS): Record<string, unknown> {
  return {
    ...FREEROUTING_CONFIG,
    router: { ...FREEROUTING_CONFIG.router, max_threads: threads },
    feature_flags: { ...FREEROUTING_CONFIG.feature_flags, multi_threading: threads > 1 },
    logging: { console: { enabled: true, level: 'INFO' }, file: { enabled: false, level: 'INFO', location: join(dir, 'freerouting.log') } },
  };
}

/**
 * The java command line for one run (exported for tests). `-mp` / `-mt` are
 * the spellings every 2.x jar accepts (2.6 warns that they are deprecated but
 * still maps them to `router.autorouter.max_passes` / `router.max_threads`).
 */
export function buildFreeroutingArgs(o: { jar: string; inPath: string; outPath: string; passes: number; threads: number }): string[] {
  // -Djava.awt.headless=true is load-bearing: freerouting 2.2.4 ignores the
  // config's `gui.enabled: false` whenever a display is available (it resets
  // it to true on load), pops a real window plus a modal "start routing (5…)"
  // countdown dialog, and routes via the GUI path — costing ~5s per run and
  // stealing focus. With AWT headless the GUI init fails cleanly and
  // freerouting falls back to its true CLI scheduler, starting the route
  // ~1s after launch (verified against v2.2.4 with thread dumps).
  return [
    '-Djava.awt.headless=true',
    '-jar', o.jar,
    '-de', o.inPath,
    '-do', o.outPath,
    '-mp', String(o.passes),
    '-mt', String(o.threads),
  ];
}

/** Write the headless freerouting.json into `dir` and return the env for the run. */
async function writeFreeroutingConfig(dir: string, threads: number): Promise<NodeJS.ProcessEnv> {
  const config = buildFreeroutingConfig(dir, threads);
  await writeFile(join(dir, 'freerouting.json'), JSON.stringify(config, null, 2), 'utf8');
  return {
    ...process.env,
    FREEROUTING__USER_DATA_PATH: dir,
    FREEROUTING__USAGE_AND_DIAGNOSTIC_DATA__DISABLE_ANALYTICS: 'true',
  };
}

// ---------------------------------------------------------------------------
// freerouting.jar acquisition
// ---------------------------------------------------------------------------

interface GithubAsset {
  name: string;
  browser_download_url: string;
}

/**
 * Ensure freerouting.jar exists at ~/.flamingo/freerouting.jar, downloading
 * the latest release asset from GitHub if missing. Returns the jar path.
 */
export async function ensureFreerouting(jarPath: string = JAR_PATH): Promise<string> {
  if (existsSync(jarPath)) return jarPath;

  console.error('[flamingo] freerouting.jar not found — fetching latest release info...');
  const res = await fetch(RELEASES_API, {
    headers: { 'User-Agent': 'flamingo', Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) {
    throw new Error(`failed to query freerouting releases: HTTP ${res.status}`);
  }
  const release = (await res.json()) as { tag_name?: string; assets?: GithubAsset[] };
  const assets = release.assets ?? [];
  // Prefer a plain `freerouting-<version>.jar` (skip anything else).
  const asset =
    assets.find((a) => /^freerouting-.*\.jar$/.test(a.name)) ??
    assets.find((a) => /\.jar$/.test(a.name));
  if (!asset) {
    throw new Error('no .jar asset found in the latest freerouting release');
  }
  console.error(
    `[flamingo] downloading ${asset.name} (${release.tag_name ?? '?'})...`,
  );

  await mkdir(FLAMINGO_DIR, { recursive: true });
  const dl = await fetch(asset.browser_download_url, {
    headers: { 'User-Agent': 'flamingo' },
    redirect: 'follow',
  });
  if (!dl.ok || !dl.body) {
    throw new Error(`failed to download ${asset.name}: HTTP ${dl.status}`);
  }
  const tmpPath = `${jarPath}.tmp-${randomUUID()}`;
  await pipeline(Readable.fromWeb(dl.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(tmpPath));

  // Validate the download before committing it: a jar is a zip, so it must
  // start with the PK\x03\x04 local-file-header magic and be a plausible size.
  // A truncated download or an HTML error page would otherwise be renamed into
  // place and fail cryptically every run thereafter.
  try {
    const info = await stat(tmpPath);
    const fh = await open(tmpPath, 'r');
    let magic: Buffer;
    try {
      magic = Buffer.alloc(4);
      await fh.read(magic, 0, 4, 0);
    } finally {
      await fh.close();
    }
    const isZip = magic[0] === 0x50 && magic[1] === 0x4b && magic[2] === 0x03 && magic[3] === 0x04;
    if (!isZip || info.size <= 1_000_000) {
      throw new Error(
        `downloaded ${asset.name} looks invalid ` +
          `(${info.size} bytes, magic ${magic.toString('hex')}; expected a >1MB zip/jar). ` +
          'Delete any partial ~/.flamingo/freerouting.jar and retry; if it persists, ' +
          'download the jar manually from https://github.com/freerouting/freerouting/releases.',
      );
    }
  } catch (err) {
    await rm(tmpPath, { force: true });
    throw err;
  }

  await rename(tmpPath, jarPath);
  console.error(`[flamingo] saved freerouting.jar to ${jarPath}`);
  return jarPath;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function tail(s: string, max = 2000): string {
  return s.length > max ? s.slice(-max) : s;
}

/**
 * Thrown when the timeout kills Freerouting. Nothing is returned from such a
 * run: a board cut off mid-pass depends on how fast the machine happened to
 * be, so it is never handed back as if it were a result.
 */
export class RouteTimeoutError extends Error {
  /** The limit that expired, in ms. */
  readonly timeoutMs: number;
  /** Last auto-router pass Freerouting reported as completed, if any. */
  readonly lastPass?: number;
  /** Connections still unrouted after that pass, if reported. */
  readonly lastUnrouted?: number;
  /** Wall time from spawn to the kill, in ms. */
  readonly elapsedMs: number;

  constructor(info: { timeoutMs: number; elapsedMs: number; lastPass?: number; lastUnrouted?: number; passes?: number }) {
    const secs = (ms: number): string => `${Number((ms / 1000).toFixed(ms < 10_000 ? 1 : 0))} s`;
    let where: string;
    if (info.lastPass === undefined) {
      where = 'before the first routing pass finished';
    } else {
      const of = info.passes !== undefined ? ` of ${info.passes}` : '';
      const left =
        info.lastUnrouted === undefined
          ? ''
          : ` with ${info.lastUnrouted} connection${info.lastUnrouted === 1 ? '' : 's'} still unrouted`;
      where = `after pass ${info.lastPass}${of}${left}`;
    }
    super(
      `Freerouting was stopped after ${secs(info.timeoutMs)} (timeout) ${where}; nothing was applied. ` +
        'Raise timeoutMs / FLAMINGO_ROUTE_TIMEOUT_MS or lower passes.',
    );
    this.name = 'RouteTimeoutError';
    this.timeoutMs = info.timeoutMs;
    this.elapsedMs = info.elapsedMs;
    if (info.lastPass !== undefined) this.lastPass = info.lastPass;
    if (info.lastUnrouted !== undefined) this.lastUnrouted = info.lastUnrouted;
  }
}

/**
 * SIGKILL `child` and everything it started. `java` is normally one process,
 * but a launcher script (jenv/asdf shims, a wrapper that does not `exec`)
 * leaves the JVM as a grandchild that a plain `child.kill()` would orphan --
 * still routing, still holding our stdout pipe open. The process table is read
 * once with `ps`; the root dies first so it cannot start anything new.
 */
function killProcessTree(child: ChildProcess): void {
  const root = child.pid;
  const victims: number[] = [];
  if (root !== undefined && process.platform !== 'win32') {
    try {
      const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
      const kids = new Map<number, number[]>();
      for (const line of (ps.stdout ?? '').split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (!m) continue;
        const ppid = Number(m[2]);
        if (!kids.has(ppid)) kids.set(ppid, []);
        kids.get(ppid)!.push(Number(m[1]));
      }
      const queue = [root];
      while (queue.length > 0) {
        for (const k of kids.get(queue.shift()!) ?? []) {
          victims.push(k);
          queue.push(k);
        }
      }
    } catch {
      // no ps: fall through to killing the child alone
    }
  }
  child.kill('SIGKILL');
  for (const pid of victims) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/**
 * Run freerouting in batch mode on `dsn` and return the SES output text.
 * Writes the DSN into a fresh temp dir, spawns java, reads out.ses, and
 * cleans up. Throws with a helpful message if java is missing or no output is
 * produced, and a `RouteTimeoutError` if the timeout stops the run.
 */
export async function runFreerouting(
  dsn: string,
  opts: RunFreeroutingOptions = {},
): Promise<string> {
  const java = opts.java ?? findJava();
  if (!java) throw new Error(JAVA_INSTALL_HINT);

  const jar = opts.jarPath ?? (await ensureFreerouting());
  const passes = positiveInt(opts.passes) ?? DEFAULT_PASSES;
  const timeoutMs = resolveRouteTimeoutMs(opts.timeoutMs);
  const threads = resolveRouteThreads(opts.threads);

  const dir = await mkdtemp(join(tmpdir(), `flamingo-route-${randomUUID()}-`));
  const inPath = join(dir, 'in.dsn');
  const outPath = join(dir, 'out.ses');

  try {
    await writeFile(inPath, dsn, 'utf8');
    const env = await writeFreeroutingConfig(dir, threads);
    const args = buildFreeroutingArgs({ jar, inPath, outPath, passes, threads });

    // The last completed pass is tracked here whether or not the caller is
    // listening, so a timeout can say how far the run got.
    let lastPass: number | undefined;
    let lastUnrouted: number | undefined;
    const progress = createRouteProgressParser((ev) => {
      if (ev.kind === 'pass') {
        lastPass = ev.pass;
        lastUnrouted = ev.unrouted;
      }
      opts.onProgress?.(ev);
    });

    const ses = await new Promise<string>((resolve, reject) => {
      const startedAt = Date.now();
      const child = spawn(java, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const failTimedOut = (): void => {
        if (settled) return;
        settled = true;
        if (graceTimer) clearTimeout(graceTimer);
        reject(new RouteTimeoutError({ timeoutMs, elapsedMs: Date.now() - startedAt, lastPass, lastUnrouted, passes }));
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
        // 'close' waits for the stdio pipes; if something we could not see
        // still holds them, do not hang the caller on it.
        graceTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          failTimedOut();
        }, KILL_GRACE_MS);
      }, timeoutMs);

      child.stdout.on('data', (d: Buffer) => {
        const s = d.toString('utf8');
        stdout += s;
        progress.push(s);
      });
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        if (settled) return;
        settled = true;
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        progress.flush();
        if (timedOut) {
          failTimedOut();
          return;
        }
        if (settled) return;
        settled = true;
        readFile(outPath, 'utf8').then(
          (data) => {
            if (data.trim().length === 0) {
              reject(new Error(`freerouting produced an empty SES (exit ${code}). ${tail(stderr || stdout)}`));
            } else {
              resolve(data);
            }
          },
          () => {
            reject(
              new Error(
                `freerouting produced no output (exit ${code}). ${tail(stderr || stdout)}`,
              ),
            );
          },
        );
      });
    });
    return ses;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface RouteRunner {
  /**
   * `passes`: max auto-router passes. `timeoutMs`: wall-clock limit; when it
   * expires the run rejects with a `RouteTimeoutError` (default
   * `FLAMINGO_ROUTE_TIMEOUT_MS`, else 300000). `threads`: Freerouting threads
   * (default `FLAMINGO_ROUTE_THREADS`, else 1).
   */
  run(
    dsn: string,
    opts?: { passes?: number; timeoutMs?: number; threads?: number; onProgress?: (ev: RouteProgress) => void },
  ): Promise<string>;
}

/** The production runner: locate java + jar and run freerouting for real. */
export const defaultRouteRunner: RouteRunner = {
  run: (dsn, opts) => runFreerouting(dsn, opts),
};
