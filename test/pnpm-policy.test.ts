import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { allowed, readConfig, repositoryVisibility } from '../src/policy.ts';
import { registryResponse, validatePnpmLock } from '../src/pnpm.ts';
import { diagnosticEvents, diagnosticSignal, privateDiagnostics } from '../src/diagnostics.ts';
import { dependencyPath, validate } from '../src/files.ts';

test('only consistent, explicit public or private visibility may grant matching capabilities', () => {
  for (const [repo, expected] of [
    [{ visibility: 'public', private: false }, 'public'],
    [{ visibility: 'private', private: true }, 'private'],
    [{ visibility: 'internal', private: false }, undefined],
    [{ visibility: 'internal', private: true }, undefined],
    [{ visibility: 'private', private: false }, undefined],
    [{ visibility: 'public', private: true }, undefined],
    [{ private: true }, undefined],
    [{ private: false }, undefined],
    [{ visibility: 'public' }, undefined],
    [{ visibility: 'private' }, undefined],
    [{ visibility: 'unknown', private: false }, undefined],
    [{}, undefined],
  ] as const) {
    const actual = repositoryVisibility(repo);
    assert.equal(actual, expected);
    assert.equal(privateDiagnostics(true, actual), expected === 'private');
  }
});
const raw = () => readFile('fixtures/pnpm-site/pnpm-lock.yaml', 'utf8');
test('registry retries a transient response at most once without retrying permanent failures', async () => {
  for (const [statuses, result, calls] of [
    [[503, 200], 200, 2],
    [[429, 503], 503, 2],
    [[404, 200], 404, 1],
  ] as const) {
    let n = 0;
    const response = await registryResponse(
      async () => new Response(null, { status: statuses[n++]! }),
      new AbortController().signal,
    );
    assert.equal(response.status, result);
    assert.equal(n, calls);
  }
});
test('valid v9 workspace only allows the recorded public tarballs and internal importer links', async () => {
  const lock = validatePnpmLock(await raw());
  assert.deepEqual(Object.keys(lock.importers).sort(), ['.', 'packages/banner']);
  assert.ok(lock.tarballs.has('/next/-/next-16.2.6.tgz'));
  assert.ok(lock.tarballs.has('/@next/env/-/env-16.2.6.tgz'));
  assert.ok(!lock.tarballs.has('/not-a-dependency'));
  assert.ok(dependencyPath('pnpm-workspace.yaml'));
});
test('locked fetch rejects unsupported resolutions, missing integrity and non-workspace links before IO', async () => {
  const from = await raw();
  for (const change of [
    (x: any) => {
      x.packages['kleur@4.1.5'].resolution = { integrity: 'unverified' };
    },
    (x: any) => {
      x.packages['kleur@4.1.5'].resolution.tarball = 'https://invalid.example/kleur.tgz';
    },
    (x: any) => {
      x.importers['.'].dependencies['@worker-fixture/banner'].version =
        'link:../not-in-this-workspace';
    },
    (x: any) => {
      x.patchedDependencies = { example: 'patch.txt' };
    },
    (x: any) => {
      x.snapshots['kleur@4.1.5'].dependencies = { sample: 'file:sample' };
    },
  ]) {
    const l = parse(from);
    change(l);
    assert.throws(() => validatePnpmLock(JSON.stringify(l)));
  }
});
test('strict allowlist and diagnostic summaries are both opt-in', () => {
  const cfg = readConfig(
    'security: {only_listed_users: true, allowed_users: [pilot]}\ndiagnostics: {enabled: true}',
  );
  assert.equal(allowed(cfg, 'other', 'admin', 'fix'), false);
  assert.equal(allowed(cfg, 'pilot', 'write', 'fix'), true);
  assert.equal(allowed(readConfig(''), 'other', 'admin', 'fix'), true);
  assert.equal(cfg.diagnostics, true);
  assert.deepEqual(cfg.approvedPnpmLocks, []);
  assert.throws(() => readConfig('security: {approved_public_pnpm_locks: [review-later]}'));

  assert.equal(readConfig('').diagnostics, false);
  assert.equal(privateDiagnostics(true, 'private'), true);
  for (const [enabled, privateRepo] of [
    [false, 'private'],
    [true, 'public'],
    [true, undefined],
  ] as const)
    assert.equal(privateDiagnostics(enabled, privateRepo), false);
  const a = diagnosticEvents();
  for (const event of [
    {
      type: 'tool_use',
      part: {
        tool: 'read',
        state: { status: 'completed', input: { marker: 'LOCAL_TEXT_NOT_FOR_DIAGNOSTICS' } },
      },
    },
    { type: 'step_finish' },
    { type: 'retry' },
    { type: 'other', text: 'LOCAL_TEXT_NOT_FOR_DIAGNOSTICS' },
    { type: 'reasoning', part: { text: 'LOCAL_TEXT_NOT_FOR_DIAGNOSTICS' } },
  ]) {
    const observation = diagnosticSignal(event);
    assert.ok(!JSON.stringify(observation).includes('LOCAL_TEXT'));
    if (observation) a.observe(observation);
  }
  const metrics = a.finish('completed');
  assert.equal(metrics.tools.read, 1);
  assert.equal(metrics.completedSteps, 1);
  assert.equal(metrics.retries, 1);
  assert.ok(!JSON.stringify(metrics).includes('LOCAL_TEXT'));
});

test('editable path allowlist bounds the published diff while ordinary source remains readable', async () => {
  const cfg = readConfig('security: {editable_paths: ["ui/**"]}');
  const expected = {
    repository: 'owner/demo',
    source: '1'.repeat(40),
    run: '17',
    attempt: '1',
    event: 1,
  };
  const artifact = (p: string) => ({
    version: 1,
    ...expected,
    changes: [
      {
        path: p,
        old: null,
        mode: '100644',
        content: Buffer.from('ordinary content').toString('base64'),
      },
    ],
  });
  await assert.rejects(() =>
    validate(artifact('other/readme.txt'), cfg, expected, async () => null),
  );
  assert.equal(
    (await validate(artifact('ui/readme.txt'), cfg, expected, async () => null)).length,
    1,
  );
});
