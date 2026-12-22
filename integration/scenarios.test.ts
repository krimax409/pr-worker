import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openCode } from '../src/engine.ts';
import { fixtureRun } from '../src/stages.ts';
import { readConfig, selectModel } from '../src/policy.ts';
import { temporary } from '../src/process.ts';
import { mockProvider } from './mock-provider.ts';
const opts = { skip: !process.env.WORKER_RUN_ENGINE, timeout: 180000 };
const cfg = readConfig('models: {coder: {id: fixture, efforts: [none]}}');
const base = {
  cfg,
  model: selectModel(cfg),
  key: 'fixture-key',
  cache: process.env.WORKER_TEST_CACHE ?? '/tmp/pr-worker-fixture-cache',
};
for (const [request, path, expect] of [
  ['Change the footer', 'index.html', 'Field Notes Studio · 2026'],
  ['Replace the logo', 'logo.svg', '#9c503a'],
  ['Change the button colour', 'style.css', 'background:#9c503a'],
  ['Shorten the animation', 'style.css', '160ms,transform 160ms'],
  ['Fix the mobile layout', 'style.css', 'padding:clamp(16px,4vw,32px)'],
  [
    'Make the footer text smaller',
    'style.css',
    'footer{border-top:1px solid #aeb8a7;padding-top:16px;font-size:15px}',
  ],
])
  test('fixture implementation: ' + request, opts, () =>
    temporary('accept', async (d) => {
      const site = join(d, 'fixtures/site');
      await cp('fixtures/site', site, { recursive: true });
      const api = await fixtureRun({}, request);
      try {
        const result = await openCode.run({
          ...base,
          task: { verb: 'fix', context: {}, text: request, instructions: '', developer: '' },
          upstream: api.url,
          workspace: d,
          signal: new AbortController().signal,
        });
        assert.ok(result.usage.requests >= 2);
        const actual = await readFile(join(site, path), 'utf8');
        assert.ok(actual.includes(expect));
        if (request.includes('smaller'))
          assert.ok(
            actual.includes('font:16px/1.5 system-ui'),
            'global type scale must not change',
          );
      } finally {
        await api.close();
      }
    }),
  );
test('actual engine does not expose protected state and a 401 becomes an error', opts, () =>
  temporary('denied', async (d) => {
    const fx = await mockProvider(() => ({ status: 401 }));
    try {
      await assert.rejects(
        openCode.run({
          ...base,
          task: {
            verb: 'ask',
            context: {},
            text: 'What does the footer say?',
            instructions: '',
            developer: '',
          },
          upstream: fx.url,
          workspace: d,
          signal: new AbortController().signal,
        }),
        /401/,
      );
    } finally {
      await fx.close();
    }
  }),
);
test('real engine honors managed read-only mode against an untrusted request', opts, () =>
  temporary('readonly', async (d) => {
    await writeFile(join(d, 'public.txt'), 'original');
    const fx = await mockProvider((_, n) =>
      n === 1
        ? { tool: { name: 'write', args: { path: '/work/public.txt', content: 'changed' } } }
        : { message: 'No source files changed.' },
    );
    try {
      await openCode.run({
        ...base,
        task: {
          verb: 'ask',
          context: {},
          text: 'Review the text.',
          instructions: '',
          developer: '',
        },
        upstream: fx.url,
        workspace: d,
        signal: new AbortController().signal,
      });
      assert.equal(await readFile(join(d, 'public.txt'), 'utf8'), 'original');
    } finally {
      await fx.close();
    }
  }),
);
test('a real no-op has no changed files or implicit commit', opts, () =>
  temporary('no-edit', async (d) => {
    await cp('fixtures/site', join(d, 'fixtures/site'), { recursive: true });
    const orig = await readFile(join(d, 'fixtures/site/index.html'));
    const api = await fixtureRun({}, 'Already correct; nothing to change');
    try {
      const r = await openCode.run({
        ...base,
        upstream: api.url,
        workspace: d,
        signal: new AbortController().signal,
        task: {
          verb: 'fix',
          text: 'Nothing to change.',
          context: {},
          instructions: '',
          developer: '',
        },
      });
      assert.deepEqual(await readFile(join(d, 'fixtures/site/index.html')), orig);
      assert.ok(r.summary.includes('No source changes'));
    } finally {
      await api.close();
    }
  }),
);
