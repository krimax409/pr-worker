import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary } from '../src/process.ts';
import { readConfig } from '../src/policy.ts';
import { applyAttachmentCopies, copyRequests } from '../src/media.ts';
test('explicit binary copy preserves supplied PNG, protects paths and refuses unavailable inputs', () =>
  temporary('image-test', async (d) => {
    const src = join(d, 'assets'),
      work = join(d, 'work');
    await Promise.all([src, work].map((x) => mkdir(x)));
    const file = 'attachment-1.png',
      bytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHioAAAAASUVORK5CYII=',
        'base64',
      );
    await writeFile(join(src, file), bytes);
    const c = readConfig('');
    const fix = async (t: string) => applyAttachmentCopies(copyRequests(t), [file], src, work, c);
    await fix('Replace asset\nasset: 1 -> public/logo.png');
    assert.deepEqual(await readFile(join(work, 'public/logo.png')), bytes);
    await assert.rejects(fix('asset: 1 -> .github/new.png'));
    await assert.rejects(fix('asset: 1 -> public/logo.jpg'));
    await assert.rejects(fix('asset: 2 -> public/new.png'));
    await symlink(d, join(work, 'x'));
    await assert.rejects(fix('asset: 1 -> x/x.png'));
  }));
