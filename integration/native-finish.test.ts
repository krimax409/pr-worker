import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GitHub, status } from '../src/github.ts';
import { manifest } from '../src/media.ts';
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
          body: status(1, 15, '7', 'active', 'Busy'),
        };
      if (path === '') return { full_name: p.repository, visibility: 'private', private: true };
      if (path === '/pulls/2/artifacts/PR-Worker%20visual%20preview' && method === 'PUT') {
        native++;
        assert.equal(payload.commit_oid, head);
        assert.match(payload.body, /data:image\/png/);
        if (mode === 'unsupported') throw Error('GitHub API returned 404');
        return { name: 'PR-Worker visual preview', number: 1, ...payload };
      }
      throw Error(path);
    };
    gh.matchingComment = async (_issue, match) => {
      const prior = {
        id: 42,
        user: { type: 'Bot', login: p.bot },
        body: '<!-- pr-worker:pr-report -->',
      };
      return match(prior) ? prior : null;
    };
    gh.editComment = async (id, body) => {
      if (id === 50) report = body;
      else if (id === 42) prReport = body;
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
    mode = 'unsupported';
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.equal(native, 2);
    assert.match(report, /Native PR preview unavailable/);
    assert.match(report, /artifacts\/123/);
    assert.match(report, /Build: passed/);
    process.env['INPUT_MEDIA-URL'] = 'https://github.com/foreign/site/actions/runs/7/artifacts/123';
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.equal(native, 2);
    assert.doesNotMatch(report, /Native PR preview unavailable|Visual comparison|foreign\/site/);
  }));
