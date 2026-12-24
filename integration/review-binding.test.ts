import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GitHub, status } from '../src/github.ts';
import { temporary } from '../src/process.ts';
import { save, runStage } from '../src/stages.ts';
import type { Plan } from '../src/plan.ts';
test('immutable review of A cannot authorize repair or green report after PR changes to B with identical file count', () =>
  temporary('review-binding', async (d) => {
    const base = 'a'.repeat(40),
      head = 'b'.repeat(40),
      other = 'c'.repeat(40),
      rt = join(d, 'pr-worker');
    await mkdir(rt);
    const p: Plan = {
      version: 1,
      repository: 'a/b',
      source: head,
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
      existing: head,
      pr: 2,
      config: 'review: {enabled: true}',
      defaults: {},
      request: { action: 'review', text: '' },
      task: { title: 'Review sample', description: '', author: 'dev', comments: [], labels: [] },
      developer: '',
      instructions: '',
      reviewer: '',
      bot: 'github-actions[bot]',
      demo: false,
      deadline: Date.now() + 60000,
    };
    const v = { profile: 'content', checks: [], preview: { status: 'skipped', files: [] }, ms: 0 },
      gh = new GitHub('a/b', 'fixture');
    let ref = head,
      immutable = 0;
    let final = '';
    gh.head = async (n) => (n === 'main' ? base : ref);
    gh.pr = async () => ({
      state: 'open',
      head: { repo: { full_name: 'a/b' }, ref: p.branch, sha: ref },
      base: { repo: { full_name: 'a/b' }, ref: 'main', sha: '1'.repeat(40) },
      changed_files: 1,
    });
    gh.compare = async (left, right) => {
      assert.equal(left, base);
      assert.equal(right, head);
      immutable++;
      ref = other;
      return { files: [{ filename: 'footer.txt', patch: '@@ -1 +1 @@\n-2025\n+2026' }] };
    };
    gh.request = async (path: string): Promise<any> => {
      if (path === '/issues/comments/50')
        return {
          id: 50,
          user: { type: 'Bot', login: 'github-actions[bot]' },
          body: status(1, 15, '7', 'active', 'Busy'),
        };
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
    gh.createComment = async (_issue, _body) => ({ id: 43 });
    gh.editComment = async (id, b) => {
      if (id === 50) final = b;
      return { id };
    };
    Object.assign(process.env, {
      GITHUB_REPOSITORY: 'a/b',
      GITHUB_RUN_ID: '7',
      GITHUB_RUN_ATTEMPT: '1',
      RUNNER_TEMP: d,
      'INPUT_PLAN-DIGEST': await save(rt + '/plan', 'plan', p),
      'INPUT_DRAFT-DIGEST': await save(rt + '/draft', 'draft', { proposal: {}, agent: null }),
      'INPUT_CHECKS-DIGEST': await save(rt + '/checks', 'checks', v),
      'INPUT_PUBLISHED-DIGEST': await save(rt + '/published', 'published', {
        sha: head,
        pr: 2,
        url: 'https://github.com/a/b/pull/2',
        changed: 0,
        round: 0,
        checks: v,
        agent: null,
        summary: '',
      }),
    });
    await runStage('review', new AbortController().signal, resolve('assets'), () => gh);
    let result = JSON.parse(await readFile(rt + '/review/review.json', 'utf8'));
    assert.equal(immutable, 1);
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.actionable, []);
    assert.match(result.reason, /superseded/);
    process.env['INPUT_REVIEW-DIGEST'] = await save(rt + '/review', 'review', {
      ...result,
      status: 'passed',
      reason: '',
    });
    await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
    assert.match(final, /superseded/i);
    assert.ok(!final.includes('Independent review: passed'));
    p.config += '\nagent: {language: ru}\npreview: {preview_url: https://preview.example.org/site}';
    process.env['INPUT_PLAN-DIGEST'] = await save(rt + '/plan', 'plan', p);
    process.env['INPUT_STORAGE-DIGEST'] = await save(rt + '/storage', 'storage', {
      status: 'stored',
      links: ['https://preview.example.org/image.png'],
    });
    try {
      await runStage('finish', new AbortController().signal, resolve('assets'), () => gh);
      assert.match(final, /Приватное превью 1/);
      assert.match(final, /Тестовая версия/);
      assert.ok(!final.includes('Configured preview deployment'));
    } finally {
      delete process.env['INPUT_STORAGE-DIGEST'];
    }
  }));
