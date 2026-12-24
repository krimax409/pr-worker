import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { temporary } from '../src/process.ts';
import { manifest } from '../src/media.ts';
import { GitHub } from '../src/github.ts';
import { renderNativePreview, publishNativePreview } from '../src/pr-artifacts.ts';
import { readConfig } from '../src/policy.ts';
import { report } from '../src/stages.ts';
import type { Plan } from '../src/plan.ts';
import type { Review } from '../src/review.ts';
import type { Verification } from '../src/verify.ts';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1sAAAAASUVORK5CYII=',
  'base64',
);
const base = 'a'.repeat(40),
  head = 'b'.repeat(40),
  other = 'c'.repeat(40);
const target = {
  repository: 'demo/site',
  visibility: 'private' as const,
  pr: 7,
  base: 'main',
  branch: 'worker/issue-7',
  baseSha: base,
  beforeSha: base,
  headSha: head,
};
const cfg = { full_name: target.repository, private: true, visibility: 'private' };
async function images(dir: string): Promise<Verification['preview']> {
  for (const side of ['before', 'after']) {
    await mkdir(join(dir, side));
    for (const vp of ['desktop', 'mobile']) await writeFile(join(dir, side, vp + '.png'), png);
  }
  const files = await manifest(dir);
  return { status: 'created', files: files.map((f) => f.path), manifest: files };
}

test('native rendering uses only exact hashed primary screenshots, panel labels and immutable SHAs', () =>
  temporary('native', async (dir) => {
    const preview = await images(dir),
      html = await renderNativePreview(dir, preview, ['desktop', 'mobile'], base, head);
    assert.ok(html);
    assert.ok(html.includes(base) && html.includes(head));
    const data = [...html.matchAll(/src="data:image\/png;base64,([A-Za-z0-9+/=]+)"/g)];
    assert.equal(data.length, 4);
    for (const d of data) assert.deepEqual(Buffer.from(d[1], 'base64'), png);
    assert.doesNotMatch(html, /<script|https?:|<iframe|onload=/i);
    assert.match(html, /default-src 'none'/);
    assert.equal(
      await renderNativePreview(dir, { ...preview, manifest: undefined }, ['desktop'], base, head),
      null,
    );
    await assert.rejects(
      renderNativePreview(dir, preview, ['desktop"><script>'], base, head),
      /viewport/,
    );
    await assert.rejects(renderNativePreview(dir, preview, ['desktop'], 'main', head), /revisions/);
    await writeFile(join(dir, 'after/desktop.png'), Buffer.concat([png, Buffer.from('bad')]));
    await assert.rejects(renderNativePreview(dir, preview, ['desktop'], base, head));
    await unlink(join(dir, 'after/desktop.png'));
    await symlink('../before/desktop.png', join(dir, 'after/desktop.png'));
    await assert.rejects(renderNativePreview(dir, preview, ['desktop'], base, head));
  }));

test('native rendering handles after-only, scenario-only, manifest mismatch, and excessive HTML budget', () =>
  temporary('native-partial', async (dir) => {
    await mkdir(join(dir, 'after'));
    await writeFile(join(dir, 'after/desktop.png'), png);
    let files = await manifest(dir),
      p: Verification['preview'] = {
        status: 'partial',
        files: files.map((f) => f.path),
        manifest: files,
      };
    const body = await renderNativePreview(dir, p, ['desktop', 'mobile'], base, head);
    assert.match(body!, /No capture for this revision/);
    assert.equal([...body!.matchAll(/data:image\/png/g)].length, 1);
    assert.equal(await renderNativePreview(dir, p, ['mobile'], base, head), null);
    await assert.rejects(
      renderNativePreview(dir, { ...p, files: [] }, ['desktop'], base, head),
      /manifest mismatch/,
    );
    // Oversized PNG-like evidence (sniffer-valid); no decode/publish is needed to reject by bound.
    await writeFile(
      join(dir, 'after/desktop.png'),
      Buffer.concat([
        png.subarray(0, png.length - 12),
        Buffer.alloc(680_000),
        png.subarray(png.length - 12),
      ]),
    );
    files = await manifest(dir);
    p = { ...p, manifest: files };
    await assert.rejects(renderNativePreview(dir, p, ['desktop'], base, head), /size limit/);
  }));

test('native REST publication is scoped to private same-repo live PR revision; fail soft without fallback network writes', () =>
  temporary('native-rest', async (dir) => {
    const preview = await images(dir);
    let requests: { path: string; method: string; version?: string }[] = [],
      writes = 0,
      mode = 'ok';
    const api = createServer(async (q, r) => {
      const path = q.url ?? '';
      requests.push({
        path,
        method: q.method ?? '',
        version: q.headers['x-github-api-version'] as string,
      });
      r.setHeader('content-type', 'application/json');
      const send = (o: object) => r.end(JSON.stringify(o));
      if (path === '/repos/demo/site')
        return send(mode === 'public' ? { ...cfg, private: false, visibility: 'public' } : cfg);
      if (path === '/repos/demo/site/git/ref/heads/main') return send({ object: { sha: base } });
      if (path === '/repos/demo/site/git/ref/heads/worker/issue-7')
        return send({ object: { sha: mode === 'stale' ? other : head } });
      if (path === '/repos/demo/site/pulls/7')
        return send({
          state: mode === 'closed' ? 'closed' : 'open',
          head: {
            repo: { full_name: mode === 'fork' ? 'foreign/site' : target.repository },
            ref: target.branch,
            sha: head,
          },
          base: { repo: { full_name: target.repository }, ref: target.base, sha: base },
        });
      if (
        path === '/repos/demo/site/pulls/7/artifacts/PR-Worker%20visual%20preview' &&
        q.method === 'PUT'
      ) {
        writes++;
        let s = '';
        for await (const chunk of q) s += chunk;
        const body = JSON.parse(s);
        assert.equal(q.headers['x-github-api-version'], '2026-03-10');
        assert.equal(body.commit_oid, head);
        assert.equal(body.type, 'embedded_html');
        assert.match(body.body, /data:image\/png/);
        if (mode === 'unsupported') {
          r.statusCode = 404;
          return send({});
        }
        if (mode === 'denied') {
          r.statusCode = 403;
          return send({});
        }
        if (mode === 'bad-response')
          return send({
            name: 'wrong',
            type: body.type,
            commit_oid: head,
            number: 1,
            body: body.body,
          });
        return send({ number: 9, name: 'PR-Worker visual preview', ...body });
      }
      r.statusCode = 404;
      return send({});
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    try {
      const gh = new GitHub(
        'demo/site',
        'fixture',
        'http://127.0.0.1:' + (api.address() as AddressInfo).port,
      );
      let guard = 0;
      const run = (
        t = target,
        check = async () => {
          guard++;
        },
      ) => publishNativePreview(gh, t, preview, dir, ['desktop', 'mobile'], check);
      assert.deepEqual(await run(), { status: 'published', number: 9 });
      assert.equal(writes, 1);
      assert.equal(guard, 1);
      for (mode of ['public', 'stale', 'fork', 'closed']) {
        assert.deepEqual(await run(), { status: 'unavailable' });
        assert.equal(writes, 1);
      }
      assert.deepEqual(await run({ ...target, repository: 'other/site' }), {
        status: 'unavailable',
      });
      assert.equal(writes, 1);
      mode = 'ok';
      assert.deepEqual(
        await run(target, async () => {
          throw Error('Cancelled');
        }),
        { status: 'unavailable' },
      );
      assert.equal(writes, 1);
      for (mode of ['unsupported', 'denied', 'bad-response'])
        assert.deepEqual(await run(), { status: 'unavailable' });
      assert.equal(writes, 4);
      assert.ok(
        requests
          .filter((q) => q.method === 'PUT')
          .every(
            (q) =>
              q.path.includes('/repos/demo/site/pulls/7/artifacts/') && q.version === '2026-03-10',
          ),
      );
      await writeFile(join(dir, 'after/mobile.png'), Buffer.from('invalid'));
      assert.deepEqual(await run(), { status: 'unavailable' });
      assert.equal(writes, 4);
    } finally {
      api.closeAllConnections();
      await new Promise<void>((r) => api.close(() => r()));
    }
  }));

test('native preview is explicit opt-in and modifying reports cannot contradict trusted check/PR statuses', () => {
  assert.equal(readConfig('').preview.prArtifact, false);
  assert.equal(readConfig('preview: {pr_artifact: true}').preview.prArtifact, true);
  assert.throws(() => readConfig('preview: {pr_artifact: "true"}'));
  const p = {
    config: 'version: 1',
    defaults: {},
    request: { action: 'fix' },
    repository: 'demo/site',
    run: '1',
    source: base,
    startedAt: Date.now(),
  } as Plan;
  const summary = 'Unverified: no checks or PR creation were performed';
  const published = {
    sha: head,
    pr: 7,
    url: 'https://github.com/demo/site/pull/7',
    changed: 1,
    summary,
    agent: null,
    round: 0,
    checks: {
      profile: 'frontend' as const,
      preview: { status: 'created' as const, files: [] },
      checks: [{ name: 'pnpm run lint', status: 'passed' as const, ms: 1, detail: '' }],
      ms: 1,
    },
  };
  const review = {
    status: 'skipped',
    reason: 'Not enabled or no PR',
    requests: 0,
    reserved: 0,
    ms: 0,
    findings: [],
    actionable: [],
  } as Review;
  const result = report(
    p,
    published,
    review,
    'https://github.com/demo/site/actions/runs/1/artifacts/2',
  );
  assert.ok(!result.includes(summary));
  assert.match(result, /pnpm run lint: passed/);
  assert.match(result, /artifacts\/2/);
  assert.match(result, /pull\/7/);
  for (const action of ['ask', 'plan'] as const) {
    p.request.action = action;
    assert.ok(report(p, published, review, '').includes(summary));
  }
});
