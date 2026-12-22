import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openCode } from '../src/engine.ts';
import { prReview } from '../src/review.ts';
import { fixtureRun } from '../src/stages.ts';
import { readConfig, selectModel } from '../src/policy.ts';
import { temporary } from '../src/process.ts';
test(
  'real OpenCode → real PR-Agent finding → OpenCode repair → fresh PR-Agent pass, bounded fixture transport',
  { skip: !process.env.WORKER_RUN_ENGINE || !process.env.WORKER_RUN_REVIEW, timeout: 240000 },
  () =>
    temporary('repair-test', async (d) => {
      const path = 'fixtures/site/index.html',
        site = join(d, 'fixtures/site');
      await mkdir(site, { recursive: true });
      await cp('fixtures/site', site, { recursive: true });
      const orig = await readFile(join(d, path), 'utf8');
      const cfg = readConfig(
        'models: {coder: {id: fixture, efforts: [none]}}\nreview: {model: openai/fixture, max_iterations: 2}',
      );
      const signal = new AbortController().signal;
      for (const round of [0, 1]) {
        const task =
          round === 0 ? 'Review loop demonstration' : 'Address only authenticated review findings';
        const dev = await fixtureRun({}, task);
        try {
          const result = await openCode.run({
            cfg,
            model: selectModel(cfg),
            workspace: d,
            upstream: dev.url,
            key: 'fixture-key',
            cache: process.env.WORKER_TEST_CACHE ?? '/tmp/pr-worker-fixture-cache',
            task: { verb: 'fix', text: task, context: {}, instructions: '', developer: '' },
            signal,
          });
          assert.ok(result.usage.requests >= 2);
        } finally {
          await dev.close();
        }
        const now = await readFile(join(d, path), 'utf8');
        assert.ok(
          now.includes(round === 0 ? 'Field Notes Studio · DRAFT' : 'Field Notes Studio · 2026'),
        );
        const before = orig.trim().split('\n').at(-1)!,
          after = now.trim().split('\n').at(-1)!;
        const diff =
          'diff --git a/' +
          path +
          ' b/' +
          path +
          '\n--- a/' +
          path +
          '\n+++ b/' +
          path +
          '\n@@ -3 +3 @@\n-' +
          before +
          '\n+' +
          after +
          '\n';
        const reviewer = await fixtureRun({}, 'review');
        try {
          const r = await prReview(
            cfg,
            diff,
            new Set([path]),
            '',
            'fixture-key',
            resolve('assets'),
            signal,
            reviewer.url,
          );
          assert.equal(r.status, round === 0 ? 'findings' : 'passed', JSON.stringify(r));
          assert.equal(r.actionable.length, round === 0 ? 1 : 0);
        } finally {
          await reviewer.close();
        }
      }
    }),
);
