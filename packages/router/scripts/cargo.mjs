// Run cargo for this crate: the host's cargo when there is one, else the rust
// docker image (the binary it builds runs on the host when both are the same
// Linux; elsewhere install cargo). With neither, say so and succeed, so that
// "npm run build" still builds the rest: the server reports the path router as
// not built when a tool needs it.
//
//   node scripts/cargo.mjs build --release
//   FLAMINGO_ROUTER_DOCKER_IMAGE=rust:1-trixie   image to use (default: rust:1-trixie, only if already pulled)
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const crate = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const has = (cmd, a) => spawnSync(cmd, a, { stdio: 'ignore' }).status === 0;

if (has('cargo', ['--version'])) {
  process.exit(spawnSync('cargo', args, { cwd: crate, stdio: 'inherit' }).status ?? 1);
}

const image = process.env.FLAMINGO_ROUTER_DOCKER_IMAGE ?? 'rust:1-trixie';
const asked = process.env.FLAMINGO_ROUTER_DOCKER_IMAGE !== undefined;
if (process.platform === 'linux' && has('docker', ['version']) && (asked || has('docker', ['image', 'inspect', image]))) {
  const cargoHome = join(homedir(), '.cache', 'flamingo-cargo');
  mkdirSync(cargoHome, { recursive: true });
  const { uid, gid } = userInfo();
  const r = spawnSync(
    'docker',
    ['run', '--rm', '-u', `${uid}:${gid}`, '-v', `${crate}:/crate`, '-v', `${cargoHome}:/cargo`, '-e', 'CARGO_HOME=/cargo', '-w', '/crate', image, 'cargo', ...args],
    { stdio: 'inherit' },
  );
  process.exit(r.status ?? 1);
}

console.warn(
  '[flamingo-router] no cargo (and no local rust docker image): skipping "cargo ' + args.join(' ') + '".\n' +
    '  complete_nets and the locked-net joins of autoroute need this binary. Install Rust (https://rustup.rs)\n' +
    '  and run "npm run build -w @flamingo/router", or set FLAMINGO_ROUTER_BIN to a built flamingo-router.',
);
