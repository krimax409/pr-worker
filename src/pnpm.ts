import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  lstat,
  mkdir,
  readFile,
  writeFile,
  rename,
  unlink,
  symlink,
  readdir,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, posix, matchesGlob } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseDocument, stringify } from 'yaml';
import { acquire } from './acquire.ts';
import { container, NODE_IMAGE, run } from './process.ts';

export const PNPM = '10.28.1';
const INTEGRITY =
  'fX27yp6ZRHt8O/enMoavqva+mSUeuUmLrvp9QGiS9nuHmts6HX5of8TMwaOIxxdfuq5WeiarRNEGe1T8sNajFg==';
const REGISTRY = 'https://registry.npmjs.org';
const pkgName = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
const ver = '[0-9]+\\.[0-9]+\\.[0-9]+(?:-[a-zA-Z0-9.-]+)?(?:\\+[a-zA-Z0-9.-]+)?';
const pkgID = new RegExp('^(.+)@(' + ver + ')$');
const workGlob =
  /^(?:[a-zA-Z0-9@_*~-][a-zA-Z0-9@._*~-]*)(?:\/[a-zA-Z0-9@_*~-][a-zA-Z0-9@._*~-]*)*$/;
const fieldGroups = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;
type Dict = Record<string, any>;
function record(x: unknown): Dict {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw Error('Invalid pnpm mapping');
  const obj = x as Dict;
  if (Object.keys(obj).some((k) => ['__proto__', 'prototype', 'constructor'].includes(k)))
    throw Error('Invalid pnpm key');
  return obj;
}
function keys(o: Dict, accepted: string[]) {
  if (Object.keys(o).some((k) => !accepted.includes(k)))
    throw Error('Unsupported pnpm lockfile or workspace option');
}
function yaml(s: string) {
  if (Buffer.byteLength(s) > 1024 * 1024) throw Error('pnpm metadata exceeds 1 MiB');
  const doc = parseDocument(s, { strict: true, uniqueKeys: true, schema: 'core' });
  if (doc.errors.length || doc.warnings.length) throw Error('Invalid pnpm YAML');
  return record(doc.toJS({ maxAliasCount: 0 }));
}
function importer(s: string) {
  return (
    s === '.' ||
    (s.length <= 220 &&
      workGlob.test(s) &&
      !s.includes('*') &&
      !s
        .split('/')
        .some((z) => ['node_modules', '__proto__', 'constructor', 'prototype'].includes(z)))
  );
}
const own = (o: object, k: string) => Object.hasOwn(o, k);
function fullRef(name: string, value: string, snap: Dict) {
  if (
    typeof value !== 'string' ||
    value.length > 2400 ||
    !/^[a-zA-Z0-9@+~./_()-]+$/.test(value) ||
    value.includes('//') ||
    value.includes('..')
  )
    return false;
  return own(snap, name + '@' + value) || (value.includes('@') && own(snap, value));
}
function ranges(s: unknown) {
  if (typeof s !== 'string' || s.length > 300) return false;
  return (
    /^[a-zA-Z0-9.*xX~^+<>= |_-]+$/.test(s) ||
    /^workspace:(?:\*|~|\^|[~^]?[0-9][a-zA-Z0-9.*+-]*)$/.test(s)
  );
}
export function validatePnpmLock(raw: string) {
  const l = yaml(raw);
  keys(l, ['lockfileVersion', 'settings', 'importers', 'packages', 'snapshots']);
  if (l.lockfileVersion !== '9.0') throw Error('Use a v9 pnpm lockfile with pinned pnpm ' + PNPM);
  const settings = record(l.settings ?? {});
  keys(settings, ['autoInstallPeers', 'excludeLinksFromLockfile']);
  if (
    Object.values(settings).some((v) => typeof v !== 'boolean') ||
    settings.excludeLinksFromLockfile === true
  )
    throw Error('Unsupported pnpm lock settings');
  const imp = record(l.importers),
    pkgs = record(l.packages ?? {}),
    snaps = record(l.snapshots ?? {});
  if (
    !own(imp, '.') ||
    Object.keys(imp).length > 128 ||
    Object.keys(pkgs).length > 2200 ||
    Object.keys(snaps).length > 5000
  )
    throw Error('pnpm workspace or dependency limit');
  const tarballs = new Map<string, string>();
  for (const [id, p] of Object.entries(pkgs)) {
    const m = pkgID.exec(id);
    if (!m || m[1].length > 214 || !pkgName.test(m[1]))
      throw Error('Only pnpm registry package IDs are supported');
    const meta = record(p);
    keys(meta, [
      'resolution',
      'engines',
      'peerDependencies',
      'peerDependenciesMeta',
      'cpu',
      'os',
      'libc',
      'hasBin',
      'bundledDependencies',
      'bundleDependencies',
      'deprecated',
      'requiresBuild',
    ]);
    const res = record(meta.resolution);
    keys(res, ['integrity']);
    if (
      typeof res.integrity !== 'string' ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(res.integrity) ||
      Buffer.from(res.integrity.slice(7), 'base64').toString('base64') !== res.integrity.slice(7)
    )
      throw Error('All pnpm tarballs require canonical SHA-512 integrity');
    const path = '/' + m[1] + '/-/' + m[1].split('/').at(-1) + '-' + m[2] + '.tgz';
    tarballs.set(path, res.integrity.slice(7));
  }
  for (const [id, val] of Object.entries(snaps)) {
    if (
      id.length > 2400 ||
      !own(pkgs, id.split('(')[0]) ||
      !/^[A-Za-z0-9@+~./_()-]+$/.test(id) ||
      id.includes('//') ||
      id.includes('..')
    )
      throw Error('Invalid pnpm snapshot ID');
    const s = record(val);
    keys(s, ['dependencies', 'optionalDependencies', 'transitivePeerDependencies', 'optional']);
    for (const [name, v] of Object.entries({
      ...record(s.dependencies ?? {}),
      ...record(s.optionalDependencies ?? {}),
    }))
      if (!pkgName.test(name) || !fullRef(name, v, snaps))
        throw Error('Unsupported dependency in pnpm snapshot');
  }
  const links: { from: string; name: string; to: string }[] = [];
  for (const [from, val] of Object.entries(imp)) {
    if (!importer(from)) throw Error('Invalid pnpm workspace path');
    const i = record(val);
    keys(i, [...fieldGroups]);
    for (const group of fieldGroups)
      for (const [n, e] of Object.entries(record(i[group] ?? {}))) {
        if (!pkgName.test(n)) throw Error('Invalid importer dependency name');
        const d = record(e);
        keys(d, ['specifier', 'version']);
        if (!ranges(d.specifier) || typeof d.version !== 'string')
          throw Error('Unsupported dependency specifier');
        if (d.version.startsWith('link:')) {
          const rel = d.version.slice(5);
          if (
            !d.specifier.startsWith('workspace:') ||
            rel.startsWith('/') ||
            rel.includes('\\') ||
            !rel
          )
            throw Error('Only explicit internal workspace links are allowed');
          const to = posix.normalize(posix.join(from, rel));
          if (!importer(to) || !own(imp, to) || to === from)
            throw Error('Unresolved pnpm workspace link');
          links.push({ from, name: n, to });
        } else if (d.specifier.startsWith('workspace:') || !fullRef(n, d.version, snaps))
          throw Error('Unresolved pnpm dependency');
      }
  }
  return { lock: l, importers: imp, tarballs, links };
}
async function boundedFile(p: string, limit: number) {
  const st = await lstat(p);
  if (!st.isFile() || st.size > limit) throw Error('Invalid pnpm project metadata');
  const bytes = await readFile(p);
  // Preserve all valid UTF-8 bytes (including a BOM) for exact-lock consent; never
  // authorize a different byte sequence that decoded to replacement characters.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}
const absent = async (p: string) =>
  (await lstat(p).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  })) === null;
export async function detectManager(dir: string): Promise<'npm' | 'pnpm'> {
  const p = join(dir, 'package.json'),
    pn = !(await absent(join(dir, 'pnpm-lock.yaml'))),
    npm = !(await absent(join(dir, 'package-lock.json')));
  const pkg = (await absent(p)) ? {} : record(JSON.parse(await boundedFile(p, 1024 * 1024)));
  if (pn || (typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('pnpm@'))) {
    if (!pn || npm || (pkg.packageManager && pkg.packageManager !== 'pnpm@' + PNPM))
      throw Error('Expected only pnpm-lock.yaml and pinned pnpm@' + PNPM);
    return 'pnpm';
  }
  return 'npm';
}
async function project(dir: string) {
  const raw = await boundedFile(join(dir, 'pnpm-lock.yaml'), 1024 * 1024);
  const verified = validatePnpmLock(raw),
    wp = join(dir, 'pnpm-workspace.yaml');
  const spec = (await absent(wp)) ? {} : yaml(await boundedFile(wp, 65536));
  // Existing build approvals are ignored. No hook, executable setting, custom registry or source file is passed to the installer.
  keys(spec, [
    'packages',
    'allowBuilds',
    'onlyBuiltDependencies',
    'ignoredBuiltDependencies',
    'neverBuiltDependencies',
  ]);
  const patterns = spec.packages ?? [];
  if (
    !Array.isArray(patterns) ||
    patterns.length > 64 ||
    patterns.some(
      (p: unknown) =>
        typeof p !== 'string' ||
        p.length > 180 ||
        !workGlob.test(p) ||
        p.split('/').includes('node_modules'),
    )
  )
    throw Error('Unsupported pnpm workspace pattern');
  const manifests: Record<string, Dict> = Object.create(null);
  for (const path of Object.keys(verified.importers)) {
    if (path !== '.' && !patterns.some((p: string) => matchesGlob(path, p)))
      throw Error('Importer is not in the declared workspace');
    const m = record(JSON.parse(await boundedFile(join(dir, path, 'package.json'), 1024 * 1024)));
    const dest: Dict = { name: m.name ?? 'worker-root', version: m.version ?? '0.0.0' };
    if (
      !pkgName.test(dest.name) ||
      typeof dest.version !== 'string' ||
      !new RegExp('^' + ver + '$').test(dest.version)
    )
      throw Error('Unsupported workspace package identity');
    for (const group of fieldGroups)
      if (m[group]) {
        dest[group] = record(m[group]);
        for (const [n, v] of Object.entries(dest[group]))
          if (!pkgName.test(n) || !ranges(v))
            throw Error('Non-registry workspace requirement is not permitted');
      }
    if (
      m.dependenciesMeta ||
      m.overrides ||
      m.resolutions ||
      (m.pnpm &&
        Object.keys(m.pnpm).some(
          (k) =>
            ![
              'onlyBuiltDependencies',
              'ignoredBuiltDependencies',
              'neverBuiltDependencies',
            ].includes(k),
        ))
    )
      throw Error('Unsupported dependency resolution override');
    manifests[path] = dest;
  }
  for (const l of verified.links)
    if (manifests[l.to].name !== l.name)
      throw Error('Workspace link does not match package identity');
  if (patterns.length) {
    let count = 0;
    async function walk(rel: string) {
      for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
        if (++count > 10000) throw Error('Too many workspace directories');
        const p = posix.join(rel, e.name);
        if (
          patterns.some((g: string) => matchesGlob(p, g)) &&
          !(await absent(join(dir, p, 'package.json'))) &&
          !own(manifests, p)
        )
          throw Error('Missing workspace importer in pnpm lockfile');
        await walk(p);
      }
    }
    await walk('');
  }
  return { verified, raw, patterns, manifests };
}
const bridge = `const net=require('node:net'),cp=require('node:child_process');const s=net.createServer(d=>{const u=net.connect('/cap/registry.sock');d.on('error',()=>u.destroy());u.on('error',()=>d.destroy());d.pipe(u).pipe(d)});s.listen(47052,'127.0.0.1',()=>{const p=cp.spawn('/opt/pr-worker-pnpm/pnpm',process.argv.slice(1),{stdio:'inherit'});p.once('error',()=>process.exit(125));p.once('exit',c=>{s.close();process.exit(c??1)});process.on('SIGTERM',()=>p.kill('SIGTERM'))})`;
const toolEnv = [
  '-e',
  'PATH=/opt/pr-worker-pnpm:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  '-e',
  'CI=true',
  '-e',
  'HOME=/tmp',
  '-e',
  'CACHE_DIR=/tmp/pr-worker-cache',
  '-e',
  'XDG_CACHE_HOME=/tmp/pr-worker-cache',

  '-e',
  'NEXT_TELEMETRY_DISABLED=1',
  // Next's build worker default uses the host CPU count, not the container quota.
  '-e',
  'CIRCLE_NODE_TOTAL=2',

  '-e',
  'STORYBOOK_DISABLE_TELEMETRY=1',
  '-e',
  'npm_config_manage_package_manager_versions=false',
  '-e',
  'npm_config_update_notifier=false',
];
const bind = (from: string, to: string, ro = false) => [
  '--mount',
  'type=bind,src=' + from + ',dst=' + to + (ro ? ',readonly' : ''),
];
async function prepareTool(dir: string, signal: AbortSignal) {
  const archive = await acquire(
    REGISTRY + '/pnpm/-/pnpm-' + PNPM + '.tgz',
    'pnpm-' + PNPM + '.tgz',
    'sha512',
    INTEGRITY,
    8e6,
    signal,
  );
  await mkdir(dir, { recursive: true });
  await run(
    'tar',
    [
      '-xzf',
      archive,
      '--strip-components=1',
      '--no-same-owner',
      '--no-same-permissions',
      '-C',
      dir,
    ],
    { signal },
  );
  await symlink('bin/pnpm.cjs', join(dir, 'pnpm'));
}
// Exactly one retry on network/server failure. Invalid lockfiles/hashes/paths and 4xx
// other than 429 never become retryable. The caller's deadline covers both attempts.
export async function registryResponse(get: () => Promise<Response>, signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    const first = await get();
    if (first.status !== 429 && first.status < 500) return first;
    await first.body?.cancel();
  } catch (e) {
    if (signal.aborted || !(e instanceof TypeError)) throw e;
  }
  signal.throwIfAborted();
  return get();
}
async function fetchLocked(
  d: string,
  dest: string,
  cli: string,
  packages: Map<string, string>,
  signal: AbortSignal,
) {
  const cap = join(d, 'sockets'),
    downloads = join(d, 'packages');
  await mkdir(cap, { recursive: true, mode: 0o700 });
  await mkdir(downloads, { recursive: true, mode: 0o700 });
  const pending = new Map<string, Promise<string>>();
  let downloaded = 0;
  const stop = new AbortController();
  async function archive(path: string, sum: string) {
    const file = join(downloads, Buffer.from(sum, 'base64').toString('hex'));
    if (!(await absent(file))) return file;
    const tmp = file + '.' + randomUUID();
    try {
      const deadline = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(90000)]);
      const response = await registryResponse(
        () =>
          fetch(REGISTRY + path, {
            redirect: 'error',
            signal: deadline,
          }),
        deadline,
      );
      if (
        !response.ok ||
        !response.body ||
        Number(response.headers.get('content-length')) > 160e6
      ) {
        await response.body?.cancel();
        throw Error('Registry download failed or exceeded its limit');
      }
      const hash = createHash('sha512');
      let bytes = 0;
      const limit = new Transform({
        transform(b, _, cb) {
          bytes += b.length;
          downloaded += b.length;
          if (bytes > 160e6 || downloaded > 1.5e9) return cb(Error('Registry archive limit'));
          hash.update(b);
          cb(null, b);
        },
      });
      await pipeline(
        Readable.fromWeb(response.body as never),
        limit,
        createWriteStream(tmp, { mode: 0o600, flags: 'wx' }),
      );
      if (hash.digest('base64') !== sum) throw Error('Registry archive integrity mismatch');
      await rename(tmp, file);
      return file;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }
  let denied = false;
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(req.url ?? '');
      const sum = packages.get(path);
      if (req.method !== 'GET' || !sum)
        throw Error('Only lockfile archive requests are authorized');
      let work = pending.get(sum);
      if (!work) {
        work = archive(path, sum);
        pending.set(sum, work);
      }
      const file = await work,
        st = await lstat(file);
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-length', st.size);
      await pipeline(createReadStream(file), res);
    } catch {
      denied = true;
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  const sock = join(cap, 'registry.sock');
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(sock, ok);
  });
  try {
    await container(
      NODE_IMAGE,
      [
        '--network',
        'none',
        '-w',
        '/work',
        ...toolEnv,
        ...bind(cli, '/opt/pr-worker-pnpm', true),
        ...bind(cap, '/cap', true),
        ...bind(dest, '/work'),
        ...bind(join(d, 'store'), '/store'),
      ],
      [
        'node',
        '-e',
        bridge,
        'fetch',
        '--frozen-lockfile',
        '--ignore-scripts',
        '--ignore-pnpmfile',
        '--store-dir=/store',
        '--registry=http://127.0.0.1:47052',
        '--config.package-import-method=copy',
        '--network-concurrency=10',
      ],
      { signal, ms: 300000, limit: 2e6 },
    ).catch((e: unknown) => {
      if (signal.aborted) throw e;
      throw Error(
        denied
          ? 'Locked registry download denied or integrity verification failed'
          : 'pnpm fetch could not stage the verified lockfile',
      );
    });
    if (denied) throw Error('A locked package could not be fetched and verified');
  } finally {
    stop.abort();
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
    await Promise.allSettled(pending.values());
  }
}
export async function pnpmProjects(
  temp: string,
  signal: AbortSignal,
  approvedLocks?: readonly string[],
) {
  const cli = join(temp, 'tool'),
    projects = new Map<string, Promise<string>>();
  let tool: Promise<void> | undefined;
  await mkdir(join(temp, 'store'), { recursive: true });
  return async (dir: string) => {
    const p = await project(dir),
      hash = createHash('sha256')
        .update(p.raw)
        .update(JSON.stringify([p.manifests, p.patterns]))
        .digest('hex');
    if (
      approvedLocks !== undefined &&
      !approvedLocks.includes(createHash('sha256').update(p.raw).digest('hex'))
    ) {
      throw Error(
        'No approved public pnpm lockfile matches these coordinates; review dependency disclosure before enabling registry access',
      );
    }
    let ready = projects.get(hash);
    if (!ready) {
      ready = (async () => {
        await (tool ??= prepareTool(cli, signal));
        const d = join(temp, 'locked-' + hash);
        await mkdir(d);
        await writeFile(join(d, 'pnpm-lock.yaml'), p.raw);
        await writeFile(
          join(d, 'pnpm-workspace.yaml'),
          stringify({ packages: p.patterns, ignoreScripts: true }),
        );
        await fetchLocked(temp, d, cli, p.verified.tarballs, signal);
        for (const [rel, meta] of Object.entries(p.manifests)) {
          await mkdir(join(d, rel), { recursive: true });
          await writeFile(join(d, rel, 'package.json'), JSON.stringify(meta));
        }
        await container(
          NODE_IMAGE,
          [
            '--network',
            'none',
            '-w',
            '/work',
            ...toolEnv,
            ...bind(cli, '/opt/pr-worker-pnpm', true),
            ...bind(d, '/work'),
            ...bind(join(temp, 'store'), '/store'),
          ],
          [
            'pnpm',
            'install',
            '--offline',
            '--frozen-lockfile',
            '--ignore-scripts',
            '--ignore-pnpmfile',
            '--store-dir=/store',
            '--registry=http://127.0.0.1:47052',
            '--config.package-import-method=copy',
          ],
          { ms: 240000, signal, limit: 2e6 },
        ).catch((e: unknown) => {
          if (signal.aborted) throw e;
          throw Error(
            'Frozen offline pnpm install failed; validate importer manifests and platform packages',
          );
        });
        return d;
      })();
      projects.set(hash, ready);
    }
    const tree = await ready;
    const args = [...toolEnv, ...bind(cli, '/opt/pr-worker-pnpm', true)];
    for (const rel of Object.keys(p.manifests)) {
      const mod = join(rel, 'node_modules');
      if (await absent(join(tree, mod))) continue;
      await mkdir(join(dir, mod), { recursive: true });
      args.push(...bind(join(tree, mod), posix.join('/work', mod), true));
    }
    return args;
  };
}
