import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GitHub, status } from '../src/github.ts';
import { temporary } from '../src/process.ts';
import { save, runStage } from '../src/stages.ts';
import type { Plan } from '../src/plan.ts';

test(
  'a real PR-Agent finding survives an automatic no-change repair without another review request, commit or retry',
  { skip: !process.env.WORKER_RUN_REVIEW, timeout: 180000 },
  () =>
    temporary('unchanged', async (d) => {
      const base = 'a'.repeat(40),
        head = 'b'.repeat(40),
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
        config: 'review: {enabled: true, auto_fix: true, max_iterations: 2}',
        defaults: {},
        request: { action: 'fix', text: 'Update footer' },
        task: { title: 'Footer', description: '', author: 'dev', comments: [], labels: [] },
        developer: '',
        instructions: '',
        reviewer: '',
        bot: 'github-actions[bot]',
        demo: true,
        deadline: Date.now() + 150000,
      };
      const v = {
          profile: 'content',
          checks: [],
          preview: { status: 'skipped', files: [] },
          ms: 0,
        },
        gh = new GitHub('a/b', 'fixture');
      let compares = 0,
        final = '';
      gh.head = async (n) => (n === 'main' ? base : head);
      gh.pr = async () => ({
        state: 'open',
        head: { repo: { full_name: 'a/b' }, ref: p.branch, sha: head },
        base: { repo: { full_name: 'a/b' }, ref: 'main', sha: base },
        changed_files: 1,
      });
      gh.compare = async (left, right) => {
        assert.equal(left, base);
        assert.equal(right, head);
        compares++;
        return {
          files: [
            {
              filename: 'fixtures/site/index.html',
              patch:
                '@@ -1 +1 @@\n-<footer>2025</footer>\n+<footer>Field Notes Studio · DRAFT</footer>',
            },
          ],
        };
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
      gh.matchingComment = async (_i, match) => {
        const a = {
          id: 42,
          user: { type: 'Bot', login: p.bot },
          body: '<!-- pr-worker:pr-report -->',
        };
        return match(a) ? a : null;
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
        GITHUB_OUTPUT: join(d, 'out'),
        'INPUT_PLAN-DIGEST': await save(rt + '/plan', 'plan', p),
        'INPUT_DRAFT-DIGEST': await save(rt + '/draft', 'draft', { proposal: {}, agent: null }),
        'INPUT_CHECKS-DIGEST': await save(rt + '/checks', 'checks', v),
      });
      const publication = async (changed: number) => {
        process.env['INPUT_PUBLISHED-DIGEST'] = await save(rt + '/published', 'published', {
          sha: head,
          pr: 2,
          url: 'https://github.com/a/b/pull/2',
          changed,
          round: changed ? 0 : 1,
          checks: v,
          agent: null,
          summary: '',
        });
      };
      const stage = (s: string) =>
        runStage(s, new AbortController().signal, resolve('assets'), () => gh);
      await publication(1);
      await stage('review');
      const next = JSON.parse(await readFile(rt + '/next/plan.json', 'utf8'));
      assert.equal(next.cycle.unresolved.actionable.length, 1);
      assert.equal(next.cycle.unresolved.headSha, head);
      process.env['INPUT_PLAN-DIGEST'] = await save(rt + '/plan', 'plan', next);
      await publication(0);
      await stage('review');
      const result = JSON.parse(await readFile(rt + '/review/review.json', 'utf8'));
      assert.equal(result.status, 'findings');
      assert.equal(result.requests, 0);
      assert.equal(result.actionable.length, 1);
      assert.equal(compares, 1);
      assert.ok((await readFile(join(d, 'out'), 'utf8')).trim().endsWith('again=false'));
      process.env['INPUT_REVIEW-DIGEST'] = await save(rt + '/review', 'review', result);
      await stage('finish');
      assert.match(final, /Needs attention/);
      assert.match(final, /Replace the draft placeholder/);
      assert.match(final, /No new changes or commit/);
    }),
);
