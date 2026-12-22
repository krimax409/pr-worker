import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, writeFile, readFile, symlink } from 'node:fs/promises';
import {
  readConfig,
  command,
  allowed,
  selectModel,
  chooseProfile,
  baseURL,
  safePath,
} from '../src/policy.ts';
import { temporary, run } from '../src/process.ts';
import { changes, validate, snapshot, apply, gitBlob } from '../src/files.ts';
import type { Change } from '../src/files.ts';
import { load, save } from '../src/stages.ts';
import { readMarker, branchName, display } from '../src/github.ts';
import { eventShape } from '../src/plan.ts';
import { cliConfig } from '../src/engine.ts';
const id = { repository: 'demo/site', source: '1'.repeat(40), run: '12', attempt: '1', event: 21 },
  cfg = readConfig('');
const c = (path: string, data: string, old: string | null = null): Change => ({
  path,
  mode: '100644',
  old,
  content: Buffer.from(data).toString('base64'),
});
const proposal = (x: Change[]) => ({ version: 1, ...id, changes: x });
test('publisher rejects misbound or malformed artifacts', async () => {
  const get = async () => null;
  for (const mod of [
    { run: '13' },
    { attempt: '2' },
    { event: 22 },
    { source: 'a'.repeat(40) },
    { repository: 'another/site' },
    { version: 2 },
  ])
    await assert.rejects(validate({ ...proposal([]), ...mod }, cfg, id, get));
  for (const p of [
    '.github/workflows/test.yml',
    '.pr-worker/config.yml',
    '../README',
    'x/.env',
    '.git/config',
    '.ssh/config',
    'sub/.opencode/agent.md',
    'x\\p',
    'app/.env.prod',
    'src/payments/a',
    'src/auth/a',
    'bad\nname',
  ])
    await assert.rejects(validate(proposal([c(p, 'x')]), cfg, id, get));
  await assert.rejects(validate(proposal([c('file', 'a'), c('file', 'b')]), cfg, id, get));
  await assert.rejects(validate(proposal([{ ...c('a', '1'), mode: '100755' }]), cfg, id, get));
  await assert.rejects(validate(proposal([c('f', 'ghp_' + 'a'.repeat(30))]), cfg, id, get));
  await assert.rejects(
    validate(proposal([{ ...c('a', ''), content: 'NOT-BASE64' }]), cfg, id, get),
  );
  await assert.rejects(validate(proposal([c('f', '90\n'.repeat(550))]), cfg, id, get));
  await assert.rejects(
    validate(proposal(Array.from({ length: 16 }, (_, i) => c('f' + i, 'a'))), cfg, id, get),
  );
});
test('both rename ends, old modes and blob SHA must verify', async () => {
  const old = Buffer.from('one\nrest\n');
  const file = async (p: string) => (p === 'old' ? { bytes: old, mode: '100644' } : null);
  const a = { ...c('old', '', gitBlob(old)), content: null };
  const b = c('new', 'two\nrest\n');
  assert.deepEqual(await validate(proposal([a, b]), cfg, id, file), [a, b]);
  await assert.rejects(validate(proposal([{ ...a, path: '.env' }, b]), cfg, id, file));
  await assert.rejects(
    validate(proposal([a, { ...b, path: '.github/workflows/t.yml' }]), cfg, id, file),
  );
  await assert.rejects(validate(proposal([{ ...a, old: 'a'.repeat(40) }]), cfg, id, file));
});
test('auth is role-based and ignores comment body and spoofed reviews', () => {
  const c = readConfig('security: {allowed_users: [Owner-1], read_users: [reader]}');
  assert.ok(allowed(c, 'owner-1', 'none', 'fix'));
  assert.equal(allowed(c, 'reader', 'read', 'fix'), false);
  assert.equal(allowed(c, 'unknown', 'none', 'help'), false);
  assert.ok(allowed(c, 'reader', 'none', 'plan'));
  assert.ok(allowed(c, 'dev', 'write', 'fix'));
  assert.equal(
    readMarker(
      {
        user: { login: 'github-actions[bot]', type: 'User' },
        body: '<!-- pr-worker:issue=7;event=1;run=1;state=active -->',
      },
      7,
    ),
    null,
  );
  assert.throws(() =>
    eventShape(
      {
        action: 'created',
        repository: { full_name: 'x/y' },
        sender: { login: 'mallory' },
        issue: { number: 1 },
        comment: { user: { type: 'User', login: 'admin' }, id: 2, body: '@worker fix' },
      },
      'x/y',
      'mallory',
    ),
  );
  assert.throws(() => branchName('prefix/../main'));
  assert.ok(!display('@everyone <tag>').includes('@everyone'));
});
test('changing protected policy is impossible through flags or fake tool text', () => {
  for (const t of ['--base-url', '--max-cost', '--token', '--config', '--profile'])
    assert.throws(() => command('@worker fix ' + t + ' anything'));
  const c = readConfig('models:\n  coder:\n    id: provider/xy\n    efforts: [none, high]');
  const out = cliConfig(c, selectModel(c, 'coder', 'high'), true);
  assert.ok(out.policies.some((x) => x.action === 'plugin.use' && x.effect === 'deny'));
  assert.ok(out.permissions.some((x) => x.action === 'external_directory' && x.effect === 'deny'));
  assert.ok(out.permissions.every((x) => x.action !== 'shell' || x.effect !== 'allow'));
  for (const u of [
    'http://example.org',
    'https://user:pw@example.org',
    'https://api.example/v1/v1',
    'https://api.example/messages',
  ])
    assert.throws(() => baseURL(u));
  assert.equal(baseURL('https://api.example/custom/api/v1/'), 'https://api.example/custom/api/v1');
  assert.equal(chooseProfile('content', ['x.css', 'server.rs']), 'full');
  assert.equal(safePath('file../x'), true);
});
test('snapshots exclude symlinks, git metadata, provider config, env and credentials', async () =>
  temporary('snap-test', async (d) => {
    const src = join(d, 'src'),
      dst = join(d, 'dst');
    await mkdir(src);
    await mkdir(dst);
    const g = (...a: string[]) =>
      run('git', [
        '-C',
        src,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...a,
      ]);
    await g('init', '-b', 'main');
    await writeFile(join(src, 'index.html'), 'Safe');
    await writeFile(join(src, 'secret.txt'), 'sk-' + 'A'.repeat(40));
    await writeFile(join(src, '.env'), 'private');
    await writeFile(join(src, 'opencode.json'), '{}');
    await symlink('/never-read', join(src, 'external'));
    await g('add', '.');
    await g('commit', '-m', 'Fixture');
    const sha = (await g('rev-parse', 'HEAD')).out.toString().trim();
    const inv = await snapshot(src, sha, cfg, dst);
    assert.deepEqual([...inv.keys()], ['index.html']);
    await assert.rejects(readFile(join(dst, '.env')));
    await writeFile(join(dst, 'index.html'), 'New');
    const xs = await changes(dst, inv, cfg);
    assert.equal(xs.length, 1);
    await symlink('/never-read', join(dst, 'link'));
    await assert.rejects(changes(dst, inv, cfg));
    await assert.rejects(snapshot(src, '0'.repeat(40), cfg, dst));
    await assert.rejects(apply(dst, [c('link/child', 'x')]));
  }));
test('a tampered artifact with a plausible manifest does not cross job boundaries', async () =>
  temporary('artifact-test', async (d) => {
    const sha = await save(d, 'plan', { authorized: true });
    assert.deepEqual(await load(d, 'plan', sha), { authorized: true });
    await writeFile(join(d, 'plan.json'), '{"authorized":false}');
    await assert.rejects(load(d, 'plan', sha));
    await assert.rejects(load(d, 'plan', 'bad'));
  }));
test('timeouts and cancellation terminate managed process groups', async () => {
  await assert.rejects(
    run(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { ms: 30 }),
    /Timed out/,
  );
  const ac = new AbortController();
  const p = run(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: ac.signal });
  ac.abort();
  await assert.rejects(p, /Cancelled/);
  await assert.rejects(
    run(process.execPath, ['-e', 'console.log("a".repeat(2000))'], { limit: 50 }),
    /limit/,
  );
});
