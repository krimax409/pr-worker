import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitHub } from '../src/github.ts';
import { temporary } from '../src/process.ts';
import { manifest } from '../src/media.ts';
import { gitBlob, digest } from '../src/files.ts';
import { publishInlineMedia, inlineMarkdown, primaryFiles } from '../src/inline-preview.ts';
import { readConfig } from '../src/policy.ts';
import type { Verification } from '../src/verify.ts';
import type { InlineTarget } from '../src/inline-preview.ts';
const base = 'a'.repeat(40),
  head = 'b'.repeat(40),
  root = 'c'.repeat(40),
  tree = 'd'.repeat(40),
  dirTree = 'e'.repeat(40);
const target: InlineTarget = {
  repository: 'fixture/site',
  visibility: 'private',
  pr: 7,
  branch: 'worker/issue-7',
  base: 'main',
  baseSha: base,
  beforeSha: base,
  headSha: head,
  run: '16',
  attempt: '1',
  round: 0,
};
const branch = 'pr-worker-preview-assets/pr-7/run-16-1-0';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1sAAAAASUVORK5CYII=',
  'base64',
);
async function images(dir: string): Promise<Verification['preview']> {
  for (const side of ['before', 'after']) {
    await mkdir(join(dir, side));
    for (const vp of ['desktop', 'mobile']) await writeFile(join(dir, side, vp + '.png'), png);
  }
  const m = await manifest(dir);
  return { status: 'created', files: m.map((f) => f.path), manifest: m };
}
function mock() {
  const gh = new GitHub('fixture/site', 'fixture');
  const refs = new Map([
      ['main', base],
      [target.branch, head],
    ]),
    blobs = new Map<string, Buffer>();
  const calls: { path: string; method: string; body: any }[] = [];
  let entries: any[] = [],
    commit: any = null,
    mode = 'ok';
  gh.request = async (path: string, method = 'GET', body: any, code?: number): Promise<any> => {
    calls.push({ path, method, body });
    if (path === '')
      return {
        full_name: target.repository,
        private: mode !== 'public',
        visibility: mode === 'public' ? 'public' : 'private',
        default_branch: 'main',
      };
    if (path === '/pulls/7')
      return {
        state: mode === 'closed' ? 'closed' : 'open',
        head: {
          repo: { full_name: mode === 'fork' ? 'foreign/site' : target.repository },
          ref: target.branch,
          sha: refs.get(target.branch),
        },
        base: { repo: { full_name: target.repository }, ref: 'main', sha: base },
      };
    if (path.startsWith('/git/ref/heads/')) {
      const name = decodeURIComponent(path.slice('/git/ref/heads/'.length)),
        sha = refs.get(name);
      if (!sha) {
        assert.equal(code, 404);
        return null;
      }
      return { object: { sha } };
    }
    if (path === '/git/blobs' && method === 'POST') {
      const bytes = Buffer.from(body.content, 'base64');
      const sha = gitBlob(bytes);
      blobs.set(sha, bytes);
      return { sha: mode === 'wrong-blob' ? dirTree : sha };
    }
    if (path.startsWith('/git/blobs/') && method === 'GET') {
      const sha = path.slice('/git/blobs/'.length),
        b = blobs.get(sha)!;
      return { sha, encoding: 'base64', size: b.length, content: b.toString('base64') };
    }
    if (path === '/git/trees' && method === 'POST') {
      assert.equal(Object.hasOwn(body, 'base_tree'), false);
      entries = body.tree;
      return { sha: tree };
    }
    if (path === '/git/commits' && method === 'POST') {
      assert.deepEqual(body.parents, []);
      assert.equal(body.tree, tree);
      commit = { sha: root, tree: { sha: tree }, parents: [], message: body.message };
      return { sha: root };
    }
    if (path === '/git/refs' && method === 'POST') {
      assert.equal(body.ref, 'refs/heads/' + branch);
      assert.equal(body.sha, root);
      assert.ok(!refs.has(branch));
      refs.set(branch, body.sha);
      return { ref: body.ref, object: { sha: root } };
    }
    if (path === '/git/commits/' + root) {
      return commit;
    }
    if (path === '/git/trees/' + tree + '?recursive=1')
      return {
        tree: [
          ...entries,
          ...Array.from(new Set(entries.map((f) => f.path.split('/')[0]))).map((path) => ({
            path,
            type: 'tree',
            mode: '040000',
            sha: dirTree,
          })),
          ...(mode === 'extra'
            ? [{ path: 'bad.txt', type: 'blob', mode: '100644', sha: base }]
            : []),
        ],
        truncated: false,
      };
    if (path.startsWith('/contents/')) {
      const file = entries.find((x) => x.path === path.split('?')[0].slice('/contents/'.length));
      const b = blobs.get(file.sha)!;
      return {
        type: 'file',
        encoding: 'base64',
        size: b.length,
        sha: file.sha,
        content: b.toString('base64'),
      };
    }
    throw Error(path);
  };
  return {
    gh,
    refs,
    blobs,
    calls,
    mode: (s: string) => {
      mode = s;
    },
    get entries() {
      return entries;
    },
  };
}
test('inline uses fresh same-repository root media ref and documented immutable Markdown; idempotent and no application branch writes', () =>
  temporary('inline', async (d) => {
    const p = await images(d),
      m = mock();
    let checks = 0;
    const guard = async () => {
      checks++;
    };
    const sha = await publishInlineMedia(m.gh, target, p, d, ['desktop', 'mobile'], guard);
    assert.equal(sha, root);
    assert.equal(checks, 2);
    assert.equal(m.refs.get(branch), root);
    assert.equal(m.refs.get(target.branch), head);
    assert.equal(m.refs.get('main'), base);
    assert.deepEqual(
      m.entries.map((x) => x.path),
      ['before/desktop.png', 'after/desktop.png', 'before/mobile.png', 'after/mobile.png'],
    );
    assert.ok(m.entries.every((x) => x.type === 'blob' && x.mode === '100644'));
    assert.equal(m.calls.filter((q) => q.method === 'POST' && q.path === '/git/refs').length, 1);
    const initial = m.calls.filter((q) => q.method === 'POST').length;
    const md = await inlineMarkdown(m.gh, target, p, ['desktop', 'mobile'], sha!, true, guard);
    assert.equal((md.match(/!\[/g) || []).length, 4);
    for (const file of p.files)
      assert.ok(md.includes('../blob/' + root + '/' + file + '?raw=true'));
    assert.doesNotMatch(md, /https?:|data:/);
    assert.match(md, new RegExp(head.slice(0, 12)));
    assert.equal(await publishInlineMedia(m.gh, target, p, d, ['desktop', 'mobile'], guard), root);
    assert.equal(m.calls.filter((q) => q.method === 'POST').length, initial);
    m.mode('extra');
    await assert.rejects(
      inlineMarkdown(m.gh, target, p, ['desktop'], root, false, guard),
      /Unexpected files/,
    );
  }));
test('private visibility changes, forks, stale refs, cancellation, namespace collision and tamper fail before write', () =>
  temporary('inline-deny', async (d) => {
    const p = await images(d);
    const guard = async () => {};
    for (const mode of ['public', 'fork', 'closed', 'wrong-blob', 'extra']) {
      const m = mock();
      m.mode(mode);
      await assert.rejects(publishInlineMedia(m.gh, target, p, d, ['desktop', 'mobile'], guard));
      assert.ok(!m.refs.has(branch));
    }
    const stale = mock();
    stale.refs.set(target.branch, dirTree);
    await assert.rejects(
      publishInlineMedia(stale.gh, target, p, d, ['desktop'], guard),
      /Superseded/,
    );
    assert.equal(stale.calls.filter((q) => q.method === 'POST').length, 0);
    const collision = mock();
    collision.refs.set(branch, base);
    await assert.rejects(publishInlineMedia(collision.gh, target, p, d, ['desktop'], guard));
    assert.equal(collision.calls.filter((q) => q.method === 'POST').length, 0);
    const cancelled = mock();
    let count = 0;
    await assert.rejects(
      publishInlineMedia(cancelled.gh, target, p, d, ['desktop'], async () => {
        if (++count === 2) throw Error('Cancelled');
      }),
      /Cancelled/,
    );
    assert.ok(!cancelled.refs.has(branch));
    const unknown = mock();
    assert.equal(
      await publishInlineMedia(
        unknown.gh,
        { ...target, visibility: undefined },
        p,
        d,
        ['desktop'],
        guard,
      ),
      null,
    );
    assert.equal(unknown.calls.length, 0);
    await writeFile(join(d, 'after/desktop.png'), Buffer.from('changed'));
    const tampered = mock();
    await assert.rejects(publishInlineMedia(tampered.gh, target, p, d, ['desktop'], guard));
    assert.equal(tampered.calls.length, 0);
  }));
test('media size and config fail closed; no metadata leakage or raw URLs from arbitrary input', () =>
  temporary('inline-size', async (d) => {
    const p = await images(d);
    assert.equal(readConfig('').preview.inlineImages, false);
    assert.equal(readConfig('preview: {inline_images: true}').preview.inlineImages, true);
    assert.throws(() => readConfig('preview: {inline_images: "yes"}'));
    assert.throws(() => primaryFiles(p, ['desktop?raw=true']), /viewport/);
    assert.throws(() => primaryFiles({ ...p, files: [] }, ['desktop']), /manifest/);
    const tooBig = { ...p, manifest: p.manifest!.map((x) => ({ ...x, bytes: 1024 * 1024 + 1 })) };
    assert.throws(() => primaryFiles(tooBig, ['desktop']), /size/);
    assert.deepEqual(primaryFiles(p, ['tablet']), []);
    assert.equal(digest(png), p.manifest![0].sha);
  }));
