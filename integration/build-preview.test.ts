import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { temporary } from '../src/process.ts';
import { readConfig } from '../src/policy.ts';
import { verify } from '../src/verify.ts';
test(
  'each preview revision builds its own missing static output; tests cannot replace the after snapshot',
  { skip: !process.env.WORKER_RUN_VISUAL, timeout: 120000 },
  () =>
    temporary('isolate-preview', async (d) => {
      const before = join(d, 'before'),
        after = join(d, 'after'),
        checking = join(d, 'checking');
      await mkdir(before);
      await writeFile(join(before, 'page.txt'), 'BEFORE');
      await writeFile(
        join(before, 'build.cjs'),
        "const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.html','<h1>'+fs.readFileSync('page.txt','utf8')+'</h1>');",
      );
      await writeFile(
        join(before, 'package.json'),
        JSON.stringify({ name: 'sample', scripts: { build: 'node build.cjs' } }),
      );
      await cp(before, after, { recursive: true });
      await writeFile(join(after, 'page.txt'), 'AFTER');
      await cp(after, checking, { recursive: true });
      const cfg = readConfig(
        JSON.stringify({
          agent: { profile: 'full' },
          checks: {
            commands: {
              full: [
                [
                  'node',
                  '-e',
                  "require('node:fs').writeFileSync('page.txt','UNRELATED CHECK OUTPUT')",
                ],
              ],
            },
          },
          preview: { root: 'dist', gif: false, viewports: { desktop: [400, 240] } },
        }),
      );
      const r = await verify(
        cfg,
        [
          {
            path: 'page.txt',
            old: null,
            content: Buffer.from('AFTER').toString('base64'),
            mode: '100644',
          },
        ],
        before,
        checking,
        join(d, 'media'),
        resolve('assets'),
        true,
        'Build preview',
        new AbortController().signal,
        after,
      );
      assert.equal(r.preview.status, 'created', r.preview.reason);
      assert.equal(await readFile(join(before, 'dist/index.html'), 'utf8'), '<h1>BEFORE</h1>');
      assert.equal(await readFile(join(after, 'dist/index.html'), 'utf8'), '<h1>AFTER</h1>');
      assert.equal(await readFile(join(checking, 'page.txt'), 'utf8'), 'UNRELATED CHECK OUTPUT');
      assert.notDeepEqual(
        await readFile(join(d, 'media/before/desktop.png')),
        await readFile(join(d, 'media/after/desktop.png')),
      );
    }),
);
