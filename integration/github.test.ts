import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GitHub } from '../src/github.ts';
import { prepare } from '../src/plan.ts';
import { gitBlob } from '../src/files.ts';
const sha = 'a'.repeat(40),
  tree = 'c'.repeat(40),
  newSha = 'b'.repeat(40);
type H = (m: string, p: string, b: any) => [number, unknown];
async function api(h: H, fn: (gh: GitHub) => Promise<void>) {
  const ss = createServer(async (q, r) => {
    let b = '';
    for await (const s of q) b += s;
    const [code, v] = h(
      q.method!,
      q.url!.replace('/repos/demo/site', ''),
      b ? JSON.parse(b) : null,
    );
    r.writeHead(code, { 'content-type': 'application/json' });
    r.end(code === 204 ? '' : JSON.stringify(v));
  });
  await new Promise<void>((ok) => ss.listen(0, '127.0.0.1', ok));
  try {
    await fn(
      new GitHub('demo/site', 'fixture', 'http://127.0.0.1:' + (ss.address() as AddressInfo).port),
    );
  } finally {
    ss.closeAllConnections();
    await new Promise<void>((ok) => ss.close(() => ok()));
  }
}
test('real REST transport: compare-and-swap ref, refusal on concurrent movement and default branch', async () => {
  let advanced = false;
  const log: string[] = [];
  await api(
    (m, p, b) => {
      log.push(m + ' ' + p);
      if (p === '/git/ref/heads/pr-worker/issue-1')
        return [200, { object: { sha: advanced ? newSha : sha } }];
      if (p === '/git/blobs') return [201, { sha: gitBlob(Buffer.from(b.content, 'base64')) }];
      if (p === '/git/trees') return [201, { sha: tree }];
      if (p === '/git/commits') {
        assert.equal(b.parents[0], sha);
        return [201, { sha: newSha }];
      }
      if (p === '') return [200, { node_id: 'repo', default_branch: 'main' }];
      if (p === '/graphql') {
        const ref = b.variables.input.refUpdates[0];
        assert.equal(ref.beforeOid, sha);
        assert.equal(ref.force, false);
        advanced = true;
        return [200, { data: { updateRefs: { clientMutationId: newSha } } }];
      }
      return [404, {}];
    },
    async (gh) => {
      const c = {
        path: 'footer.html',
        old: null,
        content: Buffer.from('after').toString('base64'),
        mode: '100644' as const,
      };
      assert.equal(
        await gh.publish('pr-worker/issue-1', 'main', sha, sha, tree, [c], 'Update footer'),
        newSha,
      );
      await assert.rejects(
        gh.publish('pr-worker/issue-1', 'main', sha, sha, tree, [c], 'stale'),
        /changed/,
      );
      await assert.rejects(gh.publish('main', 'main', sha, sha, tree, [c], 'bad'));
      assert.equal(log.filter((x) => x === 'POST /graphql').length, 1);
    },
  );
});
const event = (body: string, login = 'dev', isPR = false) => ({
  action: 'created',
  repository: { full_name: 'demo/site' },
  sender: { login },
  comment: { id: 5, body, user: { type: 'User', login } },
  issue: { number: 9, ...(isPR ? { pull_request: {} } : {}) },
});
const env = { actor: 'dev', run: '108', attempt: '1' };
test('denied actors, forks and duplicate deliveries do not start a model', async () => {
  for (const mode of ['denied', 'fork', 'duplicate', 'stop']) {
    const writes: string[] = [],
      marker = {
        id: 81,
        user: { login: 'github-actions[bot]', type: 'Bot' },
        body:
          '<!-- pr-worker:issue=9;event=' +
          (mode === 'duplicate' ? '5' : '4') +
          ';run=107;state=active -->',
      };
    await api(
      (m, p) => {
        if (m !== 'GET') writes.push(m + ' ' + p);
        if (p === '') return [200, { default_branch: 'main' }];
        if (p.startsWith('/git/ref/heads/main')) return [200, { object: { sha } }];
        if (p.startsWith('/contents/')) return [404, {}];
        if (p.startsWith('/collaborators/'))
          return [200, { permission: mode === 'denied' ? 'read' : 'write' }];
        if (p.includes('/issues/9/comments?'))
          return [200, ['duplicate', 'stop'].includes(mode) ? [marker] : []];
        if (p === '/issues/9')
          return [
            200,
            { title: 'Fixture', body: '', labels: [], user: { login: 'dev' }, pull_request: {} },
          ];
        if (p === '/pulls/9')
          return [
            200,
            {
              state: 'open',
              head: { repo: { full_name: 'fork/site' } },
              base: { repo: { full_name: 'demo/site' } },
            },
          ];
        if (p === '/actions/runs/108')
          return [200, { id: 108, workflow_id: 91, repository: { full_name: 'demo/site' } }];
        if (p === '/actions/runs/107')
          return [
            200,
            {
              id: 107,
              workflow_id: 91,
              status: 'in_progress',
              repository: { full_name: 'demo/site' },
              event: 'issue_comment',
            },
          ];
        if (m === 'POST' && p === '/issues/9/comments') return [201, { id: 311 }];
        if (p.endsWith('/cancel')) return [202, {}];
        if (m === 'PATCH') return [200, {}];
        return [404, {}];
      },
      async (gh) => {
        if (mode === 'fork')
          await assert.rejects(prepare(gh, event('@worker fix', 'dev', true), env), /Fork/);
        else
          assert.equal(
            await prepare(gh, event(mode === 'stop' ? '@worker stop' : '@worker fix'), env),
            null,
          );
        assert.equal(writes.length, mode === 'stop' ? 3 : mode === 'fork' ? 1 : 0);
      },
    );
  }
});
