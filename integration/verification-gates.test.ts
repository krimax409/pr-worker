import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { temporary } from '../src/process.ts';
import { readConfig } from '../src/policy.ts';
import { verify } from '../src/verify.ts';
test(
  'required npm tests block ordinary Markdown and executable MDX with explicit custom commands; auto content stays light',
  { skip: !process.env.WORKER_RUN_VISUAL },
  () =>
    temporary('checks', async (d) => {
      await writeFile(
        join(d, 'package.json'),
        JSON.stringify({ scripts: { test: 'node -e "process.exit(7)"' } }),
      );
      for (const path of ['README.md', 'post.mdx']) {
        const c = readConfig(
          JSON.stringify({
            checks: {
              tests: true,
              commands: { content: [['node', '-v']], frontend: [['node', '-v']] },
            },
            preview: { enabled: false },
          }),
        );
        const result = await verify(
          c,
          [{ path, old: null, mode: '100644', content: 'QQ==' }],
          d,
          d,
          join(d, 'media'),
          resolve('assets'),
          false,
          'text',
          new AbortController().signal,
        );
        assert.ok(result.checks.some((x) => x.name === 'npm run test' && x.status === 'failed'));
        assert.ok(result.checks.some((x) => x.name === 'node -v' && x.status === 'passed'));
      }
      // Text-only auto profiles must not demand the target project's toolchain.
      await writeFile(join(d, 'package.json'), JSON.stringify({ packageManager: 'pnpm@9.0.0' }));
      const c = readConfig('preview: {enabled: false}');
      const r = await verify(
        c,
        [{ path: 'README.md', old: null, mode: '100644', content: 'QQ==' }],
        d,
        d,
        d,
        resolve('assets'),
        false,
        '',
        new AbortController().signal,
      );
      assert.equal(r.checks.length, 0);
    }),
);
test(
  'missing local JavaScript entry returns failed preview, not successful blank PNG; source-only SPA requests build config',
  { skip: !process.env.WORKER_RUN_VISUAL },
  () =>
    temporary('missing-entry', async (d) => {
      await mkdir(join(d, 'web'));
      await writeFile(
        join(d, 'web/index.html'),
        '<html><body><main></main><script type="module" src="/missing.js"></script></body></html>',
      );
      const c = readConfig(
        'preview: {root: web, before_after: false, viewports: {desktop: [400, 240]}}',
      );
      const check = () =>
        verify(
          c,
          [],
          d,
          d,
          join(d, 'media'),
          resolve('assets'),
          true,
          '',
          new AbortController().signal,
        );
      const r = await check();
      assert.equal(r.preview.status, 'failed');
      assert.deepEqual(r.preview.files, []);
      c.preview.root = '.';
      await writeFile(join(d, 'package.json'), '{"devDependencies":{"vite":"1"}}');
      assert.match((await check()).preview.reason ?? '', /SPA/);
    }),
);
