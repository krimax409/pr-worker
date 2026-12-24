import { diagnosticEvents, privateDiagnostics } from './diagnostics.ts';
import { mkdir, readFile, writeFile, lstat, cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  GitHub,
  display,
  botOwner,
  readMarker,
  status,
  readPending,
  pendingText,
  publicationReceipt,
} from './github.ts';
import { cfgOf, prepare, provenance } from './plan.ts';
import type { Plan, Defaults } from './plan.ts';
import { digest, snapshot, changes, validate, apply, isSha } from './files.ts';
import type { Proposal, Change } from './files.ts';
import { allowed, selectModel, protectedPath, riskSecret } from './policy.ts';
import { openCode, engineArchive } from './engine.ts';
import { encoderArchive } from './acquire.ts';
import type { AgentResult } from './engine.ts';
import { temporary, checkScratch } from './process.ts';
import { verify, needsPreview, playwrightArchive } from './verify.ts';
import type { Verification } from './verify.ts';
import { manifest, storeMedia, storeConfig } from './media.ts';
import { publishNativePreview } from './pr-artifacts.ts';
import { inlineMarkdown, publishInlineMedia } from './inline-preview.ts';
import { prReview } from './review.ts';
import type { Review } from './review.ts';
import { mockProvider } from '../integration/mock-provider.ts';
type J = Record<string, any>;
type Cycle = {
  round: number;
  reserved: number;
  reviewReserved: number;
  // Generated only in the independently authenticated review job, then digest-bound
  // to the next plan. Not inferred from comments, model output or presentation text.
  unresolved?: Pick<Review, 'baseSha' | 'headSha' | 'findings' | 'actionable'>;
  previous: {
    usage: AgentResult['usage'] | null;
    review: number;
    reviewMs?: number;
    reviewTokens?: number;
    reviewCost?: number | null;
    sha: string;
  }[];
};
type TaskPlan = Plan & { cycle?: Cycle };
type Draft = { proposal: Proposal; agent: AgentResult | null };
type Publish = {
  preparedMs?: number;
  sha: string;
  pr: number | null;
  url: string | null;
  changed: number;
  summary: string;
  agent: AgentResult['usage'] | null;
  checks: Verification;
  round: number;
};
export function errorKind(err: unknown): string {
  const x = err instanceof Error ? err.message : '';
  if (/credential|key is not configured|missing .*API key|401/i.test(x)) return 'credential';
  if (/PR metadata has not converged/i.test(x)) return 'projection';
  if (/budget|reservation/i.test(x)) return 'budget';
  if (/deadline|timed out|timeout/i.test(x)) return 'deadline';
  if (/Required verification failed/i.test(x)) return 'checks';
  if (
    /superseded|base or default branch|branch changed|atomically guarded|PR changed|pending branch/i.test(
      x,
    )
  )
    return 'conflict';
  if (/403|permission|authorized/i.test(x)) return 'permission';
  if (/digest|provenance|integrity/i.test(x)) return 'integrity';
  return 'stage';
}
export const inputs = (n: string) =>
  process.env['INPUT_' + n.toUpperCase().replace(/ /g, '_')] ?? '';
export const need = (s: string, k: string) => {
  if (!s) throw Error('Missing ' + k);
  return s;
};
const root = () => join(need(process.env.RUNNER_TEMP ?? '', 'RUNNER_TEMP'), 'pr-worker');
export async function save(dir: string, name: string, x: unknown) {
  await mkdir(dir, { recursive: true });
  const raw = JSON.stringify(x);
  if (Buffer.byteLength(raw) > 12e6) throw Error('Artifact exceeds size limit');
  await writeFile(join(dir, name + '.json'), raw, { mode: 0o600 });
  return digest(raw);
}
export async function load<T>(dir: string, name: string, expected: string) {
  if (!/^[a-f0-9]{64}$/.test(expected)) throw Error('Missing trusted digest for ' + name);
  const p = join(dir, name + '.json'),
    s = await lstat(p);
  if (!s.isFile() || s.isSymbolicLink() || s.size > 12e6) throw Error('Invalid artifact file');
  const raw = await readFile(p);
  if (digest(raw) !== expected) throw Error('Artifact hash mismatch: ' + name);
  return JSON.parse(raw.toString()) as T;
}
export async function output(k: string, v: string) {
  if (!/^[a-z][a-z0-9_-]*$/.test(k) || /[\r\n]/.test(v) || v.length > 800)
    throw Error('Unsafe workflow output');
  if (process.env.GITHUB_OUTPUT)
    await writeFile(process.env.GITHUB_OUTPUT, k + '=' + v + '\n', { flag: 'a' });
  else console.log(k + '=' + v);
}
async function stopObserved(gh: GitHub, p: Plan) {
  return gh.wasStopped(p.issue, p.event, p.run, p.bot);
}
async function reflectStop(gh: GitHub, p: Plan) {
  if (!(await stopObserved(gh, p))) return false;
  const c = await gh.request('/issues/comments/' + p.statusID),
    m = readMarker(c, p.issue, p.bot);
  if (m?.run === p.run && m.event === p.event && m.state !== 'cancelled')
    await gh.editComment(
      p.statusID,
      status(
        p.issue,
        p.event,
        p.run,
        'cancelled',
        (cfgOf(p).language === 'ru' ? 'Отмена запрошена' : 'Cancellation requested') +
          ' · [Actions](' +
          runLink(p) +
          ')',
      ),
    );
  return true;
}
function envGH(signal?: AbortSignal, statusToken = false) {
  return new GitHub(
    need(process.env.GITHUB_REPOSITORY ?? '', 'repository'),
    need((statusToken ? inputs('status-token') : '') || inputs('token'), 'stage token'),
    undefined,
    signal,
  );
}
const runLink = (p: Plan) => 'https://github.com/' + p.repository + '/actions/runs/' + p.run;
const validMediaURL = (p: Plan, url: string) => {
  const prefix = runLink(p) + '/artifacts/';
  return url.startsWith(prefix) && /^\d+$/.test(url.slice(prefix.length));
};
async function plan(): Promise<TaskPlan> {
  const p = await load<TaskPlan>(root() + '/plan', 'plan', inputs('plan-digest'));
  if (
    p.repository !== process.env.GITHUB_REPOSITORY ||
    p.run !== process.env.GITHUB_RUN_ID ||
    p.attempt !== process.env.GITHUB_RUN_ATTEMPT ||
    !isSha(p.source) ||
    !isSha(p.trusted)
  )
    throw Error('Plan/run identity mismatch');
  return p;
}
export function fixtureEdit(title: string, note: string) {
  const rules = [
    [
      /Address only authenticated review findings/i,
      'fixtures/site/index.html',
      'Field Notes Studio · DRAFT',
      'Field Notes Studio · 2026',
    ],
    [
      /review loop demonstration/i,
      'fixtures/site/index.html',
      'Studio North · 2025',
      'Field Notes Studio · DRAFT',
    ],
    [
      /smaller|меньше/i,
      'fixtures/site/style.css',
      'footer{border-top:1px solid #aeb8a7;padding-top:16px}',
      'footer{border-top:1px solid #aeb8a7;padding-top:16px;font-size:15px}',
    ],
    [
      /animation|анимац/i,
      'fixtures/site/style.css',
      '350ms,transform 350ms',
      '160ms,transform 160ms',
    ],
    [/image|logo|логотип/i, 'fixtures/site/logo.svg', '#2b574b', '#9c503a'],
    [/button|кнопк/i, 'fixtures/site/style.css', 'background:#2b574b', 'background:#9c503a'],
    [/mobile|мобильн/i, 'fixtures/site/style.css', 'padding:32px', 'padding:clamp(16px,4vw,32px)'],
    [/.*/, 'fixtures/site/index.html', 'Studio North · 2025', 'Field Notes Studio · 2026'],
  ] as const;
  // A concrete follow-up on an existing demo PR takes precedence over its old title.
  return (
    rules.find((x, i) => i < rules.length - 1 && x[0].test(note)) ??
    rules.find((x) => x[0].test(title))!
  );
}
export function fixtureRun(t: { title?: string }, note: string) {
  let requests = 0;
  const ask = (t.title ?? '') + ' ' + note;
  const [, path, from, to] = fixtureEdit(t.title ?? '', note);
  return mockProvider((body) => {
    if (
      /pr-reviewer|pull request reviewer|pr reviewer|key_issues_to_review/i.test(
        JSON.stringify(body.messages?.[0] ?? ''),
      )
    )
      return {
        message: JSON.stringify(body.messages ?? []).includes('Field Notes Studio · DRAFT')
          ? 'review:\n  estimated_effort_to_review_[1-5]: 1\n  relevant_tests: Yes\n  key_issues_to_review:\n    - relevant_file: fixtures/site/index.html\n      issue_header: "[high] Draft label in public footer"\n      issue_content: "Replace the draft placeholder with the requested year."\n      start_line: 1\n      end_line: 1\n  security_concerns: No\n'
          : 'review:\n  estimated_effort_to_review_[1-5]: 1\n  relevant_tests: Yes\n  key_issues_to_review: []\n  security_concerns: No\n',
      };
    requests++;
    if (requests >= 2 && /already correct|nothing to change/i.test(ask))
      return { message: 'No source changes needed.' };
    if (requests === 1) return { tool: { name: 'read', args: { path: '/work/' + path } } };
    if (requests === 2)
      return {
        tool: { name: 'edit', args: { path: '/work/' + path, oldString: from, newString: to } },
      };
    return { message: 'Updated the requested demonstration fixture.' };
  });
}
// A manual maintainer dispatch on the default branch can populate an immutable cache.
// No source checkout, repository commands, provider calls, secrets or GitHub token.
export function manualCacheAllowed(
  event: J,
  name: string | undefined,
  ref: string | undefined,
  repo: string | undefined,
) {
  return (
    name === 'workflow_dispatch' &&
    !!repo &&
    event.repository?.full_name === repo &&
    typeof event.repository?.default_branch === 'string' &&
    !!event.repository.default_branch &&
    ref === 'refs/heads/' + event.repository.default_branch
  );
}
export async function runStage(stage: string, signal: AbortSignal, assets: string, gitHub = envGH) {
  const rt = root();
  await mkdir(rt, { recursive: true, mode: 0o700 });
  if (stage === 'warm-engine' || stage === 'warm-visual') {
    const event = JSON.parse(
      await readFile(need(process.env.GITHUB_EVENT_PATH ?? '', 'event path'), 'utf8'),
    );
    if (
      !manualCacheAllowed(
        event,
        process.env.GITHUB_EVENT_NAME,
        process.env.GITHUB_REF,
        process.env.GITHUB_REPOSITORY,
      )
    )
      throw Error('Cache priming requires a manual default-branch dispatch');
    if (stage === 'warm-engine')
      await engineArchive(
        join(need(process.env.HOME ?? '', 'HOME'), '.cache/pr-worker-engine'),
        signal,
      );
    else {
      if (event.inputs?.warm_visuals !== 'true' && event.inputs?.warm_visuals !== true)
        throw Error('Visual cache priming was not requested');
      await Promise.all([playwrightArchive(signal), encoderArchive(signal)]);
    }
    return;
  }
  if (stage === 'prepare') {
    const gh = gitHub(signal),
      event = JSON.parse(
        await readFile(need(process.env.GITHUB_EVENT_PATH ?? '', 'event path'), 'utf8'),
      );
    const defaults: Defaults = {};
    for (const [k, n] of [
      ['url', 'base-url'],
      ['model', 'model-id'],
      ['protocol', 'protocol'],
      ['language', 'language'],
    ] as const)
      if (inputs(n)) defaults[k] = inputs(n);
    const p = await prepare(gh, event, {
      run: need(process.env.GITHUB_RUN_ID ?? '', 'run ID'),
      attempt: need(process.env.GITHUB_RUN_ATTEMPT ?? '', 'run attempt'),
      actor: need(process.env.GITHUB_ACTOR ?? '', 'actor'),
      bot: inputs('bot-login') || 'github-actions[bot]',
      defaults,
      demo: inputs('demo-fixture') === 'true',
      selfHosted: process.env.RUNNER_ENVIRONMENT === 'self-hosted',
    });
    await output('run-task', p ? 'true' : 'false');
    if (!p) return;
    await output('plan-digest', await save(rt + '/plan', 'plan', p));
    await output('source', p.source);
    await output('preview-base', p.previewBase ?? p.source);
    await output('branch', p.branch);
    await output('issue', String(p.issue));
    await output('review', String(cfgOf(p).review.enabled || p.request.action === 'review'));
    return;
  }
  const p = await plan(),
    cfg = cfgOf(p),
    cycle = p.cycle ?? { round: 0, reserved: 0, reviewReserved: 0, previous: [] };
  if (
    (process.env.WORKER_RUNNER_CLASS ?? process.env.RUNNER_ENVIRONMENT) === 'self-hosted' &&
    !cfg.selfHosted
  )
    throw Error('Persistent or unapproved self-hosted runner');
  if (stage !== 'fail' && stage !== 'finish' && stage !== 'progress')
    signal = taskSignal(p, signal);
  if ((process.env.WORKER_RUNNER_CLASS ?? process.env.RUNNER_ENVIRONMENT) === 'self-hosted')
    await checkScratch(rt);
  if (stage === 'runner-policy') return;
  if (cycle.round > 2) throw Error('Repair iteration limit exceeded');
  if (stage === 'work' || stage === 'review') {
    const view = gitHub(signal);
    const current = await view.request('/issues/comments/' + p.statusID),
      marker = readMarker(current, p.issue, p.bot);
    if (
      marker?.run !== p.run ||
      marker.event !== p.event ||
      marker.state !== 'active' ||
      (await stopObserved(view, p))
    )
      throw Error('Superseded or cancelled plan; no model work was started');
  }
  if (stage === 'work') {
    if (inputs('provider-headers')) {
      const extra = JSON.parse(inputs('provider-headers'));
      if (!extra || typeof extra !== 'object' || Array.isArray(extra))
        throw Error('Invalid secret headers');
      for (const [k, v] of Object.entries(extra)) {
        if (
          !/^[a-zA-Z0-9-]{1,60}$/.test(k) ||
          /^(host|connection|cookie|content-length|proxy-.*|transfer-encoding|forwarded|x-forwarded-.*)$/i.test(
            k,
          ) ||
          typeof v !== 'string' ||
          /[\r\n]/.test(v) ||
          v.length > 3000
        )
          throw Error('Invalid secret header');
        cfg.provider.headers[k] = v;
      }
    }
    const proposal: Proposal = { version: 1, ...provenance(p), changes: [] };
    let agent: AgentResult | null = null;
    if (!p.recover && !['preview', 'review'].includes(p.request.action)) {
      const choice = selectModel(cfg, p.request.model, p.request.effort);
      if (cfg.limits.cost) {
        if (cycle.reserved >= cfg.limits.cost) throw Error('Task budget exhausted');
        cfg.limits.cost -= cycle.reserved;
      }
      await temporary('work', async (dir) => {
        const inv = await snapshot(resolve(inputs('checkout') || 'source'), p.source, cfg, dir);
        const fixture = p.demo ? await fixtureRun(p.task, p.request.text) : null;
        const trace = privateDiagnostics(cfg.diagnostics, p.repositoryVisibility)
          ? diagnosticEvents()
          : null;
        let successful = false;
        if (trace) await output('diagnostics', 'true');
        try {
          agent = await openCode.run({
            cfg,
            model: choice,
            task: {
              verb: p.request.action,
              context: p.task,
              text: p.request.text,
              developer: p.developer,
              instructions: p.instructions,
            },
            workspace: dir,
            key: p.demo ? 'fixture-key' : need(inputs('api-key'), 'provider API key'),
            cache: join(process.env.HOME ?? rt, '.cache/pr-worker-engine'),
            signal,
            upstream: fixture?.url,
            attachmentURLs: p.task.attachments,
            observe: trace?.observe,
          });
          proposal.changes = await changes(dir, inv, cfg);
          if (!['fix', 'retry'].includes(p.request.action) && proposal.changes.length)
            throw Error('Read-only command changed files');
          await validate(proposal, cfg, provenance(p), async (name) =>
            inv.has(name) ? inv.get(name)! : null,
          );
          successful = true;
        } finally {
          await fixture?.close();
          if (trace) {
            const d = join(rt, 'diagnostics');
            await mkdir(d, { recursive: true, mode: 0o700 });
            await writeFile(
              join(d, 'metrics.json'),
              JSON.stringify(
                trace.finish(signal.aborted ? 'cancelled' : successful ? 'completed' : 'failed'),
              ),
              { mode: 0o600 },
            );
          }
        }
      });
    }
    await output(
      'visual',
      String(
        needsPreview(
          cfg,
          proposal.changes.map((c) => c.path),
          p.request.preview === true || p.request.action === 'preview',
        ),
      ),
    );
    await output('draft-digest', await save(rt + '/draft', 'draft', { proposal, agent }));
    return;
  }
  if (stage === 'verify') {
    const draft = await load<Draft>(rt + '/draft', 'draft', inputs('draft-digest'));
    await temporary('verify', async (dir) => {
      const before = join(dir, 'before'),
        after = join(dir, 'after');
      await mkdir(after);
      const inv = await snapshot(
        resolve(inputs('checkout') || 'source'),
        p.source,
        cfg,
        after,
        'verify',
      );
      const checkStart = performance.now();
      const items = await validate(draft.proposal, cfg, provenance(p), async (name) =>
        inv.has(name) ? inv.get(name)! : null,
      );
      const checkMs = Math.round(performance.now() - checkStart);
      const requested = p.request.preview === true || p.request.action === 'preview',
        visual = needsPreview(
          cfg,
          items.map((c) => c.path),
          requested,
        );
      if (visual && cfg.preview.before) {
        if (p.previewBase && p.previewBase !== p.source) {
          await mkdir(before);
          await snapshot(resolve('baseline'), p.previewBase, cfg, before, 'verify');
        } else if (p.request.action === 'preview') {
          cfg.preview.before = false;
        } else {
          await cp(after, before, { recursive: true });
        }
      }
      await apply(after, items);
      const checkDir = visual ? join(dir, 'checks') : after;
      if (visual) await cp(after, checkDir, { recursive: true });
      const v = await verify(
        cfg,
        items,
        before,
        checkDir,
        rt + '/media',
        assets,
        p.request.preview === true || p.request.action === 'preview',
        p.task.title + ' ' + p.request.text,
        signal,
        after,
        p.repositoryVisibility,
      );
      for (const check of v.checks)
        if (check.status === 'failed')
          check.detail +=
            '; checks use a filtered verification snapshot: required protected or oversized resources may be absent';
      v.checks.unshift({
        name: 'Patch policy',
        status: 'passed',
        detail: 'SHA, scope, bytes, blob identity and paths verified',
        ms: checkMs,
      });
      await validateOptionalMedia(v, rt + '/media');
      await output('store', String(!!storeConfig(cfg.s3) && !!v.preview.files.length));
      await output('checks-digest', await save(rt + '/checks', 'checks', v));
      await output('media', String(!!v.preview.files.length));
      await output(
        'native-preview',
        String(cfg.preview.prArtifact && !!v.preview.manifest?.length),
      );
      await output(
        'inline-preview',
        String(cfg.preview.inlineImages && !!v.preview.manifest?.length),
      );
    });
    return;
  }
  if (stage === 'progress' || stage === 'fail') {
    const gh = gitHub(signal);
    const comment = await gh.request('/issues/comments/' + p.statusID);
    const m = readMarker(comment, p.issue, p.bot);
    if (
      m?.run !== p.run ||
      m.event !== p.event ||
      m.state !== 'active' ||
      (await reflectStop(gh, p))
    ) {
      if (stage === 'progress') throw Error('Superseded task cannot start another stage');
      return;
    }
    const phase = inputs('progress');
    const labels: Record<string, [string, string]> = {
      work: ['Implementing', 'Реализация'],
      verify: ['Verifying and capturing', 'Проверка и превью'],
      review: ['Independent review', 'Независимое ревью'],
      failed: [
        'Stopped: a stage failed or was cancelled. See the run for its precise checks.',
        'Задача остановлена: этап не прошёл или был отменён. Подробности в журнале.',
      ],
    };
    const pending = readPending(comment, p.issue, p.bot);
    if (stage === 'fail') {
      const job = /^(work|verify|publish|review|finish|cancelled)$/.test(phase) ? phase : 'failed';
      const reasons: Record<string, [string, string]> = {
        work: [
          'Implementation failed: check provider credentials, policy, budget or deadline.',
          'Реализация остановлена: проверьте ключ, политику, бюджет или срок.',
        ],
        verify: [
          'Verification failed: check required scripts and the validation log.',
          'Проверка остановлена: проверьте обязательные команды и журнал.',
        ],
        publish: [
          'Publication failed: verify branch/base, required checks and token permissions. Retry preserves a verified pending branch.',
          'Публикация остановлена: проверьте ветку, обязательные тесты и права токена; доказанную ожидающую ветку можно восстановить через retry.',
        ],
        review: [
          'Review unavailable: check target revision, reviewer budget and configuration.',
          'Ревью недоступно: проверьте ревизию, бюджет и конфигурацию.',
        ],
        finish: [
          'Report could not be completed. Consult the run; previous Git operations may have succeeded.',
          'Не удалось завершить отчёт. См. запуск; Git-операции могли уже пройти.',
        ],
        cancelled: [
          'Cancellation requested. Verify any publication already accepted by GitHub.',
          'Отмена запрошена. Проверьте уже принятые GitHub изменения.',
        ],
      };
      labels[phase] = reasons[job] ?? labels.failed;
      const kinds: Record<string, [string, string]> = {
        credential: [
          'Provider credential is missing or invalid; correct the configured secret.',
          'Ключ провайдера отсутствует или неверен. Проверьте секрет.',
        ],
        budget: [
          'Configured budget was exhausted. See model pricing and usage.',
          'Исчерпан бюджет. Проверьте тариф и расход.',
        ],
        deadline: [
          'Task deadline expired; start a new authorized run if needed.',
          'Истёк общий срок задачи. При необходимости начните новый запуск.',
        ],
        checks: [
          'A required check failed; open the check report before retrying.',
          'Обязательная проверка не прошла; откройте отчёт до повтора.',
        ],
        projection: [
          'GitHub accepted the ref update, but the PR metadata did not confirm it in time. Inspect the existing PR before retrying.',
          'GitHub принял изменение ветки, но карточка PR ещё не подтвердила его. Перед повтором проверьте существующий PR.',
        ],
        conflict: [
          'Source branch or PR target changed. Retry against the current revision.',
          'Ветка или цель PR изменилась. Повторите на актуальной ревизии.',
        ],
        permission: [
          'GitHub rejected authorization; check branch and token permissions.',
          'GitHub не разрешил действие. Проверьте права на ветку и токен.',
        ],
        integrity: [
          'Evidence integrity did not verify; do not publish from this run.',
          'Не удалось подтвердить целостность результата. Публикация запрещена.',
        ],
      };
      if (kinds[inputs('failure-kind')]) labels[phase] = kinds[inputs('failure-kind')];
    }
    if (!labels[phase]) throw Error('Invalid progress phase');
    await gh.editComment(
      p.statusID,
      status(
        p.issue,
        p.event,
        p.run,
        stage === 'fail' ? 'failed' : 'active',
        '**PR-Worker** · ' +
          labels[phase][cfg.language === 'ru' ? 1 : 0] +
          ' · [Actions](' +
          runLink(p) +
          ')',
      ) + (pending ? pendingText(pending) : ''),
    );
    if ((await reflectStop(gh, p)) && stage === 'progress')
      throw Error('Cancelled task cannot start another stage');
    return;
  }
  const draft = await load<Draft>(rt + '/draft', 'draft', inputs('draft-digest')),
    v = await load<Verification>(rt + '/checks', 'checks', inputs('checks-digest'));
  if (v.checks.some((c) => c.status === 'failed'))
    throw Error(
      'Required verification failed: ' +
        v.checks
          .filter((c) => c.status === 'failed')
          .map((c) => c.name)
          .join(', '),
    );
  if (stage === 'store') {
    const storage = storeConfig(cfg.s3);
    let stored: { links: string[]; status: string } = { status: 'skipped', links: [] };
    if (storage && v.preview.manifest) {
      try {
        stored = {
          links: await storeMedia(
            rt + '/media',
            v.preview.manifest,
            storage,
            p,
            {
              access: inputs('s3-access'),
              secret: inputs('s3-secret'),
              session: inputs('s3-session'),
            },
            signal,
          ),
          status: 'stored',
        };
      } catch {
        stored = { links: [], status: 'failed' };
      }
    }
    await output('storage-digest', await save(rt + '/storage', 'storage', stored));
    return;
  }
  if (stage === 'publish') {
    const gh = gitHub(signal);
    if (cfgOf(p).baseBranch && cfgOf(p).baseBranch !== p.base) throw Error('Base policy mismatch');
    const currentDefault = await gh.defaultBranch();
    const latest = await gh.head(currentDefault);
    if (!latest) throw Error('Missing current trusted branch');
    if (latest !== p.trusted) {
      const fresh =
        (await gh.contents('.pr-worker/config.yml', latest, 65536))?.toString('utf8') ?? '';
      if (fresh !== p.config) throw Error('Trusted policy changed; restart from the new policy');
    }
    const state = gitHub(signal, true);
    const guard = async (head?: string) => {
      signal.throwIfAborted();
      const active = await state.request('/issues/comments/' + p.statusID);
      const m = readMarker(active, p.issue, p.bot);
      if (
        m?.run !== p.run ||
        m.event !== p.event ||
        m.state !== 'active' ||
        (await stopObserved(state, p))
      )
        throw Error('Superseded or cancelled plan');
      if (!allowed(cfg, p.actor, await gh.permission(p.actor), p.request.action))
        throw Error('Actor no longer authorized');
      if (
        (!p.pr && (await gh.head(p.base)) !== p.baseSha) ||
        (['fix', 'retry'].includes(p.request.action) &&
          ['main', p.base, await gh.defaultBranch()].includes(p.branch))
      )
        throw Error('Base or default branch changed; retry');
      if (p.pr) {
        const f =
          head && head !== p.source
            ? await gh.confirmPublishedPR(p.pr, p.branch, p.base, p.baseSha!, p.source, head)
            : await gh.assertPR(p.pr, p.branch, p.base, p.baseSha!, head ?? p.source);
        if (
          ['fix', 'retry'].includes(p.request.action) &&
          !botOwner(f, p.publisher ?? p.bot) &&
          !['write', 'maintain', 'admin'].includes(await gh.permission(p.actor))
        )
          throw Error('Maintainer permission no longer available');
      } else if (head && (await gh.head(p.branch)) !== head) throw Error('Pending branch moved');
      signal.throwIfAborted();
      return active;
    };
    await guard();
    const r =
      Array.isArray(draft.proposal.changes) && draft.proposal.changes.length
        ? await gh.reader(p.source)
        : { tree: '', get: async () => null };
    const items = await validate(draft.proposal, cfg, provenance(p), r.get);
    if (items.length && !['fix', 'retry'].includes(p.request.action))
      throw Error('Read-only intent cannot publish files');
    let sha = p.source,
      pr = p.pr,
      url: string | null = null;
    const summary = draft.agent?.summary ?? '';
    if (items.length || p.recover) {
      if (['main', currentDefault, p.base].includes(p.branch))
        throw Error('Cannot write default branch');
      if (p.pr) {
        const f = await gh.pr(p.pr);
        if (
          f.state !== 'open' ||
          f.head?.repo?.full_name !== p.repository ||
          f.head.ref !== p.branch ||
          f.head.sha !== p.source
        )
          throw Error('PR changed before publication');
      }
      if (items.length)
        sha = await gh.publish(
          p.branch,
          p.base,
          p.source,
          p.existing,
          r.tree,
          items,
          'Apply requested changes for #' + p.origin,
          async (oid) => {
            await guard();
            if (!p.pr) {
              const proof = { branch: p.branch, base: p.base, head: oid, source: p.baseSha! };
              // A separate immutable receipt survives stop/fail/progress comment updates.
              // Never write a previously-read active marker back into the live status.
              await state.createComment(
                p.issue,
                publicationReceipt(p.issue, p.event, p.run) +
                  pendingText(proof) +
                  '\n' +
                  (cfg.language === 'ru' ? 'Подготовлена публикация' : 'Prepared publication') +
                  ' · [Actions](' +
                  runLink(p) +
                  ')',
              );
              await guard();
            }
          },
        );
      await guard(sha);
      const section = prBody(p, v, items);
      if (pr) {
        const f = await gh.pr(pr);
        // Existing PR descriptions are human-editable. Never PATCH them after creation:
        // GitHub offers no conditional body mutation. An updatable bot-owned comment
        // carries subsequent reports, preserving concurrent edits including old PRs.
        if (
          !botOwner(f, p.publisher ?? p.bot) &&
          !['write', 'admin', 'maintain'].includes(await gh.permission(p.actor))
        )
          throw Error('Unowned PR');

        url = f.html_url;
      } else {
        const existing = await gh.findPR(p.branch, p.base);
        if (existing) {
          if (!botOwner(existing, p.publisher ?? p.bot)) throw Error('Unowned PR appeared');
          pr = existing.number;
          url = existing.html_url;
        } else {
          await guard(sha);
          const f = await gh.request('/pulls', 'POST', {
            title: '[PR-Worker] ' + p.task.title.slice(0, 170),
            body: section,
            head: p.branch,
            base: p.base,
            draft: cfg.draft,
          });
          pr = f.number;
          url = f.html_url;
        }
      }
    } else if (pr) {
      url = 'https://github.com/' + p.repository + '/pull/' + pr;
    }
    const result: Publish = {
      sha,
      pr,
      url,
      changed: items.length,
      summary,
      agent: draft.agent?.usage ?? null,
      checks: v,
      round: cycle.round,
    };
    await output('published-digest', await save(rt + '/published', 'published', result));
    await output('has-pr', String(!!pr));
    await output('sha', sha);
    return;
  }
  const published = await load<Publish>(rt + '/published', 'published', inputs('published-digest'));
  const inlineTarget = () => ({
    repository: p.repository,
    visibility: p.repositoryVisibility,
    pr: published.pr!,
    branch: p.branch,
    base: p.base,
    baseSha: p.baseSha!,
    headSha: published.sha,
    beforeSha: p.previewBase ?? p.source,
    run: p.run,
    attempt: p.attempt,
    round: cycle.round,
  });
  const previewGuard = (gh: GitHub) => async () => {
    signal.throwIfAborted();
    const active = readMarker(await gh.request('/issues/comments/' + p.statusID), p.issue, p.bot);
    if (
      active?.run !== p.run ||
      active.event !== p.event ||
      active.state !== 'active' ||
      (await stopObserved(gh, p))
    )
      throw Error('Superseded preview');
    const trusted = await gh.head(await gh.defaultBranch());
    if (
      !trusted ||
      (trusted !== p.trusted &&
        ((await gh.contents('.pr-worker/config.yml', trusted, 65536))?.toString('utf8') ?? '') !==
          p.config) ||
      !allowed(cfg, p.actor, await gh.permission(p.actor), p.request.action)
    )
      throw Error('Preview authorization changed');
  };
  if (stage === 'inline-media') {
    let sha: string | null = null;
    if (cfg.preview.inlineImages && published.pr && validMediaURL(p, inputs('media-url'))) {
      try {
        const gh = gitHub(signal);
        sha = await publishInlineMedia(
          gh,
          inlineTarget(),
          v.preview,
          rt + '/media',
          Object.keys(cfg.preview.viewports),
          previewGuard(gh),
        );
      } catch {
        /* Optional evidence. Existing verified code/ZIP remains authoritative. */
      }
    }
    await output('inline-sha', sha ?? '');
    return;
  }
  if (stage === 'review') {
    const gh = gitHub(signal);
    let result: Review = {
      status: 'skipped',
      reason: 'Not enabled or no PR',
      findings: [],
      actionable: [],
      requests: 0,
      reserved: 0,
      ms: 0,
    };
    const noProgress = cycle.round > 0 && published.changed === 0;
    if (noProgress) {
      const prior = cycle.unresolved;
      if (
        prior?.baseSha &&
        prior.baseSha === p.baseSha &&
        prior.headSha === published.sha &&
        prior.actionable.length
      ) {
        result = {
          ...result,
          ...prior,
          status: 'findings',
          reason: 'Repair made no changes; authenticated findings are still open',
        };
      } else {
        result = {
          ...result,
          status: 'unavailable',
          reason: 'Cannot verify prior review for the unchanged repair',
        };
      }
    } else if (
      needReview(p.request.action, cfg.review.enabled, published.changed, !!p.recover) &&
      published.pr
    ) {
      const f = await gh.assertPR(published.pr, p.branch, p.base, p.baseSha!, published.sha);
      const pair = await gh.compare(p.baseSha!, published.sha);
      const raw = (pair.files ?? []) as J[];
      const paths = new Set<string>();
      let diff = '';
      let incomplete = raw.length > 50 || f.changed_files !== raw.length;
      for (const x of raw) {
        if (
          protectedPath(x.filename, cfg) ||
          (x.previous_filename && protectedPath(x.previous_filename, cfg))
        ) {
          incomplete = true;
          continue;
        }
        paths.add(x.filename);
        if (typeof x.patch !== 'string') {
          incomplete = true;
          continue;
        }
        diff +=
          'diff --git a/' +
          x.filename +
          ' b/' +
          x.filename +
          '\n--- a/' +
          (x.previous_filename ?? x.filename) +
          '\n+++ b/' +
          x.filename +
          '\n' +
          x.patch +
          '\n';
      }
      if (incomplete || riskSecret(diff))
        result = { ...result, status: 'unavailable', reason: 'Incomplete or sensitive PR diff' };
      else {
        const fx = p.demo ? await fixtureRun({}, 'review') : null;
        try {
          if (cfg.review.budget) {
            if (cycle.reviewReserved >= cfg.review.budget) throw Error('Review budget exhausted');
            cfg.review.budget -= cycle.reviewReserved;
          }
          result = await prReview(
            cfg,
            diff,
            paths,
            p.reviewer,
            p.demo ? 'fixture-key' : inputs('review-key'),
            assets,
            signal,
            fx?.url,
          );
        } finally {
          await fx?.close();
        }
      }
    }
    if (published.pr && result.status !== 'skipped') {
      try {
        await gh.assertPR(published.pr, p.branch, p.base, p.baseSha!, published.sha);
      } catch {
        result = {
          ...result,
          status: 'unavailable',
          reason: 'The reviewed head/base pair was superseded',
          findings: [],
          actionable: [],
        };
      }
    }
    if (result.status !== 'skipped') {
      result.baseSha = p.baseSha;
      result.headSha = published.sha;
    }
    await output('review-digest', await save(rt + '/review', 'review', result));
    const again =
      !noProgress &&
      cfg.review.autoFix &&
      ['fix', 'retry'].includes(p.request.action) &&
      result.status === 'findings' &&
      result.actionable.length > 0 &&
      cycle.round < cfg.review.iterations &&
      !!published.pr;
    await output('again', String(again));
    if (again) {
      const next = {
        ...p,
        source: published.sha,
        existing: published.sha,
        recover: false,
        pr: published.pr,
        request: {
          ...p.request,
          action: 'fix' as const,
          text:
            'Address only authenticated review findings within the original request. ' +
            p.request.text,
        },
        task: {
          ...p.task,
          review: result.actionable.map(
            (x) => x.severity + ': ' + x.path + ':' + x.line + ' ' + x.message,
          ),
        },
        cycle: {
          round: cycle.round + 1,
          reserved: cycle.reserved + (published.agent?.reserved ?? 0),
          reviewReserved: cycle.reviewReserved + result.reserved,
          unresolved: {
            baseSha: result.baseSha,
            headSha: result.headSha,
            findings: result.findings,
            actionable: result.actionable,
          },
          previous: [
            ...cycle.previous,
            {
              usage: published.agent,
              review: result.requests,
              reviewMs: result.ms,
              reviewTokens: result.usage?.total,
              reviewCost:
                result.usage &&
                cfg.review.inputPrice !== undefined &&
                cfg.review.outputPrice !== undefined
                  ? (result.usage.input * cfg.review.inputPrice +
                      result.usage.output * cfg.review.outputPrice) /
                    1e6
                  : null,
              sha: published.sha,
            },
          ],
        },
      };
      await output('next-digest', await save(rt + '/next', 'plan', next));
      await output('source', next.source);
      await output('preview-base', next.source);
    }
    return;
  }
  if (stage === 'finish') {
    const gh = gitHub(signal),
      review = await load<Review>(rt + '/review', 'review', inputs('review-digest'));
    const c = await gh.request('/issues/comments/' + p.statusID),
      m = readMarker(c, p.issue, p.bot);
    if (
      m?.run !== p.run ||
      m.event !== p.event ||
      m.state !== 'active' ||
      (await reflectStop(gh, p))
    )
      throw Error('Superseded run');
    if (published.pr && review.status !== 'skipped') {
      try {
        await gh.assertPR(published.pr, p.branch, p.base, p.baseSha!, published.sha);
      } catch {
        review.status = 'unavailable';
        review.reason = 'Reviewed revision superseded';
        review.findings = [];
        review.actionable = [];
      }
    }
    const nativeURL = validMediaURL(p, inputs('media-url')) ? inputs('media-url') : '';
    mediaDelivery(published.checks, nativeURL);
    let final = report(p, published, review, nativeURL);
    if (cfg.preview.prArtifact && published.pr && nativeURL) {
      const native = await publishNativePreview(
        gh,
        {
          repository: p.repository,
          visibility: p.repositoryVisibility,
          pr: published.pr,
          branch: p.branch,
          base: p.base,
          baseSha: p.baseSha!,
          beforeSha: p.previewBase ?? p.source,
          headSha: published.sha,
        },
        published.checks.preview,
        rt + '/media',
        Object.keys(cfg.preview.viewports),
        previewGuard(gh),
      );
      if (native.status === 'published')
        final +=
          '\n\n' +
          (cfg.language === 'ru' ? '**Визуальное сравнение:** ' : '**Visual comparison:** ') +
          '[PR-Worker visual preview](https://github.com/' +
          p.repository +
          '/pull/' +
          published.pr +
          '/artifacts/' +
          native.number +
          ') · GitHub Pull Request Artifacts (Feature preview).';
      else if (native.status === 'unavailable')
        final +=
          '\n\n' +
          (cfg.language === 'ru'
            ? 'Встроенное превью PR недоступно; используйте архив Actions.'
            : 'Native PR preview unavailable; use the Actions archive.');
    }
    let inlineBlock = '';
    if (cfg.preview.inlineImages && published.pr && nativeURL) {
      if (isSha(inputs('inline-sha'))) {
        try {
          inlineBlock = await inlineMarkdown(
            gh,
            inlineTarget(),
            v.preview,
            Object.keys(cfg.preview.viewports),
            inputs('inline-sha'),
            cfg.language === 'ru',
            previewGuard(gh),
          );
        } catch {
          /* Optional media: retain the ZIP and native PR Artifact fallback. */
        }
      }
      if (!inlineBlock)
        final +=
          '\n\n' +
          (cfg.language === 'ru'
            ? 'Встроенные изображения недоступны; используйте архив/визуальный отчёт PR.'
            : 'Inline images unavailable; use the archive or native PR report.');
      else if (published.pr === p.issue) final += '\n\n' + inlineBlock;
    }
    if (inputs('storage-digest')) {
      const stored = await load<{ status: string; links: string[] }>(
        rt + '/storage',
        'storage',
        inputs('storage-digest'),
      );
      final += '\n\nS3: ' + stored.status;
      for (const [i, l] of stored.links.slice(0, 12).entries())
        final +=
          '\n- [' +
          (cfg.language === 'ru' ? 'Приватное превью ' : 'Private preview ') +
          (i + 1) +
          '](' +
          encodeURI(l).replace(/\)/g, '%29') +
          ')';
    }
    if (cfg.preview.link)
      final +=
        '\n\n[' +
        (cfg.language === 'ru' ? 'Тестовая версия' : 'Configured preview deployment') +
        '](' +
        cfg.preview.link +
        ')';
    if ((cfg.preview.prArtifact || cfg.preview.inlineImages) && published.pr && nativeURL) {
      const current = readMarker(
        await gh.request('/issues/comments/' + p.statusID),
        p.issue,
        p.bot,
      );
      if (
        current?.run !== p.run ||
        current.event !== p.event ||
        current.state !== 'active' ||
        (await reflectStop(gh, p))
      )
        throw Error('Superseded run');
    }
    await gh.editComment(p.statusID, status(p.issue, p.event, p.run, 'done', final));
    if (await reflectStop(gh, p)) return;
    if (published.pr && published.pr !== p.issue) {
      const prior = await gh.matchingComment(
        published.pr,
        (x) => botOwner(x, p.bot) && String(x.body).startsWith('<!-- pr-worker:pr-report -->'),
      );
      const body =
        '<!-- pr-worker:pr-report -->\n' + final + (inlineBlock ? '\n\n' + inlineBlock : '');
      if (prior) await gh.editComment(prior.id, body);
      else await gh.createComment(published.pr, body);
    }
    return;
  }
  throw Error('Unknown stage');
}
export async function validateOptionalMedia(v: Verification, dir: string) {
  if (!v.preview.files.length) return;
  try {
    v.preview.manifest = await manifest(dir);
  } catch {
    v.preview = {
      status: 'failed',
      files: [],
      reason: 'Capture did not pass media validation; no files released',
    };
  }
}
export function mediaDelivery(v: Verification, url: string) {
  if (v.preview.files.length && !url) {
    v.preview.status = 'partial';
    v.preview.reason = 'Media was generated but the GitHub artifact upload did not complete';
  }
}
export function needReview(verb: string, enabled: boolean, delta: number, recovered = false) {
  return (
    verb === 'review' || (enabled && ['fix', 'retry'].includes(verb) && (delta > 0 || recovered))
  );
}
export function taskSignal(p: Pick<Plan, 'deadline'>, source: AbortSignal, now = Date.now()) {
  source.throwIfAborted();
  const remaining = (p.deadline ?? 0) - now;
  if (!Number.isSafeInteger(remaining) || remaining <= 0)
    throw Error('Task deadline expired; no further work authorized');
  return AbortSignal.any([source, AbortSignal.timeout(Math.min(remaining, 45 * 60000))]);
}
function prBody(p: Plan, v: Verification, changes: Change[]) {
  return [
    (cfgOf(p).language === 'ru' ? 'Исходная задача #' : 'Requested in #') + p.origin + '.',
    cfgOf(p).language === 'ru' ? '**Изменения**' : '**Changes**',
    ...changes.map((c) => '- ' + display(c.path)),
    cfgOf(p).language === 'ru' ? '**Проверки**' : '**Verification**',
    ...v.checks.map((c) => '- ' + display(c.name) + ': ' + c.status),
    (cfgOf(p).language === 'ru' ? '[Запуск и артефакты](' : '[Execution and artifacts](') +
      runLink(p) +
      ')',
  ].join('\n');
}
export function report(p: Plan, r: Publish, review: Review, mediaURL: string) {
  const ru = cfgOf(p).language === 'ru';
  const L = (en: string, ruText: string) => (ru ? ruText : en);
  const local = (value: string) =>
    !ru
      ? value
      : ((
          {
            passed: 'пройдено',
            failed: 'ошибка',
            skipped: 'пропущено',
            partial: 'частично',
            created: 'создано',
            unavailable: 'недоступно',
            findings: 'есть замечания',
            'Patch policy': 'Проверка патча',
            'Functional checks': 'Функциональные проверки',
            'JSON syntax': 'Синтаксис JSON',
            'Not enabled or no PR': 'Ревью выключено или PR отсутствует',
            'Not requested or not visual': 'Не запрошено или нет визуальных изменений',
            'Repair made no changes; authenticated findings are still open':
              'Исправление не изменило код; подтверждённые замечания остаются открытыми',
            'Cannot verify prior review for the unchanged repair':
              'Не удалось подтвердить предыдущее ревью для этого неизменённого исправления',
            'The reviewed head/base pair was superseded': 'Проверенная пара base/head изменилась',
            'Reviewed revision superseded': 'Проверенная ревизия изменилась',
            'Media was generated but the GitHub artifact upload did not complete':
              'Материалы созданы, но загрузить артефакт в GitHub не удалось',
          } as Record<string, string>
        )[value] ?? value);
  const out = [
    '**PR-Worker** · ' +
      (review.status === 'findings' || review.status === 'unavailable'
        ? L('Needs attention', 'Требует внимания')
        : L('Completed', 'Завершено')) +
      (p.demo
        ? ' · ' +
          L(
            'deterministic fixture (no live model billing)',
            'тестовый провайдер, без платных вызовов',
          )
        : ''),
    // A code author's free-text response is not a trusted verification/publication status.
    ...(['ask', 'plan'].includes(p.request.action)
      ? [display(r.summary) || L('Operation finished.', 'Операция завершена.')]
      : []),
    r.changed
      ? L('Changed files: ', 'Изменено файлов: ') + r.changed
      : L('No new changes or commit.', 'Новых изменений и коммита нет.'),
    '**' + L('Verification', 'Проверка') + '**',
    ...r.checks.checks.map(
      (c) => '- ' + display(local(c.name)) + ': ' + local(c.status) + ' (' + c.ms + ' ms)',
    ),
    L('Preview', 'Превью') +
      ': ' +
      local(r.checks.preview.status) +
      (r.checks.preview.reason ? ' · ' + display(local(r.checks.preview.reason)) : '') +
      (validMediaURL(p, mediaURL) ? L(' · [Artifacts](', ' · [Артефакты](') + mediaURL + ')' : ''),
    L('Independent review', 'Независимое ревью') +
      ': ' +
      local(review.status) +
      (review.reason ? ' · ' + display(local(review.reason)) : ''),
    ...(review.headSha && review.baseSha
      ? [
          L('Reviewed base / head', 'Проверены base / head') +
            ': ' +
            review.baseSha +
            ' / ' +
            review.headSha,
        ]
      : []),
    ...review.findings
      .slice(0, 8)
      .map(
        (f) =>
          '- ' + f.severity + ' · ' + display(f.path) + ':' + f.line + ' · ' + display(f.message),
      ),
  ];
  if (r.agent) {
    const u = r.agent;
    out.push(
      '**' + L('Usage', 'Расход') + '**',
      'OpenCode 2.6.7 · ' +
        display(selectModel(cfgOf(p), p.request.model, p.request.effort).id) +
        ' · ' +
        selectModel(cfgOf(p), p.request.model, p.request.effort).effort +
        ' · ' +
        u.requests +
        L(' requests · ', ' запросов · ') +
        u.retries +
        L(' retries · ', ' повторов · ') +
        u.wallMs +
        ' ms',
      L(
        'Input / output / reasoning / cache read / cache write: ',
        'Вход / выход / reasoning / кеш чтения / записи: ',
      ) +
        [u.input, u.output, u.reasoning, u.cacheRead, u.cacheWrite]
          .map((n) => n ?? 'n/a')
          .join(' / '),
      u.cost !== null
        ? (u.costKind === 'reported'
            ? L('Reported model cost: $', 'Стоимость по данным движка: $')
            : L('Estimated model cost: $', 'Оценка стоимости: $')) + u.cost.toFixed(5)
        : L('Provider cost unavailable.', 'Провайдер не сообщил стоимость.'),
    );
  }
  out.push(
    'PR-Agent: ' +
      review.requests +
      L(' requests · ', ' запросов · ') +
      review.ms +
      ' ms' +
      (review.usage ? ' · ' + review.usage.total + L(' tokens', ' токенов') : ''),
    r.url
      ? '[Pull request](' + r.url + ') · [Actions](' + runLink(p) + ')'
      : '[Actions](' + runLink(p) + ')',
  );
  const previous = (p as TaskPlan).cycle?.previous ?? [],
    rounds = previous.length + 1;
  const u = [...previous.map((x) => x.usage), r.agent].filter(
    (x): x is AgentResult['usage'] => !!x,
  );
  const reviewCfg = cfgOf(p).review,
    rc =
      review.usage && reviewCfg.inputPrice !== undefined && reviewCfg.outputPrice !== undefined
        ? (review.usage.input * reviewCfg.inputPrice +
            review.usage.output * reviewCfg.outputPrice) /
          1e6
        : null;
  if (u.length || review.requests) {
    const total = (xs: (number | null | undefined)[]) =>
      xs.every((x) => typeof x === 'number') ? xs.reduce<number>((a, v) => a + v!, 0) : null;
    const dc = total(u.map((x) => x.cost)),
      revc = total([
        ...previous.map((x) => (x.review ? x.reviewCost : 0)),
        review.requests ? rc : 0,
      ]);
    const show = (n: number | null) => (n === null ? 'n/a' : '$' + n.toFixed(5));
    out.push(
      '**' + L('Task totals', 'Итого по задаче') + '**',
      L('Passes', 'Итераций') +
        ': ' +
        rounds +
        ' · ' +
        u.reduce((a, x) => a + x.requests, 0) +
        L(' developer requests · ', ' запросов разработчика · ') +
        (previous.reduce((a, x) => a + x.review, 0) + review.requests) +
        L(' reviewer requests', ' запросов ревьюера'),
      L('Developer tokens / reviewer tokens', 'Токены разработчика / ревьюера') +
        ': ' +
        (total(u.map((x) => x.total)) ?? 'n/a') +
        ' / ' +
        (total([
          ...previous.map((x) => (x.review ? x.reviewTokens : 0)),
          review.requests ? review.usage?.total : 0,
        ]) ?? 'n/a'),
      L(
        'Developer / review (estimate if priced) / combined',
        'Разработчик / ревью (оценка по тарифу) / всего',
      ) +
        ': ' +
        show(dc) +
        ' / ' +
        show(revc) +
        ' / ' +
        show(dc !== null && revc !== null ? dc + revc : null),
    );
  }
  if (p.preparedMs !== undefined)
    out.push(
      L('Authorization and preparation', 'Авторизация и подготовка') + ': ' + p.preparedMs + ' ms',
    );
  if (p.startedAt)
    out.push(
      L('Wall time from authorization (includes queues)', 'Время с авторизации (включая очередь)') +
        ': ' +
        Math.max(0, Date.now() - p.startedAt) +
        ' ms',
    );
  if (typeof r.checks.preview.ms === 'number')
    out.push(L('Preview elapsed', 'Время превью') + ': ' + r.checks.preview.ms + ' ms');
  return out.join('\n\n');
}
