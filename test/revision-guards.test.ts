import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, symlink, rm, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { run, temporary, scratchContract } from '../src/process.ts';
import { copyLockedTree } from '../src/verify.ts';
import { readConfig, chooseProfile, command } from '../src/policy.ts';
import { snapshot } from '../src/files.ts';
import {
  needReview,
  taskSignal,
  validateOptionalMedia,
  mediaDelivery,
  errorKind,
  report,
} from '../src/stages.ts';
import { prReview } from '../src/review.ts';
import { mockProvider } from '../integration/mock-provider.ts';
import { GitHub } from '../src/github.ts';
import { prepare } from '../src/plan.ts';

test('installed relative package binary remains executable after source staging is removed', () =>
  temporary('bin-link', async (d) => {
    const root = join(d, 'install'),
      out = join(d, 'moved');
    await mkdir(join(root, '.bin'), { recursive: true });
    await mkdir(join(root, 'toy'));
    const cli = join(root, 'toy/cli.js');
    await writeFile(cli, '#!/usr/bin/env node\nconsole.log("toy")');
    await chmod(cli, 0o755);
    await symlink('../toy/cli.js', join(root, '.bin/toy'));
    await copyLockedTree(root, out);
    await rm(root, { recursive: true });
    assert.equal((await run(join(out, '.bin/toy'), [])).out.toString().trim(), 'toy');
  }));
test('verification projects trusted read-only modules from immutable LF blobs, model never receives them', () =>
  temporary('blobs', async (d) => {
    const git = (...args: string[]) => run('git', ['-C', d, ...args]);
    await git('init', '-q');
    await mkdir(join(d, 'src/auth'), { recursive: true });
    await writeFile(join(d, '.gitattributes'), 'foot.txt text eol=crlf\n');
    await writeFile(join(d, 'foot.txt'), 'footer\r\n');
    await writeFile(join(d, 'src/auth/labels.ts'), 'export const title = "Sign in";');
    await git('add', '.');
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'Baseline',
    );
    const oid = (await git('rev-parse', 'HEAD')).out.toString().trim();
    const c = readConfig('security: {verification_safe_paths: [src/auth/labels.ts]}');
    for (const kind of ['agent', 'verify'] as const) {
      const out = join(d, kind);
      await mkdir(out);
      const inv = await snapshot(d, oid, c, out, kind);
      assert.equal(inv.has('src/auth/labels.ts'), kind === 'verify');
      assert.equal(await readFile(join(out, 'foot.txt'), 'utf8'), 'footer\n');
    }
  }));
test('executable MDX, strict steps, read-only review gating, common deadline and scratch contract', () => {
  assert.equal(chooseProfile('content', ['a.mdx']), 'frontend');
  const fail = (scenario: unknown) => () => readConfig(JSON.stringify({ preview: { scenario } }));
  for (const x of [
    { op: 'wait' },
    { op: 'click', selector: 'button', value: 'x' },
    { op: 'fill', selector: '#x' },
    { op: 'screenshot', selector: '#x' },
  ])
    assert.throws(fail([x]));
  assert.doesNotThrow(
    fail([
      { op: 'click', selector: 'button' },
      { op: 'fill', selector: '#x', value: '' },
      { op: 'wait', selector: 'div' },
      { op: 'screenshot' },
    ]),
  );
  for (const cmd of ['help', 'ask', 'plan', 'preview', 'stop', 'status'])
    assert.equal(needReview(cmd, true, 1), false);
  assert.equal(needReview('review', false, 0), true);
  assert.equal(needReview('fix', true, 1), true);
  assert.equal(needReview('retry', true, 0), false);
  assert.equal(needReview('retry', true, 0, true), true);
  assert.throws(() => taskSignal({ deadline: 50 }, new AbortController().signal, 51), /deadline/);
  assert.throws(() => scratchContract(2n, 2n, 1n, 4096n, 1n));
  assert.doesNotThrow(() => scratchContract(2n, 2n, 1n, 4n * 1024n ** 3n, 1n * 1024n ** 3n));
});
test('developer provider cap does not attest a distinct reviewer key; zero inference traffic', async () => {
  const cfg = readConfig('limits: {provider_hard_cap: true}\nreview: {max_cost_usd: 0.1}');
  const fx = await mockProvider();
  try {
    const r = await prReview(
      cfg,
      'ordinary sample diff',
      new Set(['test.txt']),
      '',
      'fixture',
      'assets',
      new AbortController().signal,
      fx.url,
    );
    assert.equal(r.status, 'unavailable');
    assert.equal(fx.seen.length, 0);
  } finally {
    await fx.close();
  }
});
test('authorized text is withheld consistently including simulated multiline private markers', () => {
  const fake = 'ghp_' + 'a'.repeat(30);
  assert.ok(!command('@worker fix ' + fake)?.text.includes(fake));
  const marker = '-----BEGIN ' + 'PRIVATE KEY' + '-----';
  assert.equal(
    command('@worker ask Example: ' + marker + '\nordinary fixture')?.text,
    '[sensitive text withheld]',
  );
});
test('atomic ref update expects old SHA at server, preserves executable mode and does not retry/force a conflict', async () => {
  const sha = 'a'.repeat(40),
    other = 'b'.repeat(40),
    tree = 'c'.repeat(40),
    next = 'd'.repeat(40);
  const gh = new GitHub('a/b', 'fixture');
  let ref = sha;
  let attempts = 0;
  let mode = '';
  gh.request = async (path: string, _m?: string, body?: any): Promise<any> => {
    if (path === '/git/ref/heads/topic') return { object: { sha: ref } };
    if (path === '/git/trees') {
      mode = body.tree[0].mode;
      return { sha: tree };
    }
    if (path === '/git/commits') return { sha: next };
    if (path === '') return { node_id: 'repo', default_branch: 'main' };
    if (path === '/graphql') {
      attempts++;
      const r = body.variables.input.refUpdates[0];
      assert.equal(r.force, false);
      return ref === r.beforeOid
        ? { data: { updateRefs: { clientMutationId: next } } }
        : { errors: [{}] };
    }
    throw Error(path);
  };
  await assert.rejects(
    gh.publish(
      'topic',
      'main',
      sha,
      sha,
      tree,
      [{ path: 'run.sh', mode: '100755', old: sha, content: null }],
      'change',
      async () => {
        ref = other;
      },
    ),
    /atomic/,
  );
  assert.equal(ref, other);
  assert.equal(attempts, 1);
  assert.equal(mode, '100755');
  const abort = new AbortController();
  gh.signal = abort.signal;
  ref = sha;
  await assert.rejects(
    gh.publish('topic', 'main', sha, sha, tree, [], 'change', async () => abort.abort()),
  );
  assert.equal(attempts, 1);
});
test('reader can ask on human PR, cannot fix; immutable pair, inline context and status failure update one marker', async () => {
  const gh = new GitHub('a/b', 'fixture');
  const h = 'a'.repeat(40),
    b = 'b'.repeat(40);
  let starts = 0;
  let fail = false;
  let failedEdits = 0;
  const PR = {
    number: 2,
    state: 'open',
    head: { ref: 'feature', sha: h, repo: { full_name: 'a/b' } },
    base: { ref: 'main', sha: '1'.repeat(40), repo: { full_name: 'a/b' } },
    user: { type: 'User', login: 'editor' },
  };
  gh.defaultBranch = async () => 'main';
  gh.head = async (ref) => (ref === 'main' ? b : h);
  gh.permission = async () => 'read';
  gh.contents = async (path) => {
    if (path === '.pr-worker/config.yml')
      return Buffer.from('security: {read_users: [reader]}\nagent: {language: ru}');
    if (fail) throw Error('Trusted instruction is unavailable');
    return null;
  };
  gh.pr = async () => PR;
  gh.comments = async () => [];
  gh.issue = async () => ({ number: 2, pull_request: {}, body: 'note', title: 'Question' });
  gh.compare = async (left, right) => {
    assert.equal(left, b);
    assert.equal(right, h);
    return { files: [], merge_base_commit: { sha: '7'.repeat(40) } };
  };
  gh.request = async (path: string): Promise<any> =>
    path.includes('/comments?')
      ? [{ body: 'Good label', path: 'docs/x' }]
      : path.includes('/reviews?')
        ? []
        : { check_runs: [] };
  gh.reaction = async () => {};
  gh.createComment = async () => ({ id: ++starts });
  gh.editComment = async (_id, body) => {
    if (body.includes('state=failed')) failedEdits++;
    return { id: starts };
  };
  const event = (body: string) => ({
    action: 'created',
    repository: { full_name: gh.repo },
    sender: { login: 'reader' },
    comment: { id: 5, user: { login: 'reader', type: 'User' }, body },
    issue: { number: 2, pull_request: {} },
  });
  const env = { run: '42', attempt: '1', actor: 'reader' };
  const p = await prepare(gh, event('@worker ask Hello'), env);
  assert.equal(p?.task.branch, 'feature');
  assert.ok(p?.task.review?.includes('docs/x: Good label'));
  assert.equal(await prepare(gh, event('@worker fix Hello'), env), null);
  fail = true;
  await assert.rejects(prepare(gh, event('@worker plan Please'), env));
  assert.equal(starts, 2);
  assert.equal(failedEdits, 1);
  // A non-default branch literally named main is never writable, even for
  // a maintainer, but a read-only question may inspect it.
  fail = false;
  gh.permission = async () => 'write';
  const visual = await prepare(gh, event('@worker preview'), env);
  assert.equal(visual?.baseSha, b);
  assert.equal(visual?.previewBase, '7'.repeat(40));
  assert.equal((await prepare(gh, event('@worker review'), env))?.baseSha, b);
  PR.head.ref = 'main';
  PR.base.ref = 'trunk';
  gh.defaultBranch = async () => 'trunk';
  gh.head = async (n) => (n === 'trunk' ? b : h);
  gh.permission = async () => 'write';
  await assert.rejects(
    prepare(gh, event('@worker fix Update footer'), env),
    /Will not write to main/,
  );
  assert.equal((await prepare(gh, event('@worker ask About footer'), env))?.branch, 'main');
});

test('optional visual evidence failure does not invalidate required checks; reports classify lost uploads', () =>
  temporary('media-resilience', async (d) => {
    const v: import('../src/verify.ts').Verification = {
      profile: 'content',
      checks: [{ name: 'Patch policy', status: 'passed', detail: '', ms: 3 }],
      preview: { status: 'created', files: ['after/a.png'] },
      ms: 8,
    };
    await mkdir(join(d, 'after'));
    await writeFile(join(d, 'after/a.png'), 'not an image');
    await validateOptionalMedia(v, d);
    assert.equal(v.preview.status, 'failed');
    assert.deepEqual(v.preview.files, []);
    assert.equal(v.checks[0].status, 'passed');
    v.preview = { status: 'created', files: ['after/a.png'], ms: 5 };
    mediaDelivery(v, '');
    assert.equal(v.preview.status, 'partial');
    assert.match(v.preview.reason ?? '', /upload/);
    const plan = {
      config: 'agent: {language: ru}',
      defaults: {},
      request: { action: 'preview' },
      repository: 'a/b',
      run: '1',
      attempt: '1',
      preparedMs: 7,
      startedAt: Date.now() - 400,
    } as import('../src/plan.ts').Plan;
    const text = report(
      plan,
      {
        sha: 'a'.repeat(40),
        pr: null,
        url: null,
        changed: 0,
        summary: '',
        agent: null,
        checks: v,
        round: 0,
      },
      {
        status: 'skipped',
        reason: 'Not enabled or no PR',
        requests: 0,
        reserved: 0,
        ms: 0,
        findings: [],
        actionable: [],
      },
      '',
    );
    assert.match(text, /Проверка патча: пройдено/);
    assert.match(text, /Общее время:/);
    assert.match(text, /Проверки \+ превью: <0,1 с \(из них превью: <0,1 с\)/);
    for (const [msg, id] of [
      ['Source branch changed', 'conflict'],
      ['Task deadline expired', 'deadline'],
      ['Missing provider API key', 'credential'],
      ['Required verification failed: tests', 'checks'],
    ])
      assert.equal(errorKind(Error(msg)), id);
  }));

test('an otherwise valid but stale immutable pin fails distribution verification', () =>
  temporary('pin-integrity', async (d) => {
    const cmd = (...args: string[]) => run('git', ['-C', d, ...args]);
    await cmd('init', '-q');
    await mkdir(join(d, 'src'));
    await writeFile(join(d, 'src/candidate.ts'), 'export const revision=1');
    await cmd('add', '.');
    await cmd(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'Baseline',
    );
    const sha = (await cmd('rev-parse', 'HEAD')).out.toString().trim();
    for (const name of ['action', 'workflow'])
      await writeFile(join(d, name + '-revision.txt'), sha + '\n');
    const script = join(process.cwd(), 'scripts/pins.mjs');
    await run(process.execPath, [script], { cwd: d });
    await writeFile(join(d, 'src/candidate.ts'), 'export const revision=2');
    await assert.rejects(run(process.execPath, [script], { cwd: d }));
  }));

test('a successful CAS waits for lagging PR metadata but never for a different current ref', async () => {
  const gh = new GitHub('a/b', 'fixture'),
    old = 'a'.repeat(40),
    next = 'b'.repeat(40),
    base = 'c'.repeat(40);
  let reads = 0,
    actual = next;
  gh.pr = async () => ({
    state: 'open',
    head: { repo: { full_name: gh.repo }, ref: 'feat', sha: ++reads === 1 ? old : next },
    base: { repo: { full_name: gh.repo }, ref: 'trunk', sha: base },
  });
  gh.head = async (n) => (n === 'trunk' ? base : actual);
  assert.equal((await gh.confirmPublishedPR(2, 'feat', 'trunk', base, old, next)).head.sha, next);
  assert.equal(reads, 2);
  reads = 0;
  actual = old;
  await assert.rejects(gh.confirmPublishedPR(2, 'feat', 'trunk', base, old, next), /Superseded/);
  assert.equal(reads, 1);
  gh.request = async () => {
    throw Error('Network should not be touched');
  };
  await assert.rejects(
    gh.publish('main', 'trunk', old, old, base, [], 'no change'),
    /Cannot publish this ref/,
  );
});

test('only an explicit dispatch on the default ref of the same repo may prime verified archives', async () => {
  const { manualCacheAllowed } = await import('../src/stages.ts');
  const repo = 'sample/site',
    event = { repository: { default_branch: 'trunk', full_name: repo } };
  assert.equal(manualCacheAllowed(event, 'workflow_dispatch', 'refs/heads/trunk', repo), true);
  for (const [name, ref, id] of [
    ['issue_comment', 'refs/heads/trunk', repo],
    ['workflow_dispatch', 'refs/heads/feature', repo],
    ['workflow_dispatch', 'refs/heads/trunk', 'sample/other'],
  ]) {
    assert.equal(manualCacheAllowed(event, name, ref, id), false);
  }
});

test('historical PR base snapshot is not the live ref; actual retarget or movement invalidates review', async () => {
  const gh = new GitHub('a/b', 'fixture'),
    old = '1'.repeat(40),
    expected = '2'.repeat(40),
    head = '3'.repeat(40);
  let liveBase = expected,
    liveHead = head,
    baseName = 'main';
  gh.head = async (n) => (n === 'main' ? liveBase : liveHead);
  gh.pr = async () => ({
    state: 'open',
    head: { ref: 'feature', sha: head, repo: { full_name: 'a/b' } },
    base: { ref: baseName, sha: old, repo: { full_name: 'a/b' } },
  });
  assert.equal((await gh.assertPR(1, 'feature', 'main', expected, head)).head.sha, head);
  assert.equal(
    (await gh.confirmPublishedPR(1, 'feature', 'main', expected, old, head)).head.sha,
    head,
  );
  liveBase = '4'.repeat(40);
  await assert.rejects(gh.assertPR(1, 'feature', 'main', expected, head), /Superseded/);
  await assert.rejects(
    gh.confirmPublishedPR(1, 'feature', 'main', expected, old, head),
    /Superseded/,
  );
  liveBase = expected;
  liveHead = '5'.repeat(40);
  await assert.rejects(gh.assertPR(1, 'feature', 'main', expected, head), /Superseded/);
  liveHead = head;
  baseName = 'other';
  await assert.rejects(gh.assertPR(1, 'feature', 'main', expected, head), /Superseded/);
});

test('the public deterministic demo follows the new PR instruction, and changes only the footer size', async () => {
  const { fixtureEdit } = await import('../src/stages.ts');
  const title = 'Review loop demonstration';
  assert.equal(fixtureEdit(title, '')[3], 'Field Notes Studio · DRAFT');
  assert.equal(
    fixtureEdit(title, 'Address only authenticated review findings')[3],
    'Field Notes Studio · 2026',
  );
  const [, file, from, to] = fixtureEdit(title, 'Make the footer text a little smaller.');
  assert.equal(file, 'fixtures/site/style.css');
  assert.ok(from.startsWith('footer{') && to.startsWith('footer{'));
  assert.ok(to.includes('font-size:15px') && !from.includes('font-size:'));
});
