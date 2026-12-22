// Run on a full history after the source → workflow → recipe pins are updated.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const runtime = readFileSync('action-revision.txt', 'utf8').trim(),
  workflow = readFileSync('workflow-revision.txt', 'utf8').trim();
for (const [sha, paths] of [
  [runtime, ['action.yml', 'src', 'dist', 'assets', 'integration/mock-provider.ts']],
  [workflow, ['.github/workflows/agent.yml', '.github/workflows/cycle.yml']],
]) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error('Invalid release revision');
  execFileSync('git', ['cat-file', '-e', sha + '^{commit}']);
  execFileSync('git', ['diff', '--exit-code', sha, '--', ...paths], { stdio: 'inherit' });
}
console.log('Pinned action payload and consumer workflows match the checkout.');
