// Opt-in local measurement on an isolated Linux Docker host with readable cgroup v2.
import { spawn, execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
const exec = promisify(execFile),
  tag = randomUUID(),
  results = {};
const value = async (f) => Number((await readFile(f, 'utf8')).trim());
const args = [
  ['OpenCode', 'integration/opencode.test.ts'],
  ['Browser', 'integration/preview.test.ts'],
  ['PR-Agent', 'integration/review.test.ts'],
];
for (const [name, file] of args) {
  const stats = new Map(),
    samples = new Map(),
    label = 'pr-worker.benchmark=' + tag;
  const start = performance.now(),
    p = spawn(process.execPath, ['--test', file], {
      env: {
        ...process.env,
        WORKER_RUN_ENGINE: '1',
        WORKER_RUN_VISUAL: '1',
        WORKER_RUN_REVIEW: '1',
        WORKER_BENCH_TAG: tag,
      },
      stdio: 'ignore',
    });
  let running = true;
  const done = new Promise((r) =>
    p.once('close', (code) => {
      running = false;
      r(code);
    }),
  );
  async function children(pid, depth = 0) {
    if (depth > 8) return;
    try {
      const file = '/proc/' + pid;
      const comm = (await readFile(file + '/comm', 'utf8')).trim();
      if (comm === 'ffmpeg') {
        const st = await readFile(file + '/status', 'utf8');
        const pk = Number(/VmHWM:\s+(\d+)/.exec(st)?.[1] ?? 0) * 1024;
        samples.set(pid, Math.max(samples.get(pid) ?? 0, pk));
      }
      const kids = (await readFile(file + '/task/' + pid + '/children', 'utf8'))
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      await Promise.all(kids.map((x) => children(Number(x), depth + 1)));
    } catch {}
  }
  while (running) {
    await children(p.pid);
    try {
      const { stdout } = await exec('docker', ['ps', '--quiet', '--filter', 'label=' + label]);
      for (const id of stdout.trim().split(/\s+/).filter(Boolean)) {
        const a = await exec('docker', [
          'inspect',
          '--format',
          '{{.State.Pid}} {{.Config.Image}}',
          id,
        ]);
        const [idstr, image] = a.stdout.trim().split(' ');
        const pid = Number(idstr);
        const cg = (await readFile('/proc/' + pid + '/cgroup', 'utf8'))
          .split('\n')
          .find((x) => x.startsWith('0::'))
          ?.slice(3);
        if (!cg) continue;
        const dir = join('/sys/fs/cgroup', cg);
        const mem = await value(dir + '/memory.peak');
        const cpu = Number(
          /usage_usec (\d+)/.exec(await readFile(dir + '/cpu.stat', 'utf8'))?.[1] ?? 0,
        );
        const old = stats.get(id) ?? { memoryPeakBytes: 0, cpuUsec: 0 };
        stats.set(id, {
          image,
          memoryPeakBytes: Math.max(old.memoryPeakBytes, mem),
          cpuUsec: Math.max(old.cpuUsec, cpu),
        });
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  const code = await done;
  if (code) throw Error('Measurement test failed: ' + name);
  results[name] = {
    wallMs: Math.round(performance.now() - start),
    sampledContainers: [...stats.values()],
    ffmpegPeakRssBytes: Math.max(0, ...samples.values()) || null,
  };
}
const left = execFileSync('docker', ['ps', '-aq', '--filter', 'label=pr-worker.benchmark=' + tag])
  .toString()
  .trim();
console.log(
  JSON.stringify(
    {
      method:
        'Fresh real integration tests; warm images and local fixture provider. Only this benchmark’s tagged cgroups sampled every ~80–200 ms via Docker. Peaks include runtime and page cache; CPU and FFmpeg peaks are sampled lower bounds. No hosted model GPU is available.',
      results,
      leftoverContainers: left ? left.split(/\s+/).length : 0,
    },
    null,
    2,
  ),
);
