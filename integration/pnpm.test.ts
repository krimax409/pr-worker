import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { temporary } from '../src/process.ts';
import { verify } from '../src/verify.ts';
import { readConfig } from '../src/policy.ts';

test('private or unknown visibility denies a new lock before any network request', async () =>
  temporary('lock-consent', async (d) => {
    const original = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async () => {
      requests++;
      throw Error('Network disabled by fixture');
    };
    try {
      for (const visibility of ['private', undefined] as const) {
        // Both a missing consent list and a different previously approved lock fail closed.
        for (const locks of [[], ['a'.repeat(64)]]) {
          const cfg = readConfig(
            JSON.stringify({
              checks: { lint: true },
              preview: { enabled: false },
              security: { approved_public_pnpm_locks: locks },
            }),
          );
          const r = await verify(
            cfg,
            [],
            resolve('fixtures/pnpm-site'),
            resolve('fixtures/pnpm-site'),
            join(d, 'out'),
            resolve('assets'),
            false,
            '',
            new AbortController().signal,
            resolve('fixtures/pnpm-site'),
            visibility,
          );
          assert.match(
            r.checks.find((c) => c.status === 'failed')?.detail ?? '',
            /approved.*pnpm lockfile/i,
          );
          assert.equal(requests, 0);
        }
      }
      // A newer approved lock must not implicitly approve the older preview tree.
      const current = resolve('fixtures/pnpm-site'),
        earlier = join(d, 'earlier');
      await cp(current, earlier, { recursive: true });
      const bytes = await readFile(join(current, 'pnpm-lock.yaml'));
      await writeFile(
        join(earlier, 'pnpm-lock.yaml'),
        Buffer.concat([Buffer.from('# earlier revision\n'), bytes]),
      );
      const cfg = readConfig(
        JSON.stringify({
          agent: { profile: 'content' },
          checks: { lint: false, build: false, tests: false, typecheck: false },
          preview: { enabled: true, root: 'out', build: ['pnpm', 'run', 'build'] },
          security: {
            approved_public_pnpm_locks: [createHash('sha256').update(bytes).digest('hex')],
          },
        }),
      );
      const result = await verify(
        cfg,
        [],
        earlier,
        current,
        join(d, 'preview'),
        resolve('assets'),
        true,
        '',
        new AbortController().signal,
        current,
        'private',
      );
      assert.equal(result.preview.status, 'failed');
      assert.match(result.preview.reason ?? '', /approved.*pnpm lockfile/i);
      assert.equal(requests, 0);
    } finally {
      globalThis.fetch = original;
    }
  }));
test(
  'pinned real pnpm workspace: internal links, lint, Next build and isolated before/after Chromium',
  { skip: !process.env.WORKER_RUN_PNPM, timeout: 600000 },
  () =>
    temporary('pnpm-e2e', async (d) => {
      const before = join(d, 'before'),
        after = join(d, 'after'),
        fresh = join(d, 'fresh'),
        out = join(d, 'media');
      await Promise.all(
        [before, after, fresh].map((p) => cp('fixtures/pnpm-site', p, { recursive: true })),
      );
      for (const p of [after, fresh]) {
        const file = join(p, 'pages/index.js');
        await writeFile(
          file,
          (await readFile(file, 'utf8')).replace('Issue notes', 'Reviewed notes'),
        );
      }
      const lock = await readFile(join(before, 'pnpm-lock.yaml'));
      const cfg = readConfig(
        JSON.stringify({
          security: {
            approved_public_pnpm_locks: [createHash('sha256').update(lock).digest('hex')],
          },
          checks: {
            lint: true,
            build: true,
            commands: { full: [['pnpm', 'run', 'check:fixture']] },
          },
          preview: {
            enabled: true,
            root: 'out',
            build: ['pnpm', 'run', 'build'],
            gif: false,
            viewports: { desktop: [720, 480] },
          },
        }),
      );
      const v = await verify(
        cfg,
        [{ path: 'pages/index.js', mode: '100644', old: null, content: null }],
        before,
        after,
        out,
        resolve('assets'),
        true,
        'Fixture',
        AbortSignal.timeout(570000),
        fresh,
        'private',
      );
      assert.ok(
        v.checks.every((c) => c.status === 'passed'),
        JSON.stringify(v.checks),
      );
      assert.ok(v.checks.some((c) => c.name === 'pnpm run check:fixture'));
      assert.ok(v.checks.some((c) => c.name === 'pnpm run lint'));
      assert.ok(v.checks.some((c) => c.name === 'pnpm run build'));
      assert.equal(v.preview.status, 'created', v.preview.reason);
      const first = await readFile(join(out, 'before/desktop.png')),
        last = await readFile(join(out, 'after/desktop.png'));
      assert.notDeepEqual(first, last);
      assert.match(await readFile(join(fresh, 'out/index.html'), 'utf8'), /Reviewed notes/);
      assert.ok(lock.equals(await readFile(join(fresh, 'pnpm-lock.yaml'))));
    }),
);
