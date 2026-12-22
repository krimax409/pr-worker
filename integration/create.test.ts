import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { temporary } from '../src/process.ts';
import { readConfig, selectModel } from '../src/policy.ts';
import { mockProvider } from './mock-provider.ts';
import { openCode } from '../src/engine.ts';
test(
  'real OpenCode can create a regular project file through its write tool without shell',
  { skip: !process.env.WORKER_RUN_ENGINE, timeout: 90000 },
  () =>
    temporary('new-file', async (d) => {
      const fx = await mockProvider((_, n) =>
        n === 1
          ? {
              tool: {
                name: 'write',
                args: { path: '/work/new.md', content: 'Notes for maintainers.\n' },
              },
            }
          : { message: 'Created new.md.' },
      );
      const cfg = readConfig('models: {coder: {id: fixture, efforts: [none]}}');
      try {
        await openCode.run({
          cfg,
          model: selectModel(cfg),
          workspace: d,
          key: 'fixture-key',
          cache: process.env.WORKER_TEST_CACHE ?? '/tmp/pr-worker-fixture-cache',
          upstream: fx.url,
          task: {
            verb: 'fix',
            text: 'Write the approved notes in new.md.',
            instructions: '',
            developer: '',
            context: {},
          },
          signal: new AbortController().signal,
        });
        assert.equal(await readFile(join(d, 'new.md'), 'utf8'), 'Notes for maintainers.\n');
      } finally {
        await fx.close();
      }
    }),
);
