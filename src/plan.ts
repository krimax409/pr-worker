import {
  GitHub,
  branchName,
  display,
  botOwner,
  readMarker,
  readPending,
  pendingText,
  stopReceipt,
  status,
} from './github.ts';
import {
  command,
  allowed,
  readConfig,
  selectModel,
  safeText,
  protectedPath,
  repositoryVisibility,
  riskSecret,
} from './policy.ts';
import type { CRequest, RepositoryVisibility } from './policy.ts';
import { isSha } from './files.ts';
type J = Record<string, any>;
export type Plan = {
  version: 1;
  repository: string;
  source: string;
  previewBase?: string;
  trusted: string;
  run: string;
  attempt: string;
  event: number;
  issue: number;
  origin: number;
  startedAt?: number;
  requestedAt?: number;
  preparedMs?: number;
  deadline?: number;
  baseSha?: string;
  recover?: boolean;
  actor: string;
  statusID: number;
  branch: string;
  base: string;
  existing: string | null;
  pr: number | null;
  config: string;
  defaults: Defaults;
  request: CRequest;
  task: {
    title: string;
    description: string;
    labels: string[];
    comments: string[];
    author: string;
    diff?: string;
    checks?: string[];
    review?: string[];
    attachments?: string[];
    branch?: string;
    originalIssue?: { number: number; title: string; description: string };
    priorOutcome?: string;
  };
  developer: string;
  reviewer: string;
  instructions: string;
  bot: string;
  publisher?: string;
  demo: boolean;
  repositoryVisibility?: RepositoryVisibility;
};
export type Defaults = { url?: string; model?: string; protocol?: string; language?: string };
export const help =
  'Commands: `fix`, `plan`, `ask`, `review`, `retry`, `preview`, `stop`, `status`, `help`. Options: `--model <alias>`, `--effort none|low|medium|high|max`, `--preview`. Write the command at the start of your comment.';
export function eventShape(e: J, repo: string, actor: string) {
  const c = e.comment,
    i = e.issue;
  if (
    e.action !== 'created' ||
    e.repository?.full_name !== repo ||
    e.sender?.login !== actor ||
    c?.user?.login !== actor ||
    c.user?.type !== 'User' ||
    !Number.isSafeInteger(c.id) ||
    !Number.isSafeInteger(i?.number) ||
    typeof c.body !== 'string'
  )
    throw Error('Not a matching human issue-comment event');
  return { c, i };
}
async function contextText(gh: GitHub, p: string, sha: string, size: number) {
  return (await gh.contents(p, sha, size))?.toString('utf8') ?? '';
}
const runURL = (repo: string, id: string) => 'https://github.com/' + repo + '/actions/runs/' + id;
export const provenance = (p: Plan) => ({
  repository: p.repository,
  source: p.source,
  run: p.run,
  attempt: p.attempt,
  event: p.event,
});
export function cfgOf(p: Plan) {
  return readConfig(p.config, p.defaults);
}
export async function prepare(
  gh: GitHub,
  e: J,
  env: {
    run: string;
    attempt: string;
    actor: string;
    bot?: string;
    defaults?: Defaults;
    demo?: boolean;
    selfHosted?: boolean;
  },
): Promise<Plan | null> {
  if (!/^\d+$/.test(env.run) || !/^\d+$/.test(env.attempt)) throw Error('Bad run identity');
  const { i, c } = eventShape(e, gh.repo, env.actor);
  if (!/^[@/]/.test(c.body)) return null;
  const def = await gh.defaultBranch(),
    trusted = await gh.head(def);
  if (!trusted) throw Error('Default branch is missing');
  const config = await contextText(gh, '.pr-worker/config.yml', trusted, 65536),
    defaults = env.defaults ?? {},
    cfg = readConfig(config, defaults),
    bot = 'github-actions[bot]',
    publisher = env.bot ?? bot;
  const login = env.actor;
  // Never post or spend budget for an unauthorized user, including malformed commands.
  if (
    !cfg.triggers.some(
      (t) =>
        c.body === t ||
        c.body.startsWith(t + ' ') ||
        c.body.startsWith(t + '\n') ||
        c.body.startsWith(t + '\t'),
    )
  )
    return null;
  const permission = await gh.permission(login);
  if (!allowed(cfg, login, permission, 'help')) return null;
  let req: CRequest | null;
  try {
    req = command(c.body, cfg.triggers);
  } catch (err) {
    await gh.createComment(
      i.number,
      'PR-Worker: ' + display(err instanceof Error ? err.message : 'Invalid command'),
    );
    return null;
  }
  if (!req || !allowed(cfg, login, permission, req.action)) return null;
  let trackedIssue = i.number,
    postedID: number | undefined,
    carry = '';
  const startedAt = Date.now();
  const commentAt = typeof c.created_at === 'string' ? Date.parse(c.created_at) : NaN;
  // Original human command timestamp measures queue time without changing the execution deadline.
  const requestedAt =
    env.attempt === '1' && Number.isFinite(commentAt) && commentAt > 0 && commentAt <= startedAt
      ? commentAt
      : undefined;
  try {
    if (env.selfHosted && !cfg.selfHosted)
      throw Error('Only ephemeral, explicitly opted-in self-hosted runners are supported');
    const bounded = (s: unknown, n: number) => safeText(typeof s === 'string' ? s : '').slice(0, n);
    const requestedPR = i.pull_request ? await gh.pr(i.number) : null;
    const canonical =
      requestedPR &&
      requestedPR.state === 'open' &&
      botOwner(requestedPR, publisher) &&
      requestedPR.head?.repo?.full_name === gh.repo &&
      requestedPR.base?.repo?.full_name === gh.repo &&
      new RegExp('^' + cfg.prefix + 'issue-(\\d+)$').exec(String(requestedPR.head.ref));
    if (canonical) trackedIssue = Number(canonical[1]);
    const comments = await gh.comments(i.number, Number(i.comments) || 0);
    const originIssue = trackedIssue !== i.number ? await gh.issue(trackedIssue) : null;
    const canonicalComments = originIssue
      ? await gh.comments(trackedIssue, Number(originIssue.comments) || 0)
      : comments;
    const tracked = canonicalComments
      .map((c) => readMarker(c, trackedIssue, bot))
      .filter((v) => v !== null)
      .reverse();
    const prev = tracked[0];
    const previousBody = canonicalComments.find((x) => x.id === prev?.id);
    let pending = readPending(previousBody, trackedIssue, bot);
    if (pending) carry = pendingText(pending);
    const replyId = '<!-- pr-worker:reply=' + c.id + ' -->';
    if (comments.some((x) => botOwner(x, bot) && String(x.body).startsWith(replyId))) return null;
    if (prev && prev.event > c.id) return null;
    if (!prev && Number(i.comments) > 500)
      throw Error('No tracked status found within the bounded history; use a fresh issue');
    const reply = (body: string) => gh.createComment(i.number, replyId + '\n' + body);
    if (tracked.some((s) => s.event === c.id && (s.run !== env.run || s.state === 'done')))
      return null;
    if (req.action === 'help') {
      await reply(
        cfg.language === 'ru'
          ? 'Команды: `fix`, `plan`, `ask`, `review`, `retry`, `preview`, `stop`, `status`, `help`. Укажите команду в начале комментария. Параметры: `--model <алиас>`, `--effort none|low|medium|high|max`, `--preview`.'
          : help,
      );
      return null;
    }
    if (req.action === 'status' || req.action === 'stop') {
      if (!prev) {
        await reply(cfg.language === 'ru' ? 'Активных задач нет.' : 'No tracked task.');
        return null;
      }
      const [info, calling] = await Promise.all([gh.getRun(prev.run), gh.getRun(env.run)]);
      if (
        info.event !== 'issue_comment' ||
        info.repository?.full_name !== gh.repo ||
        !Number.isSafeInteger(calling.workflow_id) ||
        info.workflow_id !== calling.workflow_id ||
        calling.repository?.full_name !== gh.repo ||
        !info.id ||
        String(info.id) !== prev.run
      )
        throw Error('Cannot authenticate tracked run');
      if (req.action === 'stop' && !['completed', 'cancelled'].includes(info.status)) {
        // An append-only, authenticated signal is bound to this exact triggering
        // comment and run. Progress PATCHes cannot re-enable a cancelled task.
        if (!(await gh.wasStopped(trackedIssue, prev.event, prev.run, bot)))
          await gh.createComment(
            trackedIssue,
            stopReceipt(trackedIssue, prev.event, prev.run) +
              '\n' +
              (cfg.language === 'ru' ? 'Отмена запрошена' : 'Cancellation requested') +
              ' · [Actions](' +
              runURL(gh.repo, prev.run) +
              ')',
          );
        await gh.editComment(
          prev.id,
          status(
            trackedIssue,
            prev.event,
            prev.run,
            'cancelled',
            '**PR-Worker** · ' +
              (cfg.language === 'ru' ? 'Отмена запрошена' : 'Cancellation requested') +
              ' · [Actions](' +
              runURL(gh.repo, prev.run) +
              ')',
          ),
        );
        await gh.cancelRun(prev.run);
      } else
        await reply(
          '**PR-Worker** · ' +
            display(info.status) +
            ' ' +
            display(info.conclusion ?? '') +
            ' · [Actions](' +
            runURL(gh.repo, prev.run) +
            ')',
        );
      return null;
    }
    if (
      prev?.state === 'active' &&
      prev.run !== env.run &&
      !(await gh.wasStopped(trackedIssue, prev.event, prev.run, bot))
    ) {
      const old = await gh.getRun(prev.run);
      if (
        old.repository?.full_name === gh.repo &&
        old.event === 'issue_comment' &&
        old.status !== 'completed'
      ) {
        await gh.createComment(
          i.number,
          (cfg.language === 'ru'
            ? 'Задача уже выполняется. [Открыть запуск]('
            : 'An authorized task is already active. [Open run](') +
            runURL(gh.repo, prev.run) +
            (cfg.language === 'ru'
              ? ') или используйте команду stop.'
              : ') or use the stop command.'),
        );
        return null;
      }
    }
    const issue = await gh.issue(i.number);
    let base = cfg.baseBranch ?? def,
      branch = cfg.prefix + 'issue-' + i.number,
      existing: string | null = null,
      pr: J | null = null,
      source: string | null = null,
      origin = i.number;
    let recover = false;
    if (issue.pull_request) {
      pr = requestedPR ?? (await gh.pr(i.number));
      if (
        pr!.state !== 'open' ||
        pr!.head?.repo?.full_name !== gh.repo ||
        pr!.base?.repo?.full_name !== gh.repo
      )
        throw Error('Fork and closed pull requests cannot be executed');
      branch = branchName(pr!.head.ref);
      base = branchName(pr!.base.ref);
      if (['fix', 'retry'].includes(req.action) && ['main', def, base].includes(branch))
        throw Error('Will not write to main, the default branch or the base branch');
      const ours = botOwner(pr!, publisher) && branch.startsWith(cfg.prefix);
      if (
        !ours &&
        ['fix', 'retry'].includes(req.action) &&
        !['write', 'maintain', 'admin'].includes(permission)
      )
        throw Error('Only maintainers may request changes to another same-repository PR');
      source = existing = await gh.head(branch);
      if (source !== pr!.head.sha) throw Error('PR head changed');
      const id = new RegExp('^' + cfg.prefix + 'issue-(\\d+)$').exec(branch);
      if (ours && id) origin = Number(id[1]);
    } else {
      existing = await gh.head(branch);
      pr = await gh.findPR(branch, base);
      if (existing && !pr) {
        if (req.action === 'retry' && (!pending || pending.head !== existing)) {
          const receipt = await gh.matchingComment(trackedIssue, (x) => {
            const proof = readPending(x, trackedIssue, bot);
            return (
              !!proof &&
              String(x.body).startsWith('<!-- pr-worker:receipt=') &&
              proof.head === existing &&
              proof.branch === branch &&
              proof.base === base
            );
          });
          pending = readPending(receipt ?? undefined, trackedIssue, bot);
        }
        if (
          req.action === 'retry' &&
          pending?.head === existing &&
          pending.branch === branch &&
          pending.base === base &&
          (await gh.head(base)) === pending.source
        ) {
          const closed = await gh.request<J[]>(
            '/pulls?state=closed&per_page=1&head=' +
              encodeURIComponent(gh.repo.split('/')[0] + ':' + branch),
          );
          if (closed.length)
            throw Error('This task PR was closed. Open a new issue for a fresh branch.');
          recover = true;
        } else
          throw Error(
            'Task branch collision. Retry a proven pending publication, or open a fresh issue for a closed task.',
          );
      }
      if (
        pr &&
        (!botOwner(pr, publisher) ||
          pr.head?.repo?.full_name !== gh.repo ||
          pr.base?.repo?.full_name !== gh.repo ||
          pr.head.sha !== existing)
      )
        throw Error('Unowned or moved task branch');
      source = existing ?? (await gh.head(base));
    }
    if (!source || !isSha(source)) throw Error('Invalid source');
    // GitHub's PR base.sha/baseRefOid can retain the historical base OID long
    // after refs/heads/<base> advances. Pin this run to the actual destination ref.
    const baseSha = recover ? pending?.source : pr ? await gh.head(base) : source;
    if (!isSha(baseSha)) throw Error('Cannot verify target base SHA');
    if (req.action === 'review' && !pr) throw Error('Review requires an open pull request');
    selectModel(cfg, req.model, req.effort);
    let previewBase: string | undefined;
    if (req.action === 'preview' && pr) {
      const cmp = await gh.compare(baseSha, source);
      previewBase = cmp.merge_base_commit?.sha;
      if (!isSha(previewBase)) throw Error('Cannot verify before/after baseline');
    }
    const title = bounded(issue.title, 180),
      description = bounded(issue.body, 8000);
    const task: Plan['task'] = {
      title,
      description,
      author: bounded(issue.user?.login, 60),
      labels: (issue.labels ?? []).map((l: J) => bounded(l.name, 60)).slice(0, 20),
      comments: comments
        .filter((x) => x.user?.type === 'User' && x.id !== c.id)
        .slice(-(cfg.limits.comments || 1))
        .slice(0, cfg.limits.comments)
        .map((x) => bounded(x.body, 1200)),
    };
    task.attachments = (
      (description + '\n' + req.text).match(
        /https:\/\/github\.com\/user-attachments\/assets\/[a-f0-9-]+/gi,
      ) ?? []
    ).slice(0, 4);
    if (pr) {
      task.branch = branch;
      const original = originIssue ?? (origin !== i.number ? await gh.issue(origin) : null);
      if (original)
        task.originalIssue = {
          number: origin,
          title: bounded(original.title, 180),
          description: bounded(original.body, 2200),
        };
      const files = ((await gh.compare(baseSha, source)).files ?? []).slice(0, 50) as J[];
      const inline = await gh.request<J[]>(
        '/pulls/' + pr.number + '/comments?per_page=8&sort=created&direction=desc',
      );
      const inlineText = inline
        .filter((x) => typeof x.path === 'string' && !protectedPath(x.path, cfg))
        .map((x) => bounded(x.path, 100) + ': ' + bounded(x.body, 300));
      task.diff = files
        .filter(
          (x) =>
            typeof x.filename === 'string' &&
            !protectedPath(x.filename, cfg) &&
            (!x.previous_filename || !protectedPath(x.previous_filename, cfg)) &&
            !riskSecret(String(x.patch ?? '')),
        )
        .map((x) => bounded(x.filename, 150) + '\n' + bounded(x.patch, 1000))
        .join('\n')
        .slice(0, 6000);
      const reviews = await gh.request<J[]>('/pulls/' + pr.number + '/reviews?per_page=10');
      task.review = [...inlineText, ...reviews.map((x) => bounded(x.body, 450))].slice(0, 12);
      const checks = await gh
        .request('/commits/' + source + '/check-runs?per_page=12')
        .catch(() => ({ check_runs: [] }));
      task.checks = (checks.check_runs ?? []).map(
        (x: J) => bounded(x.name, 100) + ': ' + bounded(x.conclusion ?? x.status, 35),
      );
    }
    if (req.action === 'retry' && previousBody && prev)
      task.priorOutcome = bounded(String(previousBody.body).replace(/<!--[\s\S]*?-->/g, ''), 1600);
    if (req.action === 'retry' && !req.text) {
      const earlier = [
        ...new Map([...canonicalComments, ...comments].map((x) => [x.id, x])).values(),
      ]
        .filter(
          (x) =>
            Number.isSafeInteger(x.id) &&
            x.id < c.id &&
            x.user?.type === 'User' &&
            x.user.login === login,
        )
        .sort((a, b) => b.id - a.id)
        .map((x) => {
          try {
            return command(String(x.body), cfg.triggers);
          } catch {
            return null;
          }
        })
        .find((x) => x?.action === 'fix');
      if (earlier) {
        req = { ...earlier, ...req, text: earlier.text };
        selectModel(cfg, req.model, req.effort);
      }
    }
    await gh.reaction(c.id).catch(() => {});
    const initial = status(
      trackedIssue,
      c.id,
      env.run,
      'active',
      '**PR-Worker** · ' +
        (cfg.language === 'ru' ? 'Подготовка' : 'Preparing') +
        ' #' +
        i.number +
        ' · [Actions](' +
        runURL(gh.repo, env.run) +
        ')',
    );
    const posted = prev
      ? await gh.editComment(prev.id, initial + carry)
      : await gh.createComment(trackedIssue, initial + carry);
    postedID = posted.id;
    const [developer, reviewer, instructions] = await Promise.all(
      ['.pr-worker/prompts/developer.md', '.pr-worker/prompts/reviewer.md', 'AGENTS.md'].map((s) =>
        contextText(gh, s, trusted, 24000),
      ),
    );
    return {
      version: 1,
      repository: gh.repo,
      source,
      previewBase,
      trusted,
      run: env.run,
      attempt: env.attempt,
      event: c.id,
      issue: trackedIssue,
      origin,
      baseSha,
      recover,
      startedAt,
      requestedAt,
      preparedMs: Date.now() - startedAt,
      deadline: startedAt + cfg.limits.minutes * 60000,
      actor: login,
      statusID: posted.id,
      branch,
      base,
      existing,
      pr: pr?.number ?? null,
      config,
      defaults,
      request: req,
      task,
      developer: safeText(developer),
      reviewer: safeText(reviewer),
      instructions: safeText(instructions),
      bot,
      publisher,
      repositoryVisibility: repositoryVisibility(e.repository),
      demo: env.demo ?? false,
    };
  } catch (error) {
    const reason = display(
      error instanceof Error ? error.message : 'Authorized task failed to prepare',
    );
    const detail = '**PR-Worker** · ' + reason + ' · [Actions](' + runURL(gh.repo, env.run) + ')';
    if (postedID)
      await gh
        .editComment(postedID, status(trackedIssue, c.id, env.run, 'failed', detail) + carry)
        .catch(() => {});
    else await gh.createComment(i.number, detail).catch(() => {});
    throw error;
  }
}
