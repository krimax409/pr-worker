import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
const b = readFileSync('dist/index.cjs'),
  rows = { plain: [], action: [] };
for (let i = 0; i < 31; i++) {
  const order = i % 2 ? ['action', 'plain'] : ['plain', 'action'];
  for (const k of order) {
    const args =
      k === 'action'
        ? ['dist/index.cjs', 'measure']
        : [
            '-e',
            'const {userCPUTime,systemCPUTime}=process.resourceUsage();console.log(JSON.stringify({rss:process.memoryUsage().rss,userCPUTime,systemCPUTime}))',
          ];
    const start = performance.now();
    const r = spawnSync(process.execPath, args, {
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
    });
    if (r.status) throw Error(r.stderr);
    rows[k].push({ elapsed: +(performance.now() - start).toFixed(2), ...JSON.parse(r.stdout) });
  }
}
function summarize(xs) {
  const q = (k, p) =>
    xs
      .slice(1)
      .map((x) => x[k])
      .sort((a, b) => a - b)[Math.ceil(30 * p) - 1];
  return {
    first: xs[0],
    freshProcessWarmMedianMs: q('elapsed', 0.5),
    freshProcessWarmP95Ms: q('elapsed', 0.95),
    medianRssBytes: q('rss', 0.5),
    medianUserCpuUs: q('userCPUTime', 0.5),
    medianSystemCpuUs: q('systemCPUTime', 0.5),
  };
}
const plain = summarize(rows.plain),
  action = summarize(rows.action);
console.log(
  JSON.stringify(
    {
      method:
        '31 fresh OS Node processes per variant, interleaved, first observation separately. Warm filesystem, no page cache eviction. RSS measured at runtime initialization, not operating peak.',
      cpu: os.cpus()[0].model,
      node: process.version,
      platform: process.platform + '-' + process.arch,
      bytes: b.length,
      gzipBytes: gzipSync(b, { level: 9 }).length,
      requiredActionFilesBytes: [
        'dist/index.cjs',
        'dist/LICENSE-yaml.txt',
        'action.yml',
        'assets/review.py',
        'assets/capture.cjs',
      ].reduce((s, p) => s + statSync(p).size, 0),
      plain,
      action,
      incrementalMedianMs: +(
        action.freshProcessWarmMedianMs - plain.freshProcessWarmMedianMs
      ).toFixed(2),
      incrementalMedianRssBytes: action.medianRssBytes - plain.medianRssBytes,
    },
    null,
    2,
  ),
);
