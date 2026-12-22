import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, unlink, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { run } from './process.ts';
export function cacheRoot() {
  return process.env.RUNNER_TEMP && process.env.HOME
    ? join(process.env.HOME, '.cache/pr-worker-preview')
    : join(process.env.WORKER_TEST_CACHE ?? tmpdir(), 'pr-worker-preview-cache');
}
export async function acquire(
  url: string,
  name: string,
  algorithm: 'sha512' | 'sha256',
  expected: string,
  limit: number,
  signal: AbortSignal,
) {
  const dir = cacheRoot();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dest = join(dir, name);
  const sum = async (p: string) => {
    const st = await lstat(p);
    if (!st.isFile() || st.size > limit) throw Error('Invalid cached file');
    const h = createHash(algorithm);
    for await (const s of createReadStream(p)) h.update(s);
    return h.digest(algorithm === 'sha512' ? 'base64' : 'hex');
  };
  try {
    if ((await sum(dest)) === expected) return dest;
  } catch {}
  const download = dest + '.' + randomUUID() + '.tmp';
  try {
    const r = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]) });
    if (!r.ok || !r.body || Number(r.headers.get('content-length')) > limit)
      throw Error('Verified tool archive is unavailable');
    let n = 0;
    const limiter = new Transform({
      transform(chunk, _, cb) {
        n += chunk.length;
        if (n > limit) cb(Error('Tool archive exceeds allowed size'));
        else cb(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(r.body as never),
      limiter,
      createWriteStream(download, { flags: 'wx', mode: 0o600 }),
    );
    if ((await sum(download)) !== expected) throw Error('Tool archive checksum mismatch');
    await rename(download, dest);
    return dest;
  } finally {
    await unlink(download).catch(() => {});
  }
}
const arch: Record<string, [string, string]> = {
  x64: ['linux64', '277bb718f3ce204f97609c134aa19b67a1f281459f51c2ccdfb79bb82c6e24a8'],
  arm64: ['linuxarm64', 'f668b19627d88dbbbeacb72017077a270eb3b3221c5d72e6194d072f4347921d'],
};
export async function encoderArchive(signal: AbortSignal) {
  const a = arch[process.arch];
  if (!a) throw Error('Unsupported encoder architecture');
  const file = 'ffmpeg-n9.1-55-g7b14643730-' + a[0] + '-gpl-9.1',
    name = file + '.tar.xz';
  const pkg = await acquire(
    'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-22-12-44/' +
      name,
    name,
    'sha256',
    a[1],
    70e6,
    signal,
  );
  return { pkg, file };
}
export async function encoder(d: string, signal: AbortSignal) {
  const { pkg, file } = await encoderArchive(signal);
  await run(
    'tar',
    [
      '-xJf',
      pkg,
      '--strip-components=2',
      '--no-same-owner',
      '--no-same-permissions',
      '-C',
      d,
      file + '/bin/ffmpeg',
    ],
    { signal, ms: 60000 },
  );
  return join(d, 'ffmpeg');
}
