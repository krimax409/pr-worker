/* oxlint-disable no-control-regex -- reject control characters in paths and strip them from public text. */
import type { Service } from './services.ts';
import { parseDocument } from 'yaml';
import { matchesGlob } from 'node:path';
export type RepositoryVisibility = 'public' | 'private';
/** A missing, conflicting or enterprise-internal event must not imply either permission. */
export function repositoryVisibility(repository: {
  visibility?: unknown;
  private?: unknown;
}): RepositoryVisibility | undefined {
  if (repository.visibility === 'public' && repository.private === false) return 'public';
  if (repository.visibility === 'private' && repository.private === true) return 'private';
  return undefined;
}
export const verbs = [
  'fix',
  'plan',
  'ask',
  'review',
  'retry',
  'preview',
  'stop',
  'status',
  'help',
] as const;
export type Verb = (typeof verbs)[number];
export type Profile = 'auto' | 'content' | 'frontend' | 'full';
export const efforts = ['none', 'low', 'medium', 'high', 'max'] as const;
export type Effort = (typeof efforts)[number];
export type CRequest = {
  action: Verb;
  text: string;
  model?: string;
  effort?: Effort;
  preview?: boolean;
};
type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw Error('Expected an object');
  return v as Obj;
};
const fields = (v: unknown, names: string[]) => {
  const x = obj(v ?? {});
  for (const k of Object.keys(x))
    if (!names.includes(k)) throw Error('Unknown configuration field: ' + k);
  return x;
};
export const str = (v: unknown, max = 1024) => {
  if (typeof v !== 'string' || !v.length || v.length > max || v.includes('\0'))
    throw Error('Invalid text field');
  return v;
};
const strs = (v: unknown, max = 32) => {
  if (!Array.isArray(v) || v.length > max) throw Error('Invalid list');
  return v.map((i) => str(i, 512));
};
const bool = (v: unknown, d: boolean) => {
  if (v === undefined) return d;
  if (typeof v !== 'boolean') throw Error('Expected boolean');
  return v;
};
const num = (v: unknown, d: number, min: number, max: number, integer = true) => {
  if (v === undefined) return d;
  if (
    typeof v !== 'number' ||
    !Number.isFinite(v) ||
    v < min ||
    v > max ||
    (integer && !Number.isSafeInteger(v))
  )
    throw Error('Limit outside permitted range ' + min + '..' + max);
  return v;
};
function one<T extends string>(v: unknown, choices: readonly T[], d?: T): T {
  if (v === undefined && d !== undefined) return d;
  if (!choices.includes(v as T)) throw Error('Choose one of: ' + choices.join(', '));
  return v as T;
}
export function ident(v: unknown) {
  const s = str(v, 80);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(s) || Object.hasOwn(Object.prototype, s))
    throw Error('Invalid identifier');
  return s;
}
export function command(raw: string, triggers = ['@worker', '/pr-worker']): CRequest | null {
  if (raw.length > 32000) throw Error('Comment is too long');
  const head = triggers.find((t) => raw === t || (raw.startsWith(t) && /\s/.test(raw[t.length])));
  if (!head) return null;
  let s = raw.slice(head.length).trim();
  const shorthand = head.startsWith('/') ? head.slice(1) : '';
  if (verbs.includes(shorthand as Verb) && (!s || !verbs.includes(s.split(/\s/, 1)[0] as Verb)))
    s = shorthand + ' ' + s;
  const m = /^(\S+)([\s\S]*)$/.exec(s);
  const v = m?.[1] ?? 'help';
  if (!verbs.includes(v as Verb)) throw Error('Unknown command. Use ' + head + ' help');
  const out: CRequest = { action: v as Verb, text: '' };
  let rest = m?.[2]?.trimStart() ?? '';
  const token = () => {
    const a = /^(\S+)/.exec(rest)?.[1] ?? '';
    rest = rest.slice(a.length).trimStart();
    return a;
  };
  while (rest.startsWith('--')) {
    const k = token();
    if (k === '--') {
      break;
    }
    if (k === '--preview' && out.preview === undefined) {
      out.preview = true;
      continue;
    }
    if (k === '--model' && out.model === undefined) {
      out.model = ident(token());
      continue;
    }
    if (k === '--effort' && out.effort === undefined) {
      out.effort = one(token(), efforts);
      continue;
    }
    throw Error('Unknown or repeated argument: ' + k);
  }
  const positional = /^([\w.-]+)[ \t]+(none|low|medium|high|max)(?=\s|$)/.exec(rest);
  if (positional && !out.model && !out.effort) {
    out.model = ident(positional[1]);
    out.effort = one(positional[2], efforts);
    rest = rest.slice(positional[0].length).trimStart();
  }
  out.text = safeText(rest);
  return out;
}
export type Model = {
  id: string;
  efforts: Effort[];
  variants: Record<string, Obj>;
  context: number;
  output: number;
  inputPrice?: number;
  outputPrice?: number;
  images: boolean;
  body?: Obj;
};
export type Scenario = {
  op: 'click' | 'fill' | 'wait' | 'screenshot';
  selector?: string;
  value?: string;
};
export type Config = ReturnType<typeof readConfig>;
export function baseURL(v: string, fixture = false) {
  const u = new URL(v);
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (!fixture && u.protocol !== 'https:') ||
    !['https:', 'http:'].includes(u.protocol)
  )
    throw Error('Base URL must be HTTPS without credentials/query/fragment');
  if (
    /\/(chat\/completions|responses|messages)\/?$/i.test(u.pathname) ||
    /\/v1\/v1(?:\/|$)/.test(u.pathname)
  )
    throw Error('Use an API base URL, not a full method path');
  return u.href.replace(/\/+$/, '');
}
export function safePath(path: string) {
  return (
    path.length <= 512 &&
    /^[^\x00-\x1f\x7f\\:]+$/.test(path) &&
    !path.startsWith('/') &&
    path
      .split('/')
      .every(
        (p) =>
          !!p &&
          p !== '.' &&
          p !== '..' &&
          p === p.normalize('NFC') &&
          p === p.trim() &&
          p.length <= 200,
      )
  );
}
const mandatory =
  /(^|\/)(?:\.git[^/]*|\.pr-worker|\.opencode|opencode\.jsonc?|opencode\.lock(?:b)?|\.env(?:[.].*)?|\.agents|\.claude|\.codex|AGENTS\.md|CLAUDE\.md|\.ssh|\.npmrc|\.pnpmfile\.(?:[cm]?js)|pnpmfile\.(?:[cm]?js)|\.netrc|\.docker|\.aws|\.config|\.gnupg|\.gitmodules|\.gitattributes|\.hooks|node_modules|\.yarn|\.pnp\..*|[^/]*\.(?:pem|p12|pfx|key)|id_(?:rsa|ed25519)|credentials(?:\.json)?)($|\/)/i;
export function protectedPath(path: string, c: { protected: string[] }) {
  return !safePath(path) || mandatory.test(path) || c.protected.some((p) => matchesGlob(path, p));
}
export function chooseProfile(want: Profile, paths: string[]): Exclude<Profile, 'auto'> {
  const rank = { content: 0, frontend: 1, full: 2 };
  let r = want === 'auto' ? 0 : rank[want];
  for (const p of paths) {
    if (/\.(md|txt|rst|html?|svg|png|jpe?g|gif|webp|avif|ico)$/i.test(p)) continue;
    r = Math.max(r, /\.(jsx|tsx|css|scss|vue|svelte|less|mdx)$/i.test(p) ? 1 : 2);
  }
  return (['content', 'frontend', 'full'] as const)[r];
}
export function readConfig(
  yaml: string,
  defaults: { url?: string; model?: string; protocol?: string; language?: string } = {},
) {
  if (Buffer.byteLength(yaml) > 65536) throw Error('Configuration exceeds 64 KiB');
  const doc = parseDocument(yaml, { strict: true, uniqueKeys: true, schema: 'core' });
  if (doc.errors.length || doc.warnings.length) throw Error('Invalid YAML configuration');
  const root = fields(doc.toJS({ maxAliasCount: 0 }), [
    'version',
    'agent',
    'trigger',
    'provider',
    'models',
    'limits',
    'git',
    'checks',
    'preview',
    'review',
    'security',
    'diagnostics',
  ]);
  if ((root.version ?? 1) !== 1) throw Error('Unsupported configuration version');
  const a = fields(root.agent, [
      'engine',
      'model',
      'effort',
      'language',
      'profile',
      'image_attachments',
    ]),
    p = fields(root.provider, [
      'name',
      'protocol',
      'base_url',
      'headers',
      'auth_header',
      'auth_prefix',
      'timeout_seconds',
    ]),
    l = fields(root.limits, [
      'max_cost_usd',
      'timeout_minutes',
      'max_attempts',
      'max_steps',
      'max_changed_files',
      'max_changed_lines',
      'max_context_chars',
      'max_comments',
      'provider_hard_cap',
    ]),
    g = fields(root.git, ['branch_prefix', 'draft', 'auto_merge', 'auto_pr', 'base_branch']),
    sec = fields(root.security, [
      'allowed_users',
      'only_listed_users',
      'approved_public_pnpm_locks',
      'editable_paths',
      'read_users',
      'protected_paths',
      'allow_ephemeral_self_hosted',
      'verification_safe_paths',
      'allow_dependency_changes',
    ]),
    check = fields(root.checks, [
      'commands',
      'services',
      'image',
      'lint',
      'build',
      'tests',
      'typecheck',
    ]),
    v = fields(root.preview, [
      'enabled',
      'screenshots',
      'before_after',
      'pr_artifact',
      'inline_images',
      'build',
      'gif',
      'video',
      'webp',
      'viewports',
      'root',
      'page',
      'component',
      'scenario',
      'preview_url',
      'command',
      'port',
      's3',
    ]),
    r = fields(root.review, [
      'enabled',
      'engine',
      'model',
      'provider',
      'auto_fix',
      'max_iterations',
      'min_severity',
      'provider_hard_cap',
      'input_price',
      'output_price',
      'max_cost_usd',
    ]),
    tr = fields(root.trigger, ['mentions']);
  if (
    (a.engine && a.engine !== 'opencode') ||
    g.auto_merge === true ||
    g.auto_pr === false ||
    (r.engine && r.engine !== 'pr-agent')
  )
    throw Error('Unsupported engine or Git publication mode');
  const triggers = strs(tr.mentions ?? ['@worker', '/pr-worker'], 8);
  if (!triggers.length || triggers.some((t) => !/^[@/][a-z][a-z0-9_-]{0,30}$/i.test(t)))
    throw Error('Unsafe trigger');
  const protocol = one(
    p.protocol ?? defaults.protocol,
    ['openai-compatible', 'responses', 'anthropic'] as const,
    'openai-compatible',
  );
  const header = (x: string) => {
    if (
      !/^[A-Za-z0-9-]{1,60}$/.test(x) ||
      /^(host|connection|cookie|content-length|proxy-.*|transfer-encoding|forwarded|x-forwarded-.*)$/i.test(
        x,
      )
    )
      throw Error('Forbidden custom header');
    return x;
  };
  const headers = Object.fromEntries(
    Object.entries(obj(p.headers ?? {})).map(([k, val]) => [header(k), str(val, 200)]),
  );
  if (Object.values(headers).some((h) => /[\r\n]/.test(h))) throw Error('Invalid header');
  const models: Record<string, Model> = Object.create(null);
  for (const [alias, x] of Object.entries(
    obj(root.models ?? { coder: { id: defaults.model ?? 'gpt-4.1-mini', efforts: ['none'] } }),
  )) {
    ident(alias);
    const q = fields(x, [
      'id',
      'efforts',
      'variants',
      'context',
      'output',
      'input_price',
      'output_price',
      'images',
      'provider',
      'body',
    ]);
    if (q.provider && q.provider !== (p.name ?? 'gateway'))
      throw Error('Alias must refer to configured provider');
    const id = str(q.id, 180);
    if (!/^[\w.\-/:]+$/.test(id)) throw Error('Invalid provider model ID');
    const variants: Record<string, Obj> = {};
    for (const [k, val] of Object.entries(obj(q.variants ?? {}))) {
      one(k, efforts);
      variants[k] = obj(val);
    }
    const es = strs(q.efforts ?? ['none'], 5).map((e) => one(e, efforts));
    if (es.includes('max') && !variants.max)
      throw Error(
        'Declare the actual provider payload for max; never infer or silently change an effort',
      );
    if (!es.length) throw Error('At least one effort required');
    if (protocol === 'anthropic' && es.some((e) => e !== 'none' && !variants[e]))
      throw Error('Declare explicit Messages effort variants');
    models[alias] = {
      id,
      body: obj(q.body ?? {}),
      efforts: es,
      variants,
      context: num(q.context, 32768, 2048, 2000000),
      output: num(q.output, 4096, 128, 100000),
      images: bool(q.images, false),
      inputPrice: q.input_price === undefined ? undefined : num(q.input_price, 0, 0, 10000, false),
      outputPrice:
        q.output_price === undefined ? undefined : num(q.output_price, 0, 0, 100000, false),
    };
  }
  if (Object.keys(models).length < 1 || Object.keys(models).length > 32)
    throw Error('Invalid model alias count');
  const defaultModel = ident(a.model ?? Object.keys(models)[0]);
  const defaultEffort = one(a.effort, efforts, 'none');
  if (!models[defaultModel]?.efforts.includes(defaultEffort))
    throw Error('Default effort not declared for default model');
  const exempt = (x: unknown) =>
    strs(x ?? [], 100).map((s) => {
      if (!/^[a-z\d][a-z\d-]{0,38}$/i.test(s)) throw Error('Invalid GitHub login');
      return s.toLowerCase();
    });
  const args = (x: unknown) => {
    const a = strs(x, 32);
    if (!a.length || !a[0]) throw Error('Empty command argv');
    return a;
  };
  const commands: Record<string, string[][]> = {};
  for (const [k, x] of Object.entries(fields(check.commands, ['content', 'frontend', 'full']))) {
    if (!Array.isArray(x) || x.length > 12) throw Error('Expected list of commands');
    commands[k] = x.map(args);
  }
  const image = check.image === undefined ? undefined : str(check.image, 255);
  if (image && !/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image))
    throw Error('checks.image must be a digest-pinned container image');
  const services: Service[] = [];
  const used = new Set<number>();
  for (const [name, v] of Object.entries(obj(check.services ?? {}))) {
    if (services.length >= 3 || !/^[a-z][a-z0-9-]{0,20}$/.test(name))
      throw Error('Use 1..3 named full-profile services');
    const q = fields(v, ['image', 'port', 'argv', 'env']);
    const image = str(q.image, 255);
    if (!/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image))
      throw Error('Service image requires an immutable digest');
    const port = num(q.port, 0, 1024, 65535);
    if (!port || used.has(port)) throw Error('Service ports must be unique');
    used.add(port);
    const env: Record<string, string> = {};
    for (const [k, val] of Object.entries(obj(q.env ?? {}))) {
      if (Object.keys(env).length >= 12 || !/^[_A-Z][_A-Z0-9]{0,62}$/.test(k))
        throw Error('Invalid service environment');
      env[k] = str(val, 200);
    }
    services.push({ name, image, port, argv: q.argv ? args(q.argv) : [], env });
  }
  const viewports: Record<string, [number, number]> = {};
  for (const [n, sz] of Object.entries(
    obj(v.viewports ?? { desktop: [1440, 900], mobile: [390, 844] }),
  )) {
    ident(n);
    if (!Array.isArray(sz) || sz.length !== 2) throw Error('Viewport must be [width,height]');
    viewports[n] = [num(sz[0], 0, 160, 3840), num(sz[1], 0, 160, 2560)];
  }
  if (!Object.keys(viewports).length || Object.keys(viewports).length > 4)
    throw Error('Use 1..4 viewports');
  const scenario: Scenario[] = [];
  if (v.scenario !== undefined) {
    if (!Array.isArray(v.scenario) || v.scenario.length > 12) throw Error('Invalid scenario');
    for (const t of v.scenario) {
      const step = fields(t, ['op', 'selector', 'value']);
      const op = one(step.op, ['click', 'fill', 'wait', 'screenshot'] as const);
      if (
        op === 'screenshot'
          ? step.selector !== undefined || step.value !== undefined
          : typeof step.selector !== 'string' ||
            !step.selector.trim() ||
            (op === 'fill' ? typeof step.value !== 'string' : step.value !== undefined)
      )
        throw Error('Invalid selector/value for preview operation: ' + op);
      scenario.push({
        op,
        selector: step.selector ? str(step.selector, 240) : undefined,
        value: step.value ? str(step.value, 300) : undefined,
      });
    }
  }
  const rootDir = str(v.root ?? '.');
  const page = str(v.page ?? '/');
  if (
    (rootDir !== '.' && !safePath(rootDir)) ||
    !page.startsWith('/') ||
    page.startsWith('//') ||
    page.includes('\\')
  )
    throw Error('Unsafe preview route/root');
  const prefix = str(g.branch_prefix ?? 'pr-worker/');
  if (!/^[a-z][a-z0-9-]{0,30}\/$/.test(prefix)) throw Error('Invalid branch prefix');
  const mode = (x: unknown, def: 'auto' | boolean) =>
    x === undefined ? def : x === 'auto' ? 'auto' : bool(x, false);
  const secretHeader = header(
    str(p.auth_header ?? (protocol === 'anthropic' ? 'x-api-key' : 'Authorization'), 60),
  );
  const authPrefix =
    p.auth_prefix === undefined
      ? protocol === 'anthropic'
        ? ''
        : 'Bearer '
      : String(p.auth_prefix);
  if (!/^[\w -]{0,32}$/.test(authPrefix)) throw Error('Invalid auth prefix');
  return {
    dependencyChanges: bool(sec.allow_dependency_changes, false),
    s3: v.s3,
    images: bool(a.image_attachments, false),
    triggers,
    defaultModel,
    defaultEffort,
    models,
    language: one(a.language ?? defaults.language, ['en', 'ru'] as const, 'en'),
    profile: one(a.profile, ['auto', 'content', 'frontend', 'full'] as const, 'auto'),
    provider: {
      protocol,
      url: baseURL(str(p.base_url ?? defaults.url ?? 'https://api.openai.com/v1')),
      headers,
      authHeader: secretHeader,
      authPrefix,
      timeout: num(p.timeout_seconds, 90, 3, 300),
    },
    limits: {
      cost: num(l.max_cost_usd, 0, 0, 100, false),
      hardCap: bool(l.provider_hard_cap, false),
      minutes: num(l.timeout_minutes, 15, 1, 45),
      attempts: num(l.max_attempts, 2, 1, 3),
      steps: num(l.max_steps, 12, 1, 40),
      files: num(l.max_changed_files, 15, 1, 50),
      lines: num(l.max_changed_lines, 500, 1, 2500),
      context: num(l.max_context_chars, 24000, 500, 80000),
      comments: num(l.max_comments, 4, 0, 12),
    },
    prefix,
    draft: bool(g.draft, false),
    baseBranch: g.base_branch ? str(g.base_branch, 130) : undefined,
    protected: ['src/auth/**', 'src/payments/**', ...strs(sec.protected_paths ?? [], 50)],
    onlyListed: bool(sec.only_listed_users, false),
    approvedPnpmLocks: strs(sec.approved_public_pnpm_locks ?? [], 8).map((v) => {
      if (!/^[a-f0-9]{64}$/.test(v))
        throw Error('Expected the SHA-256 of reviewed pnpm-lock.yaml bytes');
      return v;
    }),
    editable: strs(sec.editable_paths ?? [], 50),
    diagnostics: bool(fields(root.diagnostics, ['enabled']).enabled, false),
    allow: exempt(sec.allowed_users),
    read: exempt(sec.read_users),
    verificationSafe: strs(sec.verification_safe_paths ?? [], 50),
    selfHosted: bool(sec.allow_ephemeral_self_hosted, false),
    commands,
    checkImage: image,
    services,
    autoChecks: {
      lint: mode(check.lint, 'auto'),
      typecheck: mode(check.typecheck, 'auto'),
      build: mode(check.build, 'auto'),
      test: mode(check.tests, 'auto'),
    },
    preview: {
      enabled: mode(v.enabled, 'auto'),
      screenshots: bool(v.screenshots, true),
      before: bool(v.before_after, true),
      prArtifact: bool(v.pr_artifact, false),
      inlineImages: bool(v.inline_images, false),
      gif: mode(v.gif, 'auto'),
      video: bool(v.video, false),
      webp: bool(v.webp, false),
      viewports,
      root: rootDir,
      page,
      component: v.component ? str(v.component, 240) : undefined,
      scenario,
      link: v.preview_url ? baseURL(str(v.preview_url)) : undefined,
      command: v.command ? args(v.command) : undefined,
      build: v.build ? args(v.build) : undefined,
      port: num(v.port, 4173, 1024, 65535),
    },
    review: {
      enabled: bool(r.enabled, false),
      model: str(r.model ?? 'openai/gpt-4.1-mini', 180),
      provider: r.provider ? baseURL(str(r.provider)) : undefined,
      autoFix: bool(r.auto_fix, true),
      iterations: num(r.max_iterations, 2, 0, 2),
      min: one(r.min_severity, ['low', 'medium', 'high', 'critical'] as const, 'high'),
      inputPrice: r.input_price === undefined ? undefined : num(r.input_price, 0, 0, 10000, false),
      outputPrice:
        r.output_price === undefined ? undefined : num(r.output_price, 0, 0, 100000, false),
      hardCap: bool(r.provider_hard_cap, false),
      budget: num(r.max_cost_usd, 0, 0, 100, false),
    },
  };
}
export function selectModel(cfg: Config, alias?: string, effort?: Effort) {
  const name = alias ?? cfg.defaultModel;
  const model = cfg.models[name];
  if (!model) throw Error('Model not allowed. Available: ' + Object.keys(cfg.models).join(', '));
  const e = effort ?? cfg.defaultEffort;
  if (!model.efforts.includes(e))
    throw Error('Available efforts for ' + name + ': ' + model.efforts.join(', '));
  return { ...model, alias: name, effort: e };
}
export function allowed(cfg: Config, login: string, permission: string, action: Verb) {
  return (
    (!cfg.onlyListed && ['write', 'maintain', 'admin'].includes(permission)) ||
    cfg.allow.includes(login.toLowerCase()) ||
    (['help', 'status', 'ask', 'plan'].includes(action) && cfg.read.includes(login.toLowerCase()))
  );
}
export const riskSecret = (s: string) =>
  /-----BEGIN [^-\n]*(?:PRIVATE KEY|OPENSSH PRIVATE KEY)-----|\b(?:gh[pousr]_[A-Za-z0-9]{28,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[A-Z0-9]{16}|sk-(?:proj-)?[a-zA-Z0-9_-]{32,})\b/.test(
    s,
  );
export const safeText = (s: string) => (riskSecret(s) ? '[sensitive text withheld]' : redact(s));
export const redact = (s: string) =>
  s
    .replace(
      /(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{24,}|sk-[a-zA-Z0-9_-]{18,}|AKIA[A-Z0-9]{16})/g,
      '[redacted]',
    )
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
