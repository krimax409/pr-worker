import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readConfig, selectModel } from '../src/policy.ts';
import { temporary } from '../src/process.ts';
import { mockProvider } from './mock-provider.ts';
import { openCode } from '../src/engine.ts';
test(
  'real CLI retries a single ordinary 429, and sends an explicitly approved local fixture image to the model',
  { skip: !process.env.WORKER_RUN_ENGINE, timeout: 140000 },
  () =>
    temporary('image-wire', async (d) => {
      const url = 'https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000001';
      const orig = globalThis.fetch;
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGMIbfiPFTEMLQkAjOt1AWDFhKIAAAAASUVORK5CYII=',
        'base64',
      );
      globalThis.fetch = async (input, opts) =>
        String(input) === url
          ? new Response(png, { headers: { 'content-type': 'image/png' } })
          : orig(input, opts);
      const fx = await mockProvider((_b, n) =>
        n === 1 ? { status: 429 } : { message: 'Image accepted.' },
      );
      try {
        const cfg = readConfig(
          'agent: {image_attachments: true}\nmodels: {coder: {id: demo-fixture, images: true}}\nlimits: {max_attempts: 3}',
        );
        const res = await openCode.run({
          cfg,
          model: selectModel(cfg),
          workspace: d,
          key: 'fixture-key',
          cache:
            process.env.WORKER_TEST_CACHE ?? join(process.env.HOME ?? d, '.cache/pr-worker-engine'),
          signal: new AbortController().signal,
          upstream: fx.url,
          attachmentURLs: [url],
          task: {
            verb: 'ask',
            text: 'Describe the attached synthetic sample',
            developer: '',
            instructions: '',
            context: {},
          },
        });
        assert.equal(res.summary, 'Image accepted.');
        assert.equal(fx.seen.length, 2);
        assert.ok(fx.seen.every((x) => x.images));
      } catch (e) {
        throw Error(
          'Local wire calls=' + fx.seen.length + ' observed image=' + String(fx.seen[0]?.images),
          { cause: e },
        );
      } finally {
        globalThis.fetch = orig;
        await fx.close();
      }
    }),
);
