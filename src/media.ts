import { mkdir, readFile, writeFile, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Config } from './policy.ts';
import { apply } from './files.ts';
import { run, minimalEnv } from './process.ts';
import { obj, str, safePath, baseURL, protectedPath } from './policy.ts';
export function sniffImage(b: Buffer) {
  const valid = (w: number, h: number) => w > 0 && h > 0 && w * h <= 16000000;
  if (
    b.length >= 45 &&
    b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
    b.readUInt32BE(8) === 13 &&
    b.toString('ascii', 12, 16) === 'IHDR' &&
    b.toString('ascii', b.length - 8, b.length - 4) === 'IEND'
  )
    return valid(b.readUInt32BE(16), b.readUInt32BE(20)) ? 'png' : null;
  if (b.length > 15 && b[0] === 255 && b[1] === 216 && b.at(-2) === 255 && b.at(-1) === 217) {
    let i = 2;
    while (i + 4 < b.length && b[i] === 255) {
      while (b[i] === 255) i++;
      const m = b[i++];
      if (m === 218 || m === 217) break;
      if (i + 2 > b.length) return null;
      const sz = b.readUInt16BE(i);
      if (sz < 2 || i + sz > b.length) return null;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(m))
        return sz >= 8 && valid(b.readUInt16BE(i + 5), b.readUInt16BE(i + 3)) ? 'jpg' : null;
      i += sz;
    }
  }
  if (
    b.length >= 30 &&
    b.toString('ascii', 0, 4) === 'RIFF' &&
    b.readUInt32LE(4) === b.length - 8 &&
    b.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const k = b.toString('ascii', 12, 16);
    if (b.readUInt32LE(16) > b.length - 20) return null;
    if (k === 'VP8X')
      return valid(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1) ? 'webp' : null;
    if (k === 'VP8L' && b[20] === 47) {
      const n = b.readUInt32LE(21);
      return valid((n & 16383) + 1, ((n >>> 14) & 16383) + 1) ? 'webp' : null;
    }
    if (k === 'VP8 ' && b[23] === 157 && b[24] === 1 && b[25] === 42)
      return valid(b.readUInt16LE(26) & 16383, b.readUInt16LE(28) & 16383) ? 'webp' : null;
  }
  return null;
}
export function attachURL(s: string, redirect = false) {
  let u;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.port || u.username || u.password || u.hash) return false;
  if (!redirect)
    return (
      u.hostname === 'github.com' &&
      /^\/user-attachments\/assets\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(
        u.pathname,
      ) &&
      !u.search
    );
  return [
    'user-attachments.githubusercontent.com',
    'private-user-images.githubusercontent.com',
    'github-production-user-asset-6210df.s3.amazonaws.com',
    'github.com',
  ].includes(u.hostname);
}
export async function attachments(urls: string[], dir: string, signal: AbortSignal) {
  const files: string[] = [];
  await mkdir(dir, { recursive: true });
  for (let i = 0; i < Math.min(3, urls.length); i++) {
    let url = urls[i];
    if (!attachURL(url)) continue;
    let r: Response | null = null;
    for (let j = 0; j < 4; j++) {
      r = await fetch(url, {
        headers: { accept: 'image/png,image/jpeg,image/webp' },
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      if ([301, 302, 303, 307, 308].includes(r.status)) {
        url = new URL(r.headers.get('location') ?? '/', url).href;
        await r.body?.cancel();
        if (!attachURL(url, true)) {
          r = null;
          break;
        }
        continue;
      }
      break;
    }
    if (!r?.ok || !r.body) continue;
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const part of r.body) {
      n += part.length;
      if (n > 768 * 1024) break;
      chunks.push(Buffer.from(part));
    }
    if (n > 768 * 1024) continue;
    const data = Buffer.concat(chunks),
      ext = sniffImage(data);
    if (ext) {
      const f = 'attachment-' + (i + 1) + '.' + ext;
      await writeFile(join(dir, f), data, { mode: 0o600 });
      files.push(f);
    }
  }
  return files;
}
// Only explicit standalone directives in the authenticated command may map raw media bytes.
export function copyRequests(text: string) {
  const out: { index: number; path: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('asset:')) continue;
    const m = /^asset: ([1-3]) -> ([^\s]+)$/.exec(line);
    if (!m || out.length >= 3 || out.some((x) => x.path === m[2]))
      throw Error('Expected asset: 1 -> public/logo.png (max three unique targets)');
    out.push({ index: Number(m[1]), path: m[2] });
  }
  return out;
}
export async function applyAttachmentCopies(
  copies: ReturnType<typeof copyRequests>,
  files: string[],
  dir: string,
  workspace: string,
  cfg: Config,
) {
  for (const x of copies) {
    const file = files.find((v) => v.startsWith('attachment-' + x.index + '.'));
    if (!file || !/^attachment-[1-3]\.(png|jpg|webp)$/.test(file))
      throw Error('Requested attachment unavailable');
    if (protectedPath(x.path, cfg)) throw Error('Attachment destination protected');
    const bytes = await readFile(join(dir, file)),
      actual = sniffImage(bytes),
      ext = x.path
        .split('.')
        .at(-1)
        ?.toLowerCase()
        .replace(/^jpeg$/, 'jpg');
    if (!actual || actual !== ext) throw Error('Attachment type does not match destination');
    await apply(workspace, [
      { path: x.path, mode: '100644', old: null, content: bytes.toString('base64') },
    ]);
  }
}
export type Store = {
  endpoint?: string;
  bucket: string;
  region: string;
  prefix: string;
  presign: number;
};
export function storeConfig(input: unknown): Store | undefined {
  if (!input) return;
  const x = obj(input);
  for (const k of Object.keys(x))
    if (!['bucket', 'region', 'endpoint', 'prefix', 'presign_seconds'].includes(k))
      throw Error('Unknown S3 storage field');
  const bucket = str(x.bucket, 63),
    region = str(x.region ?? 'us-east-1', 35),
    prefix = str(x.prefix ?? 'pr-worker', 100),
    presign = x.presign_seconds ?? 0;
  if (
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
    !/^[-a-z0-9]+$/.test(region) ||
    !safePath(prefix) ||
    !/^[a-zA-Z0-9/_-]+$/.test(prefix) ||
    typeof presign !== 'number' ||
    presign < 0 ||
    presign > 3600 ||
    !Number.isInteger(presign)
  )
    throw Error('Invalid S3 policy');
  return {
    bucket,
    region,
    prefix,
    presign,
    endpoint: x.endpoint ? baseURL(str(x.endpoint)) : undefined,
  };
}
export type MediaFile = { path: string; sha: string; bytes: number };
async function list(dir: string) {
  const out: MediaFile[] = [];
  let total = 0;
  async function walk(rel: string) {
    for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
      const p = rel ? rel + '/' + e.name : e.name;
      const st = await lstat(join(dir, p));
      if (!safePath(p) || st.isSymbolicLink()) throw Error('Unexpected artifact path');
      if (st.isDirectory()) {
        if (rel || !['before', 'after'].includes(e.name)) throw Error('Unexpected media directory');
        await walk(p);
        continue;
      }
      if (
        !st.isFile() ||
        st.nlink !== 1 ||
        st.size > 20e6 ||
        !/^\b(before|after)\/[\w.-]+\.(?:png|webm|gif|mp4|webp)$/.test(p) ||
        out.length >= 60 ||
        (total += st.size) > 100e6
      )
        throw Error('Unexpected artifact size/type');
      const b = await readFile(join(dir, p));
      const ext = p.split('.').at(-1);
      const good =
        ext === 'png' || ext === 'webp'
          ? sniffImage(b) === ext
          : ext === 'webm'
            ? b.subarray(0, 4).toString('hex') === '1a45dfa3'
            : ext === 'gif'
              ? b.toString('ascii', 0, 3) === 'GIF'
              : b.toString('ascii', 4, 8) === 'ftyp';
      if (!good) throw Error('Unexpected artifact magic');
      out.push({ path: p, bytes: b.length, sha: createHash('sha256').update(b).digest('hex') });
    }
  }
  await walk('');
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
export const manifest = list;
export async function storeMedia(
  dir: string,
  expected: MediaFile[],
  cfg: Store,
  p: { repository: string; run: string; source: string },
  keys: { access: string; secret: string; session?: string },
  signal: AbortSignal,
) {
  if (!keys.access || !keys.secret) throw Error('S3 credentials are not configured');
  const actual = await list(dir);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error('Media manifest mismatch');
  const env = {
    ...minimalEnv(),
    HOME: '/nonexistent',
    AWS_ACCESS_KEY_ID: keys.access,
    AWS_SECRET_ACCESS_KEY: keys.secret,
    AWS_SESSION_TOKEN: keys.session,
    AWS_REGION: cfg.region,
    AWS_DEFAULT_REGION: cfg.region,
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_PAGER: '',
  };
  const out: string[] = [];
  const pre = cfg.endpoint ? ['--endpoint-url', cfg.endpoint] : [];
  for (const f of actual) {
    const key = [cfg.prefix, p.repository, p.run, p.source, f.path].join('/');
    await run(
      'aws',
      [
        ...pre,
        's3api',
        'put-object',
        '--bucket',
        cfg.bucket,
        '--key',
        key,
        '--body',
        join(dir, f.path),
        '--metadata',
        'sha256=' + f.sha,
      ],
      { env, signal, ms: 20000, limit: 5000 },
    );
    if (cfg.presign > 0) {
      const s = (
        await run(
          'aws',
          [
            ...pre,
            's3',
            'presign',
            's3://' + cfg.bucket + '/' + key,
            '--expires-in',
            String(cfg.presign),
          ],
          { env, signal, ms: 7000 },
        )
      ).out
        .toString()
        .trim();
      const u = new URL(s);
      if (u.protocol !== 'https:' || u.username || u.password) throw Error('Unsafe storage URL');
      out.push(s);
    }
  }
  return out;
}
