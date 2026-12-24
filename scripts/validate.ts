import { readFile, readdir, stat } from 'node:fs/promises';
import { parseDocument } from 'yaml';
import assert from 'node:assert/strict';
import { readConfig } from '../src/policy.ts';
import { storeConfig } from '../src/media.ts';
const read = (p: string) => readFile(p, 'utf8');
const ok = (s: string) => {
  const d = parseDocument(s, { uniqueKeys: true, strict: true });
  assert.equal(d.errors.length, 0);
  assert.equal(d.warnings.length, 0);
  return d.toJS({ maxAliasCount: 0 });
};
const sha = /^[a-f0-9]{40}$/;
const rev = (await read('action-revision.txt')).trim();
assert.match(rev, sha);
const wf = (await read('workflow-revision.txt')).trim();
assert.match(wf, sha);
const action = ok(await read('action.yml'));
assert.equal(action.runs.using, 'node24');
assert.ok((await stat(action.runs.main)).size < 500000);
const checkPin = (u: string) => {
  if (u.startsWith('./')) return;
  if (u.startsWith('krimax409/pr-worker@')) assert.equal(u, 'krimax409/pr-worker@' + rev);
  if (u.includes('/pr-worker/.github/workflows/'))
    assert.equal(u, 'krimax409/pr-worker/.github/workflows/agent.yml@' + wf);
  assert.match(u, /@[a-f0-9]{40}$/);
};
for (const name of await readdir('.github/workflows')) {
  const w = ok(await read('.github/workflows/' + name));
  assert.ok(!w.on.pull_request_target);
  for (const j of Object.values<any>(w.jobs)) {
    if (j.uses) checkPin(j.uses);
    for (const s of j.steps ?? []) if (s.uses) checkPin(s.uses);
  }
}
const caller = ok(await read('.github/workflows/agent.yml'));
const demoWorkflow = ok(await read('.github/workflows/demo.yml'));
assert.equal(demoWorkflow.jobs.agent.uses, 'krimax409/pr-worker/.github/workflows/agent.yml@' + wf);
assert.equal(caller.jobs.prepare.concurrency.queue, 'max');
// The short auth claim is shared across Issue and PR aliases; expensive jobs stay per branch.
assert.equal(caller.jobs.prepare.concurrency.group, 'pr-worker-claim-${{ github.repository_id }}');
const cycle = ok(await read('.github/workflows/cycle.yml'));
const warm = caller.jobs.warm;
assert.deepEqual(warm.permissions, {});
assert.equal(warm['runs-on'], 'ubuntu-24.04');
assert.ok(warm.if.includes('workflow_dispatch') && warm.if.includes('default_branch'));
assert.ok(
  !JSON.stringify(warm).includes('secrets.') && !JSON.stringify(warm).includes('github.token'),
);
assert(!warm.steps.some((step: any) => step.run || step.uses.includes('actions/checkout')));
for (const j of Object.values<any>(cycle.jobs))
  for (const step of j.steps ?? []) {
    if (step.uses?.startsWith('actions/cache'))
      assert(step.uses.startsWith('actions/cache/restore@'));
  }
for (const n of ['engine', 'visual']) {
  const put = warm.steps.find((s: any) => s.id === 'save_' + n);
  assert(put?.uses.startsWith('actions/cache/save@'));
  assert(
    put.with.path
      .split('\n')
      .every((s: string) => s.startsWith('~/.cache/pr-worker-') && !s.endsWith('/')),
  );
  assert.equal(
    put.with.key,
    cycle.jobs[n === 'engine' ? 'work' : 'verify'].steps.find((s: any) =>
      s.uses?.startsWith('actions/cache/restore@'),
    ).with.key,
  );
}
for (const j of ['work', 'verify', 'review']) {
  assert.ok(!Object.values(cycle.jobs[j].permissions).includes('write'));
  for (const step of cycle.jobs[j].steps)
    if (step.uses?.includes('actions/checkout@'))
      assert.equal(step.with['persist-credentials'], false);
}
const diagnosticsStep = cycle.jobs.work.steps.find((s: any) =>
  s.with?.name?.startsWith('pr-worker-diagnostics-'),
);
assert.ok(diagnosticsStep);
assert.ok(
  diagnosticsStep.if.includes('github.event.repository.private == true') &&
    diagnosticsStep.if.includes("github.event.repository.visibility == 'private'") &&
    diagnosticsStep.if.includes("steps.work.outputs.diagnostics == 'true'"),
);
assert.equal(diagnosticsStep.with.path, '${{ runner.temp }}/pr-worker/diagnostics/metrics.json');
assert.equal(diagnosticsStep.with['retention-days'], 1);
assert.equal(cycle.jobs.finish.permissions.contents, 'read'); // final immutable Git refs, never a checkout
const inline = cycle.jobs.inline_media;
assert.deepEqual(inline.permissions, {
  contents: 'write',
  issues: 'read',
  'pull-requests': 'read',
});
assert.equal(inline['continue-on-error'], true);
assert.ok(
  inline.if.includes("needs.review.outputs.again != 'true'") &&
    inline.if.includes("needs.verify.outputs.inline-preview == 'true'"),
);
assert.ok(
  !JSON.stringify(inline).includes('secrets.') &&
    !inline.steps.some((step: any) => step.run || step.uses.includes('actions/checkout')),
);
assert.equal(inline.steps.find((s: any) => s.id === 'inline').with.token, '${{ github.token }}');
assert.ok(cycle.jobs.finish.needs.includes('inline_media'));
assert.equal(
  cycle.jobs.verify.outputs['inline-preview'],
  '${{ steps.verify.outputs.inline-preview }}',
);
const nativeDownload = cycle.jobs.finish.steps.find(
  (s: any) => s.name === 'Fetch optional validated preview archive',
);
assert.ok(nativeDownload?.uses.startsWith('actions/download-artifact@'));
assert.equal(nativeDownload['continue-on-error'], true);
assert.ok(
  nativeDownload.if.includes("needs.verify.outputs.native-preview == 'true'") &&
    nativeDownload.if.includes("needs.publish.outputs.has-pr == 'true'"),
);
assert.equal(nativeDownload.with.path, '${{ runner.temp }}/pr-worker/media');
assert.equal(
  cycle.jobs.verify.outputs['native-preview'],
  '${{ steps.verify.outputs.native-preview }}',
);
assert.equal(cycle.jobs.finish.permissions['pull-requests'], 'write');
assert.ok(!JSON.stringify(cycle.jobs.finish).includes('WORKER_API_KEY'));
for (const j of ['publish', 'store', 'finish'])
  for (const step of cycle.jobs[j].steps) assert.ok(!step.uses?.includes('actions/checkout@'));
const dirs = await readdir('examples');
assert.ok(dirs.length >= 7);
for (const d of dirs) {
  const f = 'examples/' + d;
  const w = ok(await read(f + '/workflow.yml'));
  checkPin(w.jobs.agent.uses);
  assert.equal(w.on.issue_comment.types[0], 'created');
  const text = await read(f + '/config.yml').catch(() => '');
  const c = readConfig(text);
  if (c.s3) storeConfig(c.s3);
}
const demo = readConfig(await read('.pr-worker/config.yml'));
assert.ok(demo.protected.includes('src/**'));
console.log(
  'Validated action metadata, ' +
    (await readdir('.github/workflows')).length +
    ' workflows, ' +
    dirs.length +
    ' install examples and bounded job permissions.',
);
