import { resolve, join } from 'node:path';
import { runStage, inputs, output, errorKind } from './stages.ts';
import { onSignal } from './process.ts';
import { redact } from './policy.ts';
async function main() {
  const stage = inputs('stage') || process.argv[2];
  if (stage === 'measure') {
    const { userCPUTime, systemCPUTime } = process.resourceUsage();
    console.log(JSON.stringify({ rss: process.memoryUsage().rss, userCPUTime, systemCPUTime }));
    return;
  }
  if (stage === 'version') {
    console.log('PR-Worker 0.1.0-alpha.1 · OpenCode 2.6.7');
    return;
  }
  if (!stage) throw Error('Expected an Action stage');
  const installed =
    typeof __dirname === 'string' ? join(__dirname, '..', 'assets') : resolve('assets');
  await onSignal((s) => runStage(stage, s, installed));
}
main().catch(async (e) => {
  await output('failure-kind', errorKind(e)).catch(() => {});
  console.error(
    'PR-Worker: ' +
      redact(e instanceof Error ? e.message : 'Operation failed')
        .replace(/[\r\n]/g, ' ')
        .slice(0, 500),
  );
  process.exitCode = 1;
});
