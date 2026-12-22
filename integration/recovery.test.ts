import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { temporary } from '../src/process.ts';
import { GitHub, status } from '../src/github.ts';
import { prepare, provenance } from '../src/plan.ts';
import { runStage, save } from '../src/stages.ts';
import { gitBlob } from '../src/files.ts';
const base = 'a'.repeat(40),
  next = 'd'.repeat(40),
  tree = 'c'.repeat(40),
  bot = { login: 'github-actions[bot]', type: 'Bot' };
const event = (id: number, body: string) => ({
  action: 'created',
  repository: { full_name: 'a/b' },
  sender: { login: 'dev' },
  comment: { id, user: { login: 'dev', type: 'User' }, body },
  issue: { number: 1 },
});
test('proven pending ref recovers one PR without second model/commit, then canonical stop resolves from the PR', () =>
  temporary('recover', async (d) => {
    const gh = new GitHub('a/b', 'fixture');
    let ref: string | null = null,
      postPR = 0,
      commits = 0,
      pr: any = null;
    let blockPR = true,
      cancel = '';
    let c = { id: 51, body: '', user: bot };
    let config = '';
    const touched: string[] = [];
    gh.defaultBranch = async () => 'main';
    gh.head = async (name) => (name === 'main' ? base : ref);
    gh.permission = async () => 'write';
    gh.contents = async (path) => (path === '.pr-worker/config.yml' ? Buffer.from(config) : null);
    const ledger: { id: number; body: string; user: typeof bot }[] = [];
    gh.comments = async (n) => (n === 1 && c.body ? [c, ...ledger] : []);
    gh.matchingComment = async (n, pred) => (await gh.comments(n)).find(pred) ?? null;
    gh.issue = async (n) => ({
      title: 'Ordinary footer',
      body: 'Update a label',
      number: n,
      user: { login: 'dev' },
      comments: n === 1 ? 1 : 0,
    });
    gh.findPR = async () => pr;
    gh.pr = async () => pr;
    gh.reaction = async () => {};
    let stopDuringReceipt = false;
    gh.createComment = async (n, body) => {
      if (n === 1 && body.startsWith('<!-- pr-worker:issue=')) c = { ...c, body };
      if (body.startsWith('<!-- pr-worker:receipt=') || body.startsWith('<!-- pr-worker:stop='))
        ledger.push({ id: 1000 + ledger.length, user: bot, body });
      if (stopDuringReceipt && body.startsWith('<!-- pr-worker:receipt=')) {
        stopDuringReceipt = false;
        await prepare(gh, event(92, '@worker stop'), { run: '9', attempt: '1', actor: 'dev' });
      }
      return { id: 51 };
    };
    gh.editComment = async (_id, body) => {
      c = { ...c, body };
      return c;
    };
    gh.reader = async () => ({ tree, get: async () => null });
    gh.getRun = async (id) => ({
      id: Number(id),
      workflow_id: 987,
      repository: { full_name: 'a/b' },
      event: 'issue_comment',
      status: 'in_progress',
    });
    gh.cancelRun = async (id) => {
      cancel = id;
    };
    gh.request = async (path: string, method?: string, b?: any): Promise<any> => {
      touched.push((method ?? 'GET') + ' ' + path);
      if (path.startsWith('/issues/comments/')) return c;
      if (path === '/git/blobs') return { sha: gitBlob(Buffer.from(b.content, 'base64')) };
      if (path === '/git/trees') return { sha: tree };
      if (path === '/git/commits') {
        commits++;
        return { sha: next };
      }
      if (path === '') return { node_id: 'repo', default_branch: 'main' };
      if (path === '/graphql') {
        assert.equal(b.variables.input.refUpdates[0].beforeOid, ref ?? '0'.repeat(40));
        ref = next;
        return { data: { updateRefs: { clientMutationId: next } } };
      }
      if (path.startsWith('/pulls?state=closed')) return [];
      if (path === '/pulls' && method === 'POST') {
        if (blockPR) throw Error('Temporary PR failure');
        postPR++;
        pr = {
          number: 2,
          html_url: 'https://github.com/a/b/pull/2',
          state: 'open',
          head: { ref: 'pr-worker/issue-1', sha: ref, repo: { full_name: 'a/b' } },
          base: { ref: 'main', sha: base, repo: { full_name: 'a/b' } },
          user: bot,
        };
        return pr;
      }
      throw Error(path);
    };
    const publish = async (
      p: NonNullable<Awaited<ReturnType<typeof prepare>>>,
      change: boolean,
    ) => {
      const rt = join(d, 'pr-worker');
      Object.assign(process.env, {
        RUNNER_TEMP: d,
        GITHUB_REPOSITORY: 'a/b',
        GITHUB_RUN_ID: p.run,
        GITHUB_RUN_ATTEMPT: '1',
        'INPUT_PLAN-DIGEST': await save(join(rt, 'plan'), 'plan', p),
        'INPUT_DRAFT-DIGEST': await save(join(rt, 'draft'), 'draft', {
          proposal: {
            version: 1,
            ...provenance(p),
            changes: change
              ? [
                  {
                    path: 'footer.txt',
                    mode: '100644',
                    old: null,
                    content: Buffer.from('updated').toString('base64'),
                  },
                ]
              : [],
          },
          agent: null,
        }),
        'INPUT_CHECKS-DIGEST': await save(join(rt, 'checks'), 'checks', {
          profile: 'content',
          checks: [],
          preview: { status: 'skipped', files: [] },
          ms: 2,
        }),
      });
      await runStage('publish', new AbortController().signal, resolve('assets'), () => gh);
    };
    const interrupted = await prepare(gh, event(91, '@worker fix Update footer'), {
      run: '8',
      attempt: '1',
      actor: 'dev',
    });
    assert.ok(interrupted);
    stopDuringReceipt = true;
    await assert.rejects(publish(interrupted, true), /cancelled/);
    assert.equal(ref, null);
    assert.equal(postPR, 0);
    assert.match(c.body, /state=cancelled/);
    assert.equal(
      ledger.filter((x) => x.body.startsWith('<!-- pr-worker:stop=1;event=91;run=8')).length,
      1,
    );
    commits = 0; // A prepared, unreachable Git object is not a published ref.
    const p = await prepare(gh, event(101, '@worker fix Update footer'), {
      run: '11',
      attempt: '1',
      actor: 'dev',
    });
    assert.ok(p);
    await assert.rejects(publish(p, true), /Temporary PR/);
    assert.equal(ref, next);
    assert.ok(ledger.some((x) => x.body.includes('pr-worker:pending=')));
    assert.ok(!c.body.includes('pr-worker:pending='));
    await prepare(gh, event(102, '@worker stop'), { run: '14', attempt: '1', actor: 'dev' });
    assert.ok(c.body.includes('state=cancelled'));
    assert.equal(cancel, '11');
    assert.ok(ledger.some((x) => x.body.startsWith('<!-- pr-worker:stop=1;event=101;run=11')));

    blockPR = false;
    const again = await prepare(gh, event(103, '@worker retry'), {
      run: '12',
      attempt: '1',
      actor: 'dev',
    });
    assert.equal(again?.recover, true);
    assert.ok(again);
    await publish(again, false);
    assert.equal(commits, 1);
    assert.equal(postPR, 1);
    assert.equal(ref, next);
    pr.body = 'Manual QA checklist before and after the original summary. Keep this line.';
    const manual = pr.body;
    await publish({ ...again, pr: 2, recover: false, source: next, existing: next }, true);
    assert.equal(pr.body, manual);
    assert.ok(!touched.includes('PATCH /pulls/2'));
    // Two aliases share the short serialized claim. The first is active, so the
    // second authenticated event receives no runnable plan. A stale queued work
    // job also re-authorizes before it can even open the fixture checkout.
    const competing = event(104, '@worker fix New footer');
    Object.assign(competing.issue, { number: 2, pull_request: {} });
    assert.equal(await prepare(gh, competing, { run: '13', attempt: '1', actor: 'dev' }), null);
    const rt = join(d, 'pr-worker');
    process.env.GITHUB_RUN_ID = p.run;
    process.env['INPUT_PLAN-DIGEST'] = await save(join(rt, 'plan'), 'plan', p);
    await assert.rejects(
      runStage('work', new AbortController().signal, resolve('assets'), () => gh),
      /no model work was started/,
    );
    await assert.rejects(
      runStage('progress', new AbortController().signal, resolve('assets'), () => gh),
      /Superseded/,
    );
    const getIssue = gh.issue,
      getComments = gh.comments,
      fetch = gh.request;
    gh.issue = async (n) => ({ ...(await getIssue(n)), ...(n === 2 ? { pull_request: {} } : {}) });
    gh.comments = async (n, ...args) => [
      ...(await getComments(n, ...args)),
      ...(n === 1
        ? [
            {
              id: 101,
              user: { type: 'User', login: 'dev' },
              body: '@worker fix Keep this exact footer instruction',
            },
            {
              id: 102,
              user: { type: 'User', login: 'someone-else' },
              body: '@worker fix A different fixture',
            },
          ]
        : []),
    ];
    gh.compare = async () => ({ files: [] });
    gh.request = async (path: string, ...rest: any[]): Promise<any> =>
      path === '/pulls/2/reviews?per_page=10' || path.startsWith('/pulls/2/comments?')
        ? []
        : path.includes('/check-runs?')
          ? { check_runs: [] }
          : fetch(path, ...rest);
    c.body = status(1, 103, '12', 'done', 'Published');
    const onPR = event(106, '@worker retry');
    Object.assign(onPR.issue, { number: 2, pull_request: {} });
    config = 'limits: {max_comments: 0}';
    const cross = await prepare(gh, onPR, { run: '16', attempt: '1', actor: 'dev' });
    assert.equal(cross?.request.text, 'Keep this exact footer instruction');
    assert.deepEqual(cross?.task.comments, []);
    config = '';
    gh.issue = getIssue;
    gh.comments = getComments;
    gh.request = fetch;
    const old = pr.head.sha;
    pr.head.sha = base;
    await assert.rejects(gh.assertPR(2, 'pr-worker/issue-1', 'main', base, old), /Superseded/);
    pr.head.sha = old;
    c.body = status(1, 103, '12', 'active', 'Busy');
    const stop = event(104, '@worker stop');
    Object.assign(stop.issue, { number: 2, pull_request: {} });
    await prepare(gh, stop, { run: '13', attempt: '1', actor: 'dev' });
    assert.equal(cancel, '12');
    c.body = status(1, 103, '12', 'active', 'Busy');
    gh.getRun = async (id) => ({
      id: Number(id),
      workflow_id: id === '13' ? 44 : 33,
      repository: { full_name: 'a/b' },
      event: 'issue_comment',
      status: 'in_progress',
    });
    cancel = '';
    await assert.rejects(
      prepare(gh, stop, { run: '13', attempt: '1', actor: 'dev' }),
      /authenticate/,
    );
    assert.equal(cancel, '');
  }));
test('report search finds authenticated marker beyond page one and refuses ambiguity beyond the bound', async () => {
  const gh = new GitHub('a/b', 'fixture');
  gh.request = async (path: string): Promise<any> =>
    path.endsWith('page=1')
      ? Array.from({ length: 100 }, () => ({ id: 9 }))
      : [{ id: 251, body: 'proven' }];
  assert.equal((await gh.matchingComment(1, (v) => v.body === 'proven'))?.id, 251);
});
