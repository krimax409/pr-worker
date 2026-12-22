import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { temporary } from '../src/process.ts';
import { preview } from '../src/verify.ts';
import { readConfig } from '../src/policy.ts';
test(
  'real browser: two isolated revisions, two sizes and an actual animation',
  { skip: !process.env.WORKER_RUN_VISUAL, timeout: 240000 },
  async () =>
    temporary('pvtest', async (dir) => {
      const before = join(dir, 'before'),
        after = join(dir, 'after'),
        out = join(dir, 'out');
      await Promise.all([before, after].map((d) => cp('fixtures/site', d, { recursive: true })));
      await writeFile(
        join(after, 'index.html'),
        (await readFile(join(after, 'index.html'), 'utf8')).replace(
          'Studio North · 2025',
          'Field Notes Studio · 2026',
        ),
      );
      await writeFile(
        join(after, 'style.css'),
        (await readFile(join(after, 'style.css'), 'utf8')).replace(
          '350ms,transform 350ms',
          '160ms,transform 160ms',
        ),
      );
      const cfg = readConfig(
        'preview:\n  gif: true\n  video: true\n  webp: true\n  scenario:\n    - {op: click, selector: "header button"}',
      );
      const files = await preview(
        cfg,
        before,
        after,
        out,
        resolve('assets'),
        true,
        new AbortController().signal,
      );
      assert.equal(files.length, 12);
      for (const n of [
        'desktop.png',
        'mobile.png',
        'interaction.gif',
        'interaction.mp4',
        'interaction.webp',
      ])
        assert.ok((await readFile(join(out, 'after', n))).length > 500);
      assert.notDeepEqual(
        await readFile(join(out, 'before', 'desktop.png')),
        await readFile(join(out, 'after', 'desktop.png')),
      );
      if (process.env.WORKER_DEMO_OUT)
        await cp(out, process.env.WORKER_DEMO_OUT, { recursive: true });
    }),
);
