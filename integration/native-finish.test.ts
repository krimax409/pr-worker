import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GitHub, status } from '../src/github.ts';
import { manifest } from '../src/media.ts';
import { gitBlob } from '../src/files.ts';
import { temporary } from '../src/process.ts';
import { save, runStage } from '../src/stages.ts';
import type { Plan } from '../src/plan.ts';
import type { Verification } from '../src/verify.ts';

test('trusted finish writes native preview only for matching plan, passes SHA and preserves ZIP/report on API failure', () =>
  temporary('native-finish', async (d) => {
    const base = 'a'.repeat(40),
      head = 'b'.repeat(40),
      rt = join(d, 'pr-worker'),
      root = join(rt, 'media');
    const p: Plan = {
      version: 1,
      repository: 'fixture/site',
      repositoryVisibility: 'private',
      source: base,
      trusted: base,
      baseSha: base,
      run: '7',
      attempt: '1',
      event: 15,
      issue: 1,
      origin: 1,
      actor: 'dev',
      statusID: 50,
      branch: 'pr-worker/issue-1',
      base: 'main',
      existing: null,
      pr: null,
      config: 'preview: {pr_artifact: true, viewports: {desktop: [800, 600]}}',
      defaults: {},
      request: { action: 'fix', text: '' },
      task: { title: 'Fixture', description: '', author: 'dev', comments: [], labels: [] },
      developer: '',
      instructions: '',
      reviewer: '',
      bot: 'github-actions[bot]',
      demo: false,
      deadline: Date.now() + 60000,
    };
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1sAAAAASUVORK5CYII=',
      'base64',
    );
    await mkdir(join(root, 'before'), { recursive: true });
    await mkdir(join(root, 'after'));
    await writeFile(join(root, 'before/desktop.png'), png);
    await writeFile(join(root, 'after/desktop.png'), png);
    const files = await manifest(root),
      v: Verification = {
        profile: 'content',
        checks: [{ name: 'Build', status: 'passed', ms: 1, detail: '' }],
        preview: { status: 'created', files: files.map((f) => f.path), manifest: files },
        ms: 2,
      };
    const pub = {
      sha: head,
      pr: 2,
      url: 'https://github.com/fixture/site/pull/2',
      changed: 1,
      round: 0,
      checks: v,
      agent: null,
      summary: 'Checks were not run and PR not created',
    };
    const gh = new GitHub('fixture/site', 'fixture');
    let native = 0,
      mode = 'ok',
      report = '',
      prReport = '';
    gh.head = async (n) => (n === 'main' ? base : head);
    gh.defaultBranch = async () => 'main';
    gh.permission = async () => 'write';
    gh.pr = async () => ({
      state: 'open',
      head: { repo: { full_name: p.repository }, ref: p.branch, sha: head },
      base: { repo: { full_name: p.repository }, ref: p.base, sha: base },
    });
    gh.request = async (path, method, payload: any): Promise<any> => {
      if (path === '/issues/comments/50')
        return {
          id: 50,
          user: { type: 'Bot', login: p.bot },
          body: status(p.issue, p.event, p.run, 'active', 'Busy'),
        };
      if (path === '')
        return {
          full_name: p.repository,
          visibility: 'private',
          private: true,
          default_branch: 'main',
        };
      if (path === '/pulls/2/artifacts/PR-Worker%20visual%20preview' && method === 'PUT') {
        native++;
        assert.equal(payload.commit_oid, head);
        assert.match(payload.body, /data:image\/png/);
        if (mode === 'unsupported') throw Error('GitHub API returned 404');
        return { name: 'PR-Worker visual preview', number: 1, ...payload };
      }
      throw Error(path);
    };
    const legacy = {
      id: 42,
      user: { type: 'Bot', login: p.bot },
      body: '<!-- pr-worker:pr-report -->\nHistorical legacy report',
    };
    const reports = [legacy];
    gh.matchingComment = async (_issue, match) => reports.find(match) ?? null;
    gh.createComment = async (_issue, body) => {
      const c = { id: 43 + reports.length, user: { type: 'Bot', login: p.bot }, body };
      reports.push(c);
      prReport = body;
      return { id: c.id };
    };
    gh.editComment = async (id, body) => {
      if (id === 50) report = body;
      else {
        const c = reports.find((c) => c.id === id);
        assert.ok(c);
        assert.notEqual(c.id, 42);
        c.body = body;
        prReport = body;
      }
      return { id };
    };
    Object.assign(process.env, {
      GITHUB_REPOSITORY: p.repository,
      GITHUB_RUN_ID: p.run,
      GITHUB_RUN_ATTEMPT: p.attempt,
      RUNNER_TEMP: d,
      'INPUT_PLAN-DIGEST': await save(rt + '/plan', 'plan', p),
      'INPUT_DRAFT-DIGEST': await save(rt + '/draft', 'draft', { proposal: {}, agent: null }),
      'INPUT_CHECKS-DIGEST': await save(rt + '/checks', 'checks', v),
      'INPUT_PUBLISHED-DIGEST': await save(rt + '/published', 'published', pub),
      'INPUT_REVIEW-DIGEST': await save(rt + '/review', 'review', {
        status: 'skipped',
        reason: 'Not enabled or no PR',
        requests: 0,
        reserved: 0,
        ms: 0,
        findings: [],
        actionable: [],
      }),
      'INPUT_MEDIA-URL': 'https://github.com/fixture/site/actions/runs/7/artifacts/123',
    });
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.equal(native, 1);
    assert.match(report, /Visual comparison/);
    assert.match(prReport, /Visual comparison/);
    assert.match(prReport, /https:\/\/github\.com\/fixture\/site\/pull\/2\/artifacts\/1/);
    assert.match(prReport, /artifacts\/123/);
    assert.doesNotMatch(report, /Checks were not run/);
    assert.equal(reports.length, 2);
    assert.equal(legacy.body, '<!-- pr-worker:pr-report -->\nHistorical legacy report');
    assert.match(prReport, /<!-- pr-worker:pr-report;run=7;attempt=1;event=15 -->/);
    mode = 'unsupported';
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.equal(native, 2);
    assert.match(report, /Native PR preview unavailable/);
    assert.match(report, /artifacts\/123/);
    assert.match(report, /Build: passed/);
    assert.equal(reports.length, 2, 'Same run and attempt should update only its own report.');
    process.env['INPUT_MEDIA-URL'] = 'https://github.com/foreign/site/actions/runs/7/artifacts/123';
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.equal(native, 2);
    assert.doesNotMatch(report, /Native PR preview unavailable|Visual comparison|foreign\/site/);

    // Exercise the trusted inline-media stage and final Conversation publication end-to-end.
    p.config = 'preview: {inline_images: true, viewports: {desktop: [800, 600]}}';
    const mediaSha = 'c'.repeat(40),
      treeSha = 'd'.repeat(40),
      dirSha = 'e'.repeat(40),
      mediaRef = 'pr-worker-preview-assets/pr-2/run-7-1-0';
    let ref = '',
      mediaCommit: any,
      mediaFiles: any[] = [],
      refWrites = 0;
    const orig = gh.request.bind(gh);
    gh.head = async (n) => (n === 'main' ? base : n === mediaRef ? ref || null : head);
    gh.tree = async (sha) => {
      assert.equal(sha, mediaSha);
      return {
        sha: treeSha,
        index: new Map(
          [
            ...mediaFiles,
            ...['before', 'after'].map((path) => ({
              path,
              type: 'tree',
              mode: '040000',
              sha: dirSha,
            })),
          ].map((f) => [f.path, f]),
        ),
      };
    };
    gh.contents = async (path, sha) => {
      assert.equal(sha, mediaSha);
      assert.ok(mediaFiles.some((f) => f.path === path));
      return png;
    };
    gh.request = async (path, method, body: any): Promise<any> => {
      if (path === '/git/blobs' && method === 'POST') {
        assert.deepEqual(Buffer.from(body.content, 'base64'), png);
        return { sha: gitBlob(png) };
      }
      if (path === '/git/blobs/' + gitBlob(png))
        return {
          sha: gitBlob(png),
          encoding: 'base64',
          size: png.length,
          content: png.toString('base64'),
        };
      if (path === '/git/trees' && method === 'POST') {
        mediaFiles = body.tree;
        assert.equal(mediaFiles.length, 2);
        return { sha: treeSha };
      }
      if (path === '/git/commits' && method === 'POST') {
        assert.deepEqual(body.parents, []);
        mediaCommit = { ...body, parents: [], tree: { sha: treeSha } };
        return { sha: mediaSha };
      }
      if (path === '/git/refs' && method === 'POST') {
        assert.equal(body.ref, 'refs/heads/' + mediaRef);
        assert.equal(body.sha, mediaSha);
        refWrites++;
        ref = mediaSha;
        return { ref: body.ref, object: { sha: mediaSha } };
      }
      if (path === '/git/commits/' + mediaSha) return mediaCommit;
      return orig(path, method, body);
    };
    process.env['INPUT_PLAN-DIGEST'] = await save(rt + '/plan', 'plan', p);
    process.env['INPUT_MEDIA-URL'] = 'https://github.com/fixture/site/actions/runs/7/artifacts/123';
    const out = join(d, 'github-output');
    await writeFile(out, '');
    process.env.GITHUB_OUTPUT = out;
    await runStage('inline-media', new AbortController().signal, resolve('assets'), () => gh);
    assert.equal(refWrites, 1);
    const output = await readFile(out, 'utf8');
    assert.match(output, new RegExp('inline-sha=' + mediaSha));
    process.env['INPUT_INLINE-SHA'] = mediaSha;
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.equal(native, 2);
    assert.equal(refWrites, 1);
    assert.match(prReport, /Visual comparison \(before \/ after\)/);
    assert.equal((prReport.match(/!\[/g) || []).length, 2);
    assert.ok(prReport.includes('../blob/' + mediaSha + '/before/desktop.png?raw=true'));
    assert.ok(prReport.includes('../blob/' + mediaSha + '/after/desktop.png?raw=true'));
    assert.doesNotMatch(report, /!\[/);
    assert.match(prReport, /artifacts\/123/);
    // Foreign/invented media commit outputs never create Markdown; ZIP remains usable.
    process.env['INPUT_INLINE-SHA'] = 'f'.repeat(40);
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.doesNotMatch(prReport, /!\[/);
    assert.match(prReport, /Inline images unavailable/);
    assert.match(prReport, /artifacts\/123/);
    // A real paid report must survive a later free preview. The previous report count stays intact.
    p.config = 'models: {coder: {id: fixture, efforts: [none]}}';
    p.run = '8';
    p.event = 16;
    p.request.action = 'fix';
    process.env.GITHUB_RUN_ID = p.run;
    process.env['INPUT_PLAN-DIGEST'] = await save(rt + '/plan', 'plan', p);
    process.env['INPUT_MEDIA-URL'] = '';
    const paidUsage = {
      requests: 5,
      retries: 0,
      input: 2400,
      output: 350,
      reasoning: 120,
      cacheRead: 6400,
      cacheWrite: 30,
      total: null,
      cost: 0.00234,
      costKind: 'reported',
      usageCoverage: 'complete',
      wallMs: 35500,
      reserved: 0.04567,
      cacheHit: false,
    };
    process.env['INPUT_PUBLISHED-DIGEST'] = await save(rt + '/published', 'published', {
      ...pub,
      agent: paidUsage,
    });
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.equal(reports.length, 3);
    const paidReport = reports.at(-1)!;
    const paidBody = paidReport.body;
    assert.match(paidBody, /\$0\.00234/);
    assert.match(paidBody, /\$0\.04567/);
    p.run = '9';
    p.event = 17;
    p.request.action = 'preview';
    process.env.GITHUB_RUN_ID = p.run;
    process.env['INPUT_PLAN-DIGEST'] = await save(rt + '/plan', 'plan', p);
    process.env['INPUT_PUBLISHED-DIGEST'] = await save(rt + '/published', 'published', {
      ...pub,
      agent: null,
      changed: 0,
    });
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.equal(reports.length, 4);
    assert.equal(paidReport.body, paidBody);
    assert.match(reports.at(-1)!.body, /\$0\.00 \(no model requests\)/);
    assert.doesNotMatch(reports.at(-1)!.body, /0\.00234/);
    // Standalone PR-initiated work also gets a separate historical report, not only a mutable status.
    p.run = '10';
    p.event = 18;
    p.issue = pub.pr;
    process.env.GITHUB_RUN_ID = p.run;
    process.env['INPUT_PLAN-DIGEST'] = await save(rt + '/plan', 'plan', p);
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.equal(reports.length, 5);
    assert.match(reports.at(-1)!.body, /run=10;attempt=1;event=18/);
    delete process.env.GITHUB_OUTPUT;
    delete process.env['INPUT_INLINE-SHA'];
  }));
