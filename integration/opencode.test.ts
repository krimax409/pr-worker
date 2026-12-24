import { diagnosticEvents } from '../src/diagnostics.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary } from '../src/process.ts';
import { readConfig, selectModel } from '../src/policy.ts';
import { openCode } from '../src/engine.ts';
import { mockProvider } from './mock-provider.ts';
for (const protocol of ['openai-compatible', 'responses', 'anthropic'])
  test(
    'real pinned OpenCode and ' + protocol + ' SSE via isolated socket',
    { skip: !process.env.WORKER_RUN_ENGINE, timeout: 180000 },
    async () =>
      temporary('test', async (ws) => {
        await cp('fixtures/site', ws, { recursive: true });
        const write = true,
          trace = diagnosticEvents(),
          effort = protocol === 'openai-compatible' ? 'max' : 'high';
        const api = await mockProvider((body, n) => {
          if (protocol === 'openai-compatible') {
            assert.equal(body.reasoning_effort, 'max');
            assert.deepEqual(body.thinking, { type: 'enabled' });
          }
          if (write && n === 1)
            return { tool: { name: 'read', args: { path: '/work/index.html' } } };
          if (write && n === 2)
            return {
              tool: {
                name: 'edit',
                args: {
                  path: '/work/index.html',
                  oldString: 'Studio North · 2025',
                  newString: 'Studio North · 2026',
                },
              },
            };
          return { message: 'Verified fixture reply.' };
        });
        try {
          const variant =
            protocol === 'responses'
              ? { reasoning: { effort: 'high' } }
              : protocol === 'anthropic'
                ? { output_config: { effort: 'high' } }
                : { reasoning_effort: 'max', thinking: { type: 'enabled' } };
          const cfg = readConfig(
            JSON.stringify({
              provider: { protocol },
              models: {
                coder: { id: 'demo-fixture', efforts: [effort], variants: { [effort]: variant } },
              },
              agent: { effort },
            }),
          );
          const res = await openCode.run({
            cfg,
            model: selectModel(cfg),
            task: {
              verb: write ? 'fix' : 'ask',
              context: {},
              text: 'Update Studio North to 2026',
              developer: '',
              instructions: '',
            },
            workspace: ws,
            key: 'fixture-key',
            cache:
              process.env.WORKER_TEST_CACHE ??
              join(process.env.HOME ?? ws, '.cache/pr-worker-engine'),
            signal: new AbortController().signal,
            upstream: api.url,
            observe: trace.observe,
          });
          assert.equal(res.summary, 'Verified fixture reply.');
          const metrics = trace.finish('completed');
          assert.equal(metrics.tools.read, 1);
          assert.equal(metrics.tools.edit, 1);
          assert.ok(metrics.completedSteps >= 1);
          assert.equal(res.usage.requests, write ? 3 : 1);
          assert.equal(res.usage.usageCoverage, 'complete');
          assert.ok((res.usage.input ?? 0) > 0 && (res.usage.output ?? 0) > 0);
          assert.notEqual(
            res.usage.costKind,
            'reported',
            'Fixture does not report a real positive cost.',
          );
          assert.ok(
            api.seen.every((a) => a.key && a.effort === effort && a.model === 'demo-fixture'),
            JSON.stringify(api.seen),
          );
          if (write)
            assert.match(await readFile(join(ws, 'index.html'), 'utf8'), /Studio North · 2026/);
        } finally {
          await api.close();
        }
      }),
  );
