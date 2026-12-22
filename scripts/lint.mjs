import { spawnSync } from 'node:child_process';
for (const [cmd, ...args] of [
  ['oxlint', '--deny', 'correctness', 'src', 'test', 'integration', 'assets', 'scripts'],
  [
    'prettier',
    '--check',
    'src/**/*.ts',
    'test/**/*.ts',
    'integration/**/*.ts',
    'scripts/**/*.mjs',
    'scripts/*.ts',
    'assets/*.cjs',
  ],
]) {
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
