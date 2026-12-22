import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile, mkdir, lstat, unlink, chmod } from 'node:fs/promises';
import { join, matchesGlob } from 'node:path';
import { run, temporary } from './process.ts';
import { protectedPath, riskSecret, obj, str } from './policy.ts';
import type { Config } from './policy.ts';
export const digest = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
export const gitBlob = (b: Buffer) =>
  createHash('sha1')
    .update('blob ' + b.length + '\0')
    .update(b)
    .digest('hex');
export const isSha = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s);
export const MAXFILE = 1024 * 1024,
  MAXWORK = 64 * 1024 * 1024,
  MAXPATCH = 4 * 1024 * 1024;
type Entry = { sha: string; mode: '100755' | '100644'; bytes: Buffer };
export type Inventory = Map<string, Entry>;
export type Change = {
  path: string;
  mode: '100644' | '100755';
  old: string | null;
  content: string | null;
};
export type Proposal = {
  version: 1;
  repository: string;
  source: string;
  run: string;
  attempt: string;
  event: number;
  changes: Change[];
};
export function candidate(path: string, cfg: Config) {
  return (
    !protectedPath(path, cfg) &&
    !/(^|\/)(?:vendor|coverage|dist|\.next|build|target|\.cache|\.venv|\.pnpm-store)(?:\/|$)/.test(
      path,
    )
  );
}
export function dependencyPath(p: string) {
  return /(^|\/)(?:package(?:-lock)?\.json|pnpm-(?:lock|workspace)\.yaml|yarn\.lock|bun\.lockb?|Cargo(?:\.toml|\.lock)|go\.(?:mod|sum)|pyproject\.toml|requirements[^/]*\.txt|uv\.lock|Gemfile(?:\.lock)?)$/.test(
    p,
  );
}
const binaryOK = (p: string) => /\.(?:png|jpe?g|gif|webp|avif|ico)$/i.test(p);
function safeData(p: string, b: Buffer) {
  return (
    b.length <= MAXFILE &&
    !riskSecret(b.toString('utf8')) &&
    (binaryOK(p) || (!b.includes(0) && Buffer.from(b.toString('utf8')).equals(b)))
  );
}
async function parents(dir: string, p: string) {
  let cur = dir;
  for (const s of p.split('/').slice(0, -1)) {
    cur = join(cur, s);
    const st = await lstat(cur).catch(() => undefined);
    if (st && (!st.isDirectory() || st.isSymbolicLink())) throw Error('Unsafe path parent');
    if (!st) await mkdir(cur, { mode: 0o700 });
  }
}
export async function snapshot(
  checkout: string,
  sha: string,
  cfg: Config,
  dest: string,
  purpose: 'agent' | 'verify' = 'agent',
): Promise<Inventory> {
  if (!isSha(sha)) throw Error('Invalid source SHA');
  const head = (await run('git', ['-C', checkout, 'rev-parse', 'HEAD'])).out.toString().trim();
  if (head !== sha) throw Error('Checkout is not the authorized SHA');
  const r = await run('git', ['-C', checkout, 'ls-tree', '-rlz', '--full-tree', sha], {
    limit: 20e6,
  });
  const eligible = purpose === 'verify' ? { ...cfg, protected: [] } : cfg;
  // Verification may read ordinary protected application modules, never filtered secret
  // material, and never executes in the authoring or write-token job.
  const entries: { path: string; mode: Entry['mode']; oid: string; size: number }[] = [];
  let total = 0;
  for (const line of r.out.toString().split('\0')) {
    const m = /^(100644|100755) blob ([a-f0-9]{40}) +(\d+)\t([\s\S]+)$/.exec(line);
    if (!m || !candidate(m[4], eligible) || Number(m[3]) > MAXFILE) continue;
    if (
      purpose === 'verify' &&
      protectedPath(m[4], cfg) &&
      !cfg.verificationSafe.some((glob) => matchesGlob(m[4], glob))
    )
      continue;
    total += Number(m[3]);
    if (total > MAXWORK || entries.length >= 10000) throw Error('Safe snapshot limit exceeded');
    entries.push({ path: m[4], mode: m[1] as Entry['mode'], oid: m[2], size: Number(m[3]) });
  }
  const inv: Inventory = new Map();
  if (!entries.length) return inv;
  const raw = (
    await run('git', ['-C', checkout, 'cat-file', '--batch'], {
      input: entries.map((x) => x.oid).join('\n') + '\n',
      limit: MAXWORK + 2e6,
    })
  ).out;
  let at = 0;
  for (const e of entries) {
    const lf = raw.indexOf(10, at);
    if (lf < at || raw.toString('ascii', at, lf) !== e.oid + ' blob ' + e.size)
      throw Error('Invalid canonical blob header');
    const b = raw.subarray(lf + 1, lf + 1 + e.size);
    at = lf + 1 + e.size;
    if (raw[at++] !== 10 || gitBlob(b) !== e.oid) throw Error('Canonical blob integrity failure');
    const signature = b.subarray(0, 4).toString('hex');
    const font =
      purpose === 'verify' &&
      (
        [
          ['woff2', '774f4632'],
          ['woff', '774f4646'],
          ['ttf', '00010000'],
          ['otf', '4f54544f'],
        ] as const
      ).some(([ext, magic]) => e.path.endsWith('.' + ext) && signature === magic) &&
      !riskSecret(b.toString('utf8'));
    if (!safeData(e.path, b) && !font) continue;
    await parents(dest, e.path);
    await writeFile(join(dest, e.path), b, { mode: e.mode === '100755' ? 0o700 : 0o600 });
    inv.set(e.path, { sha: e.oid, bytes: b, mode: e.mode });
  }
  if (at !== raw.length) throw Error('Unexpected canonical blob output');
  return inv;
}
export async function changes(dir: string, inv: Inventory, cfg: Config): Promise<Change[]> {
  const result: Change[] = [],
    seen = new Set<string>();
  let count = 0,
    total = 0;
  async function walk(rel: string) {
    for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
      const p = rel ? rel + '/' + e.name : e.name;
      if (!candidate(p, cfg) || e.isSymbolicLink() || (!e.isDirectory() && !e.isFile()))
        throw Error('Unpublishable path or mode: ' + p);
      if (e.isDirectory()) {
        await walk(p);
        continue;
      }
      if (++count > 10040) throw Error('Too many files');
      const st = await lstat(join(dir, p));
      if (!st.isFile() || st.nlink !== 1 || st.size > MAXFILE)
        throw Error('Unpublishable file: ' + p);
      total += st.size;
      if (total > MAXWORK + MAXPATCH) throw Error('Workspace size limit');
      const b = await readFile(join(dir, p));
      const old = inv.get(p);
      seen.add(p);
      const mode = st.mode & 0o100 ? '100755' : '100644';
      if (!old || gitBlob(b) !== old.sha || old.mode !== mode) {
        if (!safeData(p, b) || (!old && mode === '100755') || (old && old.mode !== mode))
          throw Error('Unsafe content or executable mode change: ' + p);
        result.push({ path: p, old: old?.sha ?? null, mode, content: b.toString('base64') });
      }
    }
  }
  await walk('');
  for (const [p, o] of inv)
    if (!seen.has(p)) result.push({ path: p, old: o.sha, mode: o.mode, content: null });
  return result.sort((a, b) => a.path.localeCompare(b.path));
}
export type BaseFile = { mode: string; bytes: Buffer };
export type GetFile = (p: string) => Promise<BaseFile | null>;
export async function validate(
  input: unknown,
  cfg: Config,
  expected: Omit<Proposal, 'changes' | 'version'>,
  get: GetFile,
): Promise<Change[]> {
  const v = obj(input);
  for (const [k, s] of Object.entries({ ...expected, version: 1 }))
    if (v[k] !== s) throw Error('Artifact provenance mismatch: ' + k);
  if (!Array.isArray(v.changes) || v.changes.length > cfg.limits.files)
    throw Error('Changed-file limit');
  const result: Change[] = [],
    seen = new Set<string>();
  let total = 0,
    lines = 0;
  for (const x of v.changes) {
    const c = obj(x),
      p = str(c.path, 512);
    if (
      !candidate(p, cfg) ||
      (cfg.editable.length && !cfg.editable.some((glob) => matchesGlob(p, glob))) ||
      (!cfg.dependencyChanges && dependencyPath(p)) ||
      seen.has(p)
    )
      throw Error('Protected or duplicate path: ' + p);
    seen.add(p);
    if (
      ![null, 'string'].includes(c.content === null ? null : typeof c.content) ||
      ![null, 'string'].includes(c.old === null ? null : typeof c.old) ||
      !['100644', '100755'].includes(String(c.mode))
    )
      throw Error('Malformed change');
    const old = await get(p);
    if (
      (old ? gitBlob(old.bytes) : null) !== c.old ||
      (old && old.mode !== c.mode) ||
      (!old && c.mode !== '100644') ||
      (!old && c.content === null)
    )
      throw Error('Source conflict or invalid mode: ' + p);
    const b = c.content === null ? null : Buffer.from(strAllowEmpty(c.content), 'base64');
    if (b && (b.length > MAXFILE || b.toString('base64') !== c.content || !safeData(p, b)))
      throw Error('Unsafe patch content: ' + p);
    if (b && old && b.equals(old.bytes)) throw Error('No-op change');
    total += (b?.length ?? 0) + (old?.bytes.length ?? 0);
    if (total > MAXPATCH * 2) throw Error('Patch byte limit');
    if (!binaryOK(p)) {
      lines += await changedLines(old?.bytes ?? Buffer.alloc(0), b ?? Buffer.alloc(0));
      if (lines > cfg.limits.lines) throw Error('Changed-line limit');
    }
    result.push({
      path: p,
      mode: c.mode as Change['mode'],
      old: c.old as string | null,
      content: c.content as string | null,
    });
  }
  return result;
}
function strAllowEmpty(v: unknown) {
  if (typeof v !== 'string' || v.length > 2 * MAXFILE) throw Error('Invalid patch encoding');
  return v;
}
async function changedLines(a: Buffer, b: Buffer) {
  return temporary('lines', async (d) => {
    await Promise.all([writeFile(join(d, 'a'), a), writeFile(join(d, 'b'), b)]);
    const r = await run(
      'git',
      ['-C', d, 'diff', '--no-index', '--no-ext-diff', '--numstat', '--', 'a', 'b'],
      { ok: [0, 1] },
    );
    const [x, y] = r.out.toString().split('\t').map(Number);
    if (!Number.isFinite(x + y)) throw Error('Unsupported file diff');
    return x + y;
  });
}
export async function apply(dir: string, items: Change[]) {
  for (const c of items) {
    await parents(dir, c.path);
    const target = join(dir, c.path),
      st = await lstat(target).catch(() => undefined);
    if (st && (!st.isFile() || st.nlink !== 1)) throw Error('Unsafe target');
    if (c.content === null) await unlink(target);
    else {
      await writeFile(target, Buffer.from(c.content, 'base64'));
      await chmod(target, c.mode === '100755' ? 0o700 : 0o600);
    }
  }
}
