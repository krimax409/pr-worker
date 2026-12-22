import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../src/policy.ts';
import { storeConfig, manifest, storeMedia } from '../src/media.ts';
import { temporary } from '../src/process.ts';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
test('verification toolchains must be immutable and review prices validated', () => {
  assert.throws(() => readConfig('checks: {image: "example:latest"}'));
  const sha = 'a'.repeat(64);
  const c = readConfig(
    'checks: {image: "repo/ci@sha256:' +
      sha +
      '"}\nreview: {input_price: 1.25, output_price: 2.50}',
  );
  assert.ok(c.checkImage?.includes(sha));
  assert.equal(c.review.outputPrice, 2.5);
});
test('private storage validates exact media and never adds a public ACL; URLs require explicit opt-in', () =>
  temporary('s3-unit', async (d) => {
    const a = join(d, 'assets'),
      f = join(a, 'after', 'desktop.png'),
      b = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHioAAAAASUVORK5CYII=',
        'base64',
      );
    await mkdir(join(a, 'after'), { recursive: true });
    await writeFile(f, b);
    const expected = await manifest(a),
      s = storeConfig({ bucket: 'private-demo-bucket' })!;
    assert.equal(s.presign, 0);
    await writeFile(join(d, 'package.json'), JSON.stringify({ type: 'commonjs' }));
    const bin = join(d, 'aws');
    const log = join(d, 'argv');
    await writeFile(
      bin,
      '#!/usr/bin/env node\nrequire("node:fs").appendFileSync(' +
        JSON.stringify(log) +
        ',JSON.stringify(process.argv.slice(2))+"\\n");',
    );
    await chmod(bin, 0o700);
    const path = process.env.PATH;
    process.env.PATH = d + ':' + path;
    try {
      const op = () =>
        storeMedia(
          a,
          expected,
          s,
          { repository: 'test/site', run: '123', source: '1'.repeat(40) },
          { access: 'dummy', secret: 'dummy' },
          new AbortController().signal,
        );
      assert.deepEqual(await op(), []);
      const out = await readFile(log, 'utf8');
      assert.ok(
        out.includes('put-object') &&
          !out.includes('--acl') &&
          !out.includes('presign') &&
          !out.includes('dummy'),
      );
      b[31] = 1;
      await writeFile(f, b);
      await assert.rejects(op(), /manifest/);
    } finally {
      process.env.PATH = path;
    }
  }));
