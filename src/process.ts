import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
export function scratchContract(
  dev: bigint,
  staging: bigint,
  root: bigint,
  total: bigint,
  free: bigint,
) {
  if (dev === root || dev !== staging || total > 8n * 1024n ** 3n || free < 256n * 1024n ** 2n)
    throw Error(
      'Self-hosted scratch must share a separate bounded 256 MiB–8 GiB filesystem for TMPDIR and RUNNER_TEMP',
    );
}
export async function checkScratch(staging: string) {
  const [work, art, root, fs] = await Promise.all([
    stat(tmpdir(), { bigint: true }),
    stat(staging, { bigint: true }),
    stat('/', { bigint: true }),
    statfs(tmpdir(), { bigint: true }),
  ]);
  scratchContract(work.dev, art.dev, root.dev, fs.bsize * fs.blocks, fs.bsize * fs.bavail);
}
export async function temporary<T>(tag: string, fn: (dir: string) => Promise<T>) {
  const d = await mkdtemp(join(tmpdir(), 'pr-worker-' + tag + '-'));
  try {
    return await fn(d);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
}
type Opt = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  ms?: number;
  limit?: number;
  signal?: AbortSignal;
  ok?: number[];
  onLine?: (s: string) => void;
  discardOutput?: boolean;
};
export const minimalEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
  LANG: 'C.UTF-8',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
});
export async function run(
  bin: string,
  argv: string[],
  o: Opt = {},
): Promise<{ out: Buffer; err: Buffer; code: number }> {
  if (o.signal?.aborted) throw Error('Cancelled');
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, argv, {
      cwd: o.cwd,
      env: o.env ?? minimalEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let reason: Error | undefined;
    let force: NodeJS.Timeout | undefined;
    const terminate = (sig: NodeJS.Signals) => {
      if (!proc.pid) return;
      try {
        process.kill(process.platform === 'win32' ? proc.pid : -proc.pid, sig);
      } catch {}
    };
    const stop = (e: Error) => {
      if (!reason) {
        reason = e;
        terminate('SIGTERM');
        force = setTimeout(() => terminate('SIGKILL'), 1500);
        force.unref();
      }
    };
    const cancel = () => stop(Error('Cancelled'));
    const deadline = setTimeout(() => stop(Error('Timed out: ' + bin)), o.ms ?? 60000);
    deadline.unref();
    const limit = o.limit ?? 8 * 1024 * 1024;
    let bytes = 0,
      stash = '';
    const out: Buffer[] = [],
      err: Buffer[] = [];
    function chunk(b: Buffer, dst: Buffer[]) {
      bytes += b.length;
      if (bytes > limit) {
        stop(Error('Process output limit exceeded'));
        return;
      }
      if (!o.discardOutput) dst.push(b);
      if (dst === out && o.onLine) {
        stash += b.toString();
        let i;
        while ((i = stash.indexOf('\n')) !== -1) {
          const line = stash.slice(0, i);
          stash = stash.slice(i + 1);
          try {
            o.onLine(line);
          } catch (e) {
            stop(e instanceof Error ? e : Error('Invalid event'));
          }
        }
      }
    }
    proc.stdout.on('data', (b) => chunk(b, out));
    proc.stderr.on('data', (b) => chunk(b, err));
    o.signal?.addEventListener('abort', cancel, { once: true });
    const clean = () => {
      clearTimeout(deadline);
      if (force) clearTimeout(force);
      o.signal?.removeEventListener('abort', cancel);
    };
    proc.once('error', (e) => {
      clean();
      reject(e);
    });
    proc.once('close', (code) => {
      clean();
      terminate('SIGKILL');
      if (reason) return reject(reason);
      if (!(o.ok ?? [0]).includes(code ?? -1))
        return reject(Error(bin + ' exited ' + String(code)));
      resolve({ out: Buffer.concat(out), err: Buffer.concat(err), code: code ?? -1 });
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(o.input ?? '');
  });
}
export const NODE_IMAGE =
  'node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202';
export const BASE_IMAGE =
  'debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c';
export async function container(image: string, args: string[], argv: string[], o: Opt = {}) {
  const name = 'pr-worker-' + randomUUID();
  try {
    return await run(
      'docker',
      [
        'run',
        '--rm',
        '--init',
        ...(/^[a-f0-9-]{36}$/.test(process.env.WORKER_BENCH_TAG ?? '')
          ? ['--label', 'pr-worker.benchmark=' + process.env.WORKER_BENCH_TAG]
          : []),
        '--name',
        name,
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--read-only',
        '--pids-limit',
        '192',
        '--memory',
        '2g',
        '--cpus',
        '2',
        '--tmpfs',
        '/tmp:rw,nosuid,nodev,size=384m',
        '--user',
        String(process.getuid?.() ?? 1000) + ':' + String(process.getgid?.() ?? 1000),
        ...args,
        image,
        ...argv,
      ],
      o,
    );
  } finally {
    await run('docker', ['rm', '-f', name], { ms: 7000, ok: [0, 1] }).catch(() => {});
  }
}
export async function onSignal<T>(fn: (sig: AbortSignal) => Promise<T>) {
  const c = new AbortController();
  const stop = () => c.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    return await fn(c.signal);
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
