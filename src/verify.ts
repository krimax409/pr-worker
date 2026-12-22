import { detectManager, pnpmProjects } from './pnpm.ts';
import { acquire, encoder } from './acquire.ts';
import {
  mkdir,
  readFile,
  writeFile,
  readdir,
  stat,
  cp,
  lstat,
  unlink,
  readlink,
  realpath,
} from 'node:fs/promises';
import { join, resolve, sep, isAbsolute, dirname } from 'node:path';
import type { Config, RepositoryVisibility } from './policy.ts';
import { withServices } from './services.ts';
import { chooseProfile, safePath } from './policy.ts';
import type { MediaFile } from './media.ts';
import type { Change } from './files.ts';
import { container, temporary, run, NODE_IMAGE } from './process.ts';
export const PW = '1.66.1',
  PW_IMAGE =
    'mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199';
export const FFMPEG_IMAGE =
  'mwader/static-ffmpeg:9.1-1@sha256:52d9dd0ea1d6521e6205634f27bb187860b1c5a4bb8f7f1279aded27184ae138';
export type Check = {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  detail: string;
  ms: number;
};
export type Verification = {
  profile: string;
  checks: Check[];
  preview: {
    ms?: number;
    status: 'created' | 'partial' | 'failed' | 'skipped';
    files: string[];
    reason?: string;
    manifest?: MediaFile[];
  };
  ms: number;
};
async function exists(p: string) {
  return !!(await stat(p).catch(() => null));
}
export async function copyLockedTree(source: string, dest: string) {
  const root = await realpath(source);
  async function inspect(dir: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const file = join(dir, e.name);
      if (e.isDirectory()) await inspect(file);
      else if (e.isSymbolicLink()) {
        const to = await readlink(file),
          ref = await realpath(file);
        if (
          isAbsolute(to) ||
          !resolve(dirname(file), to).startsWith(root + sep) ||
          !ref.startsWith(root + sep)
        )
          throw Error('Dependency contains a non-relocatable link');
      } else if (!e.isFile()) throw Error('Invalid dependency file type');
    }
  }
  await inspect(root);
  await cp(root, dest, { recursive: true, dereference: false, verbatimSymlinks: true });
}
async function sourceDeps(dir: string, signal: AbortSignal, cacheDir: string) {
  const file = join(dir, 'package-lock.json');
  if (!(await exists(file)))
    throw Error('A reproducible package-lock.json is required for npm dependencies');
  const lock = JSON.parse(await readFile(file, 'utf8'));
  if (![2, 3].includes(lock.lockfileVersion) || !lock.packages)
    throw Error('npm lockfile v2/v3 required');
  for (const [name, p] of Object.entries<any>(lock.packages)) {
    if (name === '') continue;
    if (
      !safePath(name) ||
      !name.startsWith('node_modules/') ||
      p.link ||
      !String(p.resolved ?? '').startsWith('https://registry.npmjs.org/') ||
      !/^sha512-[A-Za-z0-9+/=]+$/.test(p.integrity ?? '')
    )
      throw Error('Dependencies must be verified public npm tarballs');
  }
  // Dependencies are fetched in their own temporary directory without project code, secrets or lifecycle scripts.
  await temporary('deps', async (d) => {
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const safe = {
      name: 'pr-worker-install',
      version: '0.0.0',
      dependencies: pkg.dependencies,
      devDependencies: pkg.devDependencies,
      optionalDependencies: pkg.optionalDependencies,
      peerDependencies: pkg.peerDependencies,
    };
    for (const deps of [
      safe.dependencies,
      safe.devDependencies,
      safe.optionalDependencies,
      safe.peerDependencies,
    ])
      for (const x of Object.values(deps ?? {}))
        if (typeof x !== 'string' || /[:/@\\]|\.\./.test(x))
          throw Error('Unsupported source dependency');
    await writeFile(join(d, 'package.json'), JSON.stringify(safe));
    await writeFile(join(d, 'package-lock.json'), JSON.stringify(lock));
    await container(
      NODE_IMAGE,
      [
        '--network',
        'bridge',
        '-w',
        '/install',
        '-e',
        'HOME=/tmp',
        '--mount',
        'type=bind,src=' + d + ',dst=/install',
        '--mount',
        'type=bind,src=' + cacheDir + ',dst=/npm-cache',
      ],
      [
        'npm',
        'ci',
        '--ignore-scripts',
        '--no-audit',
        '--cache=/npm-cache',
        '--prefer-offline',
        '--no-fund',
        '--registry=https://registry.npmjs.org/',
      ],
      { ms: 240000, signal, limit: 2e6 },
    );
    if (await exists(join(d, 'node_modules')))
      await copyLockedTree(join(d, 'node_modules'), join(dir, 'node_modules'));
  });
}
export function playwrightArchive(signal: AbortSignal) {
  return acquire(
    'https://registry.npmjs.org/playwright-core/-/playwright-core-' + PW + '.tgz',
    'playwright-core-' + PW + '.tgz',
    'sha512',
    'lP5efAl+gYWinAxY57w9Nmrx84KG5xTxwNkMp+wygEFVXHLLjSIoVqRqW0DgJlLcTdr4qOKjyiyMb3tLHxJBAg==',
    16e6,
    signal,
  );
}
async function preparePW(dir: string, signal: AbortSignal) {
  const targ = await playwrightArchive(signal);
  await mkdir(join(dir, 'pw'));
  await run(
    'tar',
    [
      '-xzf',
      targ,
      '--strip-components=1',
      '--no-same-owner',
      '--no-same-permissions',
      '-C',
      join(dir, 'pw'),
    ],
    { signal },
  );
}
export async function preview(
  cfg: Config,
  before: string,
  after: string,
  out: string,
  assets: string,
  motion: boolean,
  signal: AbortSignal,
  warnings: string[] = [],
  mounts: Map<string, string[]> = new Map(),
) {
  return temporary('pw', async (d) => {
    await preparePW(d, signal);
    await mkdir(out, { recursive: true });
    await cp(join(assets, 'capture.cjs'), join(d, 'capture.cjs'));
    await writeFile(join(d, 'scenario.json'), JSON.stringify({ ...cfg.preview, motion }));
    const files: string[] = [];
    let enc: string | null | undefined;
    for (const [label, work] of [
      ...(cfg.preview.before ? [['before', before]] : []),
      ['after', after],
    ]) {
      const dst = join(out, label);
      await mkdir(dst, { recursive: true });
      await container(
        PW_IMAGE,
        [
          '--network',
          'none',
          '--shm-size',
          '256m',
          '-e',
          'HOME=/tmp',
          '-e',
          'PLAYWRIGHT_BROWSERS_PATH=/ms-playwright',
          '--mount',
          'type=bind,src=' + work + ',dst=/work' + (cfg.preview.command ? '' : ',readonly'),
          '--mount',
          'type=bind,src=' + d + ',dst=/tools,readonly',
          '--mount',
          'type=bind,src=' + dst + ',dst=/out',
          '-w',
          '/work',
          ...(mounts.get(work) ?? []),
        ],
        ['node', '/tools/capture.cjs'],
        { ms: 100000, signal, limit: 1e6 },
      );
      for (const name of await readdir(dst)) {
        if (!/^[a-zA-Z0-9_.-]+\.(?:png|webm)$/.test(name))
          throw Error('Unexpected capture artifact');
        const st = await lstat(join(dst, name));
        if (!st.isFile() || st.nlink !== 1 || st.size > 20e6)
          throw Error('Invalid capture artifact');
        files.push(label + '/' + name);
      }
      const video = join(dst, 'interaction.webm');
      if (await exists(video)) {
        for (const ext of [
          ...(cfg.preview.gif !== false ? ['gif'] : []),
          ...(cfg.preview.video ? ['mp4'] : []),
          ...(cfg.preview.webp ? ['webp'] : []),
        ]) {
          const args =
            ext === 'gif'
              ? [
                  '-vf',
                  'fps=12,scale=720:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse',
                  '-loop',
                  '0',
                ]
              : ext === 'mp4'
                ? [
                    '-vf',
                    'fps=24,scale=960:-2',
                    '-c:v',
                    'libx264',
                    '-preset',
                    'veryfast',
                    '-crf',
                    '25',
                    '-pix_fmt',
                    'yuv420p',
                    '-movflags',
                    '+faststart',
                  ]
                : [
                    '-vf',
                    'fps=12,scale=720:-2',
                    '-c:v',
                    'libwebp_anim',
                    '-quality',
                    '72',
                    '-loop',
                    '0',
                  ];
          try {
            if (enc === undefined)
              enc = await encoder(d, signal).catch((err) => {
                if (signal.aborted) throw err;
                return null;
              });
            await container(
              enc ? NODE_IMAGE : FFMPEG_IMAGE,
              [
                '--network',
                'none',
                '--entrypoint',
                enc ? '/tools/ffmpeg' : '/ffmpeg',
                ...(enc ? ['--mount', 'type=bind,src=' + enc + ',dst=/tools/ffmpeg,readonly'] : []),
                '--mount',
                'type=bind,src=' + dst + ',dst=/frames',
                '-w',
                '/frames',
              ],
              [
                '-nostdin',
                '-v',
                'error',
                '-y',
                '-threads',
                '2',
                '-i',
                '/frames/interaction.webm',
                '-t',
                '8',
                '-an',
                ...args,
                '/frames/interaction.' + ext,
              ],
              { signal, ms: 150000, limit: 300000 },
            );
            files.push(label + '/interaction.' + ext);
          } catch (err) {
            if (signal.aborted) throw err;
            await unlink(join(dst, 'interaction.' + ext)).catch(() => {});
            warnings.push(label + ': ' + ext + ' conversion failed');
          }
        }
      }
    }
    if (!files.length) throw Error('No preview artifacts produced');
    return files;
  });
}
export function needsPreview(cfg: Config, paths: string[], requested: boolean) {
  return (
    cfg.preview.enabled !== false &&
    (requested ||
      cfg.preview.enabled === true ||
      paths.some((p) => /\.(?:html?|svg|png|jpe?g|gif|webp|css|scss|tsx|jsx|vue|svelte)$/i.test(p)))
  );
}
export async function verify(
  cfg: Config,
  changes: Change[],
  before: string,
  after: string,
  out: string,
  assets: string,
  requested: boolean,
  title: string,
  signal: AbortSignal,
  cleanAfter = after,
  visibility?: RepositoryVisibility,
): Promise<Verification> {
  return temporary('registry-cache', async (cacheDir) => {
    const started = performance.now(),
      checks: Check[] = [];
    const mounts = new Map<string, string[]>();
    let pnpm: ReturnType<typeof pnpmProjects> | undefined;
    const npmCache = join(cacheDir, 'npm'),
      pnpmCache = join(cacheDir, 'pnpm');
    async function prepareDependencies(dir: string) {
      if (mounts.has(dir)) return;
      if ((await detectManager(dir)) === 'pnpm') {
        const load = await (pnpm ??= pnpmProjects(
          pnpmCache,
          signal,
          visibility === 'public' ? undefined : cfg.approvedPnpmLocks,
        ));
        mounts.set(dir, await load(dir));
      } else {
        await mkdir(npmCache, { recursive: true });
        await sourceDeps(dir, signal, npmCache);
        mounts.set(dir, []);
      }
    }
    const paths = changes.map((c) => c.path);
    const profile = chooseProfile(cfg.profile, paths);
    async function step(name: string, fn: () => Promise<unknown>) {
      const s = performance.now();
      try {
        await fn();
        checks.push({ name, status: 'passed', detail: '', ms: Math.round(performance.now() - s) });
        return true;
      } catch (e) {
        checks.push({
          name,
          status: 'failed',
          detail: (e instanceof Error ? e.message : 'Check failed').slice(0, 200),
          ms: Math.round(performance.now() - s),
        });
        return false;
      }
    }

    if (paths.some((p) => /\.json$/i.test(p)))
      await step('JSON syntax', async () => {
        for (const c of changes.filter((x) => x.path.endsWith('.json') && x.content !== null))
          JSON.parse(Buffer.from(c.content!, 'base64').toString('utf8'));
      });
    const explicit = cfg.commands[profile],
      commands = [...(explicit ?? [])];
    let depsReady = true;
    const pkg = await readFile(join(after, 'package.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    const selected = Object.entries(cfg.autoChecks).filter(
      ([name, flag]) =>
        flag === true ||
        (flag === 'auto' && profile !== 'content' && !explicit && pkg?.scripts?.[name]),
    );
    const pm =
      commands.length || selected.some(([name]) => pkg?.scripts?.[name])
        ? await detectManager(after)
        : 'npm';
    for (const [name] of selected) {
      if (!pkg?.scripts?.[name])
        checks.push({
          name,
          status: 'failed',
          detail: 'Required package script is missing',
          ms: 0,
        });
      else if (
        !commands.some(
          (c) =>
            c[0] === pm &&
            ((c.length === 3 && c[1] === 'run' && c[2] === name) ||
              (pm === 'pnpm' && c.length === 2 && c[1] === name)),
        )
      )
        commands.push([pm, 'run', name]);
    }
    if (commands?.length) {
      if (await exists(join(after, 'package.json'))) {
        const meta = JSON.parse(await readFile(join(after, 'package.json'), 'utf8'));
        if (
          pm === 'pnpm' ||
          Object.keys({
            ...meta.dependencies,
            ...meta.devDependencies,
            ...meta.optionalDependencies,
          }).length
        )
          depsReady = await step('Install locked dependencies (scripts disabled)', () =>
            prepareDependencies(after),
          );
      }
      if (depsReady)
        await step('Isolated verification environment', () =>
          withServices(profile === 'full' ? cfg.services : [], signal, async (network) => {
            for (const cmd of commands!) {
              const ok = await step(cmd.slice(0, 3).join(' '), () =>
                container(
                  cfg.checkImage ?? NODE_IMAGE,
                  [
                    '--network',
                    network,
                    '-e',
                    'HOME=/tmp',
                    '-w',
                    '/work',
                    '--mount',
                    'type=bind,src=' + after + ',dst=/work',
                    ...(mounts.get(after) ?? []),
                  ],
                  cmd,
                  { ms: 180000, signal, limit: 3e6 },
                ),
              );
              if (!ok) break;
            }
          }),
        );
    } else if (profile !== 'content' && changes.length)
      checks.push({
        name: 'Functional checks',
        status: 'failed',
        detail: 'No applicable checks discovered. Configure checks.commands for this profile.',
        ms: 0,
      });
    const doPreview = needsPreview(cfg, paths, requested);
    let result: Verification['preview'] = {
      status: 'skipped',
      files: [],
      reason: 'Not requested or not visual',
    };
    const previewStart = performance.now();
    if (doPreview) {
      try {
        for (const dir of [...(cfg.preview.before ? [before] : []), cleanAfter]) {
          const missing = !(await exists(join(dir, cfg.preview.root)));

          const pkg = await readFile(join(dir, 'package.json'), 'utf8')
            .then(JSON.parse)
            .catch(() => null);
          const spa =
            pkg &&
            [
              'vite',
              'next',
              'react-scripts',
              'nuxt',
              '@angular/core',
              '@sveltejs/kit',
              'astro',
            ].some((k) => k in { ...pkg.dependencies, ...pkg.devDependencies });
          if (!cfg.preview.command && cfg.preview.root === '.' && spa)
            throw Error(
              'SPA preview requires its built output directory (preview.root/build) or a trusted preview.command',
            );
          if (!cfg.preview.command && !cfg.preview.build && !missing) continue;
          const manager = await detectManager(dir);
          const build =
            cfg.preview.build ??
            (!cfg.preview.command && missing && pkg?.scripts?.build
              ? [manager, 'run', 'build']
              : undefined);
          if (
            pkg &&
            (manager === 'pnpm' ||
              Object.keys({
                ...pkg.dependencies,
                ...pkg.devDependencies,
                ...pkg.optionalDependencies,
              }).length) &&
            !mounts.has(dir)
          )
            await prepareDependencies(dir);
          if (build)
            await container(
              cfg.checkImage ?? NODE_IMAGE,
              [
                '--network',
                'none',
                '--workdir',
                '/work',
                '--env',
                'HOME=/tmp',
                '--mount',
                'type=bind,src=' + dir + ',dst=/work',
                ...(mounts.get(dir) ?? []),
              ],
              build,
              { signal, ms: 180000, limit: 2e6 },
            );
        }
        const motion =
          cfg.preview.video ||
          cfg.preview.webp ||
          cfg.preview.gif === true ||
          (cfg.preview.gif === 'auto' &&
            (/animat|анимац|transition/i.test(title) || !!cfg.preview.scenario.length));
        const warnings: string[] = [];
        const files = await preview(
          cfg,
          before,
          cleanAfter,
          out,
          assets,
          motion,
          signal,
          warnings,
          mounts,
        );
        result = {
          status: warnings.length ? 'partial' : 'created',
          files,
          ...(warnings.length ? { reason: warnings.join('; ') } : {}),
        };
      } catch (e) {
        result = {
          status: 'failed',
          files: [],
          reason: e instanceof Error ? e.message : 'Capture failed',
        };
      }
    }
    if (doPreview) result.ms = Math.round(performance.now() - previewStart);
    return { profile, checks, preview: result, ms: Math.round(performance.now() - started) };
  });
}
