import { setTimeout as delay } from 'node:timers/promises';
import { isSha, gitBlob } from './files.ts';
import type { Change, BaseFile } from './files.ts';
import { redact } from './policy.ts';
type J = Record<string, any>;
export function repoName(s: string) {
  if (!/^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/.test(s) || s.includes('..'))
    throw Error('Invalid repository');
  return s;
}
export function branchName(s: string) {
  if (
    !/^[\w][\w./-]{0,160}$/.test(s) ||
    s.includes('..') ||
    s.includes('//') ||
    s.endsWith('/') ||
    s.endsWith('.lock') ||
    s.includes('/.')
  )
    throw Error('Invalid branch');
  return s;
}
export class GitHub {
  repo: string;
  token: string;
  endpoint: string;
  signal?: AbortSignal;
  constructor(
    repo: string,
    token: string,
    endpoint = 'https://api.github.com',
    signal?: AbortSignal,
  ) {
    this.signal = signal;
    this.repo = repoName(repo);
    this.token = token;
    this.endpoint = endpoint;
  }
  async request<T = J>(
    path: string,
    method = 'GET',
    body?: unknown,
    code?: number,
    apiVersion: '2022-11-28' | '2026-03-10' = '2022-11-28',
  ): Promise<T> {
    const url =
      path === '/graphql'
        ? this.endpoint + '/graphql'
        : this.endpoint + '/repos/' + this.repo + path;
    let attempts = 0;
    while (true) {
      const r = await fetch(url, {
        method,
        headers: {
          authorization: 'Bearer ' + this.token,
          accept: 'application/vnd.github+json',
          'user-agent': 'pr-worker',
          'x-github-api-version': apiVersion,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: this.signal
          ? AbortSignal.any([this.signal, AbortSignal.timeout(20000)])
          : AbortSignal.timeout(20000),
      });
      if (r.status === code) {
        await r.body?.cancel();
        return null as T;
      }
      if (!r.ok) {
        await r.body?.cancel();
        if (method === 'GET' && attempts++ < 2 && [429, 502, 503, 504].includes(r.status)) {
          await delay(
            Math.min(2000, Number(r.headers.get('retry-after') ?? 1) * 1000 || 500),
            undefined,
            { signal: this.signal },
          );
          continue;
        }
        throw Error('GitHub API ' + method + ' ' + path.split('?')[0] + ' returned ' + r.status);
      }
      if (r.status === 204) return {} as T;
      const raw = await r.text();
      if (raw.length > 24e6) throw Error('GitHub response too large');
      return (raw ? JSON.parse(raw) : {}) as T;
    }
  }
  async head(ref: string) {
    const r = await this.request(
      '/git/ref/heads/' + branchName(ref).split('/').map(encodeURIComponent).join('/'),
      'GET',
      undefined,
      404,
    );
    if (!r) return null;
    if (!isSha(r.object?.sha)) throw Error('Invalid Git ref');
    return r.object.sha as string;
  }
  async defaultBranch() {
    return branchName(String((await this.request('')).default_branch));
  }
  async contents(path: string, sha: string, max = 2e6): Promise<Buffer | null> {
    if (!isSha(sha)) throw Error('Expected immutable source');
    const r = await this.request(
      '/contents/' + path.split('/').map(encodeURIComponent).join('/') + '?ref=' + sha,
      'GET',
      undefined,
      404,
    );
    if (!r) return null;
    if (r.type !== 'file' || r.encoding !== 'base64' || r.size > max)
      throw Error('Unsupported or oversized source: ' + path);
    const b = Buffer.from(r.content, 'base64');
    if (b.length !== r.size || gitBlob(b) !== r.sha) throw Error('Content integrity failure');
    return b;
  }
  async tree(sha: string) {
    const commit = await this.request('/git/commits/' + sha);
    if (!isSha(commit.tree?.sha)) throw Error('Invalid base tree');
    const tree = await this.request('/git/trees/' + commit.tree.sha + '?recursive=1');
    if (tree.truncated || !Array.isArray(tree.tree))
      throw Error('Git tree truncated; refusing incomplete policy verification');
    return {
      sha: commit.tree.sha as string,
      index: new Map<string, J>(tree.tree.map((t: J) => [t.path, t])),
    };
  }
  async reader(sha: string) {
    const root = await this.tree(sha);
    return {
      tree: root.sha,
      get: async (p: string): Promise<BaseFile | null> => {
        const parts = p.split('/');
        for (let i = 1; i < parts.length; i++) {
          const a = root.index.get(parts.slice(0, i).join('/'));
          if (a && a.type !== 'tree') throw Error('Source parent is not a directory');
        }
        const e = root.index.get(p);
        if (!e) return null;
        if (e.type !== 'blob' || !['100644', '100755'].includes(e.mode) || e.size > 1024 * 1024)
          throw Error('Invalid source mode/size');
        const b = await this.contents(p, sha);
        if (!b || gitBlob(b) !== e.sha) throw Error('Missing source file');
        return { mode: e.mode, bytes: b };
      },
    };
  }
  async permission(login: string) {
    const p = await this.request(
      '/collaborators/' + encodeURIComponent(login) + '/permission',
      'GET',
      undefined,
      404,
    );
    return p?.permission ?? 'none';
  }
  async issue(n: number) {
    return this.request('/issues/' + n);
  }
  async pr(n: number) {
    return this.request('/pulls/' + n);
  }
  async findPR(branch: string, base: string) {
    return (
      (
        await this.request<J[]>(
          '/pulls?state=open&head=' +
            encodeURIComponent(this.repo.split('/')[0] + ':' + branch) +
            '&base=' +
            encodeURIComponent(base) +
            '&per_page=5',
        )
      )[0] ?? null
    );
  }
  async matchingComment(issue: number, match: (v: J) => boolean) {
    // At most ten pages. If the limit is reached, fail closed instead of posting a duplicate.
    for (let page = 1; page <= 10; page++) {
      const rows = await this.request<J[]>(
        '/issues/' + issue + '/comments?per_page=100&page=' + page,
      );
      const one = rows.find(match);
      if (one) return one;
      if (rows.length < 100) return null;
    }
    throw Error('Could not establish report uniqueness within bounded comment history');
  }
  async wasStopped(issue: number, event: number, run: string, bot: string) {
    return !!(await this.matchingComment(
      issue,
      (c) => botOwner(c, bot) && String(c.body).startsWith(stopReceipt(issue, event, run)),
    ));
  }
  async compare(base: string, head: string) {
    if (!isSha(base) || !isSha(head)) throw Error('Immutable diff requires two commit IDs');
    return this.request('/compare/' + base + '...' + head + '?per_page=1');
  }
  async assertPR(n: number, branch: string, base: string, baseSha: string, headSha: string) {
    // PR metadata establishes identity and association; Git refs establish the
    // live immutable pair. Never accept a stale head projection as reviewed.
    const [f, currentBase, currentHead] = await Promise.all([
      this.pr(n),
      this.head(base),
      this.head(branch),
    ]);
    if (
      currentBase !== baseSha ||
      currentHead !== headSha ||
      f.state !== 'open' ||
      f.head?.repo?.full_name !== this.repo ||
      f.base?.repo?.full_name !== this.repo ||
      f.head.ref !== branch ||
      f.base.ref !== base ||
      f.head.sha !== headSha
    )
      throw Error('Superseded: PR head or base changed');
    return f;
  }
  // REST pull metadata can lag a successful GraphQL ref CAS. Wait only for our
  // *previous* head to converge, and only while the direct ref and base are exact.
  async confirmPublishedPR(
    n: number,
    branch: string,
    base: string,
    baseSha: string,
    previous: string,
    expected: string,
  ) {
    for (const pause of [0, 150, 350, 700, 1400, 2400, 3500]) {
      if (pause) await delay(pause, undefined, { signal: this.signal });
      const [f, current, currentBase] = await Promise.all([
        this.pr(n),
        this.head(branch),
        this.head(base),
      ]);
      if (
        current !== expected ||
        currentBase !== baseSha ||
        f.state !== 'open' ||
        f.head?.repo?.full_name !== this.repo ||
        f.base?.repo?.full_name !== this.repo ||
        f.head.ref !== branch ||
        f.base.ref !== base ||
        (f.head.sha !== expected && f.head.sha !== previous)
      )
        throw Error('Superseded: PR head or base changed');
      if (f.head.sha === expected) return f;
    }
    throw Error('Updated Git ref is visible, but PR metadata has not converged; retry');
  }
  async comments(issue: number, total = 0) {
    const path = '/issues/' + issue + '/comments?per_page=100';
    const first = await this.request<J[]>(path);
    if (total <= 100) return first;
    const pages = Math.ceil(total / 100);
    const picks = pages <= 5 ? Array.from({ length: pages - 1 }, (_, i) => i + 2) : [pages];
    const rest = await Promise.all(picks.map((n) => this.request<J[]>(path + '&page=' + n)));
    return [...new Map([...first, ...rest.flat()].map((c) => [c.id, c])).values()];
  }
  async reaction(id: number) {
    await this.request('/issues/comments/' + id + '/reactions', 'POST', { content: 'eyes' });
  }
  async createComment(n: number, body: string) {
    return this.request('/issues/' + n + '/comments', 'POST', { body });
  }
  async editComment(id: number, body: string) {
    return this.request('/issues/comments/' + id, 'PATCH', { body });
  }
  async getRun(id: string) {
    return this.request('/actions/runs/' + id);
  }
  async cancelRun(id: string) {
    await this.request('/actions/runs/' + id + '/cancel', 'POST');
  }
  async publish(
    branch: string,
    base: string,
    source: string,
    existing: string | null,
    tree: string,
    changes: Change[],
    message: string,
    beforeRef?: (newOid: string) => Promise<void>,
  ) {
    if (
      branch === 'main' ||
      branchName(branch) === branchName(base) ||
      !isSha(source) ||
      !isSha(tree)
    )
      throw Error('Cannot publish this ref');
    const current = await this.head(branch);
    if (
      current !== existing ||
      (current && current !== source) ||
      (!current && (await this.head(base)) !== source)
    )
      throw Error('Branch changed before publication');
    const entries = [];
    for (const c of changes) {
      let sha: string | null = null;
      if (c.content !== null) {
        const b = await this.request('/git/blobs', 'POST', {
          content: c.content,
          encoding: 'base64',
        });
        if (b.sha !== gitBlob(Buffer.from(c.content, 'base64')))
          throw Error('Created blob did not verify');
        sha = b.sha;
      }
      entries.push({ path: c.path, mode: c.mode, type: 'blob', sha });
    }
    const nt = await this.request('/git/trees', 'POST', { base_tree: tree, tree: entries });
    const nc = await this.request('/git/commits', 'POST', {
      message,
      tree: nt.sha,
      parents: [source],
    });
    if (!isSha(nc.sha)) throw Error('Invalid publication commit');
    const repo = await this.request('');
    if (typeof repo.default_branch !== 'string' || repo.default_branch === branch)
      throw Error('Cannot publish this ref');
    if (typeof repo.node_id !== 'string')
      throw Error('Cannot determine immutable repository identity');
    await beforeRef?.(nc.sha);
    this.signal?.throwIfAborted();
    const response = await this.request('/graphql', 'POST', {
      query:
        'mutation SetTaskRef($input:UpdateRefsInput!){updateRefs(input:$input){clientMutationId}}',
      variables: {
        input: {
          repositoryId: repo.node_id,
          clientMutationId: nc.sha,
          refUpdates: [
            {
              name: 'refs/heads/' + branch,
              beforeOid: current ?? '0'.repeat(40),
              afterOid: nc.sha,
              force: false,
            },
          ],
        },
      },
    });
    if (response.errors?.length || response.data?.updateRefs?.clientMutationId !== nc.sha)
      throw Error('Branch changed or atomically guarded publication was rejected');
    return nc.sha as string;
  }
}
export const display = (s: string) =>
  redact(s)
    .replace(/[\\*_[\]()~|\x60]/g, '\\$&')
    .replace(/[<>]/g, (c) => (c === '<' ? '&lt;' : '&gt;'))
    .replace(/@/g, '@\u200b')
    .slice(0, 4000);
export const botOwner = (c: J, owner = 'github-actions[bot]') =>
  c.user?.type === 'Bot' && c.user?.login === owner;
export type Pending = { branch: string; base: string; head: string; source: string };
export function pendingText(x: Pending) {
  return (
    '\n<!-- pr-worker:pending=' +
    branchName(x.branch) +
    ';base=' +
    branchName(x.base) +
    ';head=' +
    x.head +
    ';source=' +
    x.source +
    ' -->'
  );
}
export const stopReceipt = (issue: number, event: number, run: string) =>
  '<!-- pr-worker:stop=' + issue + ';event=' + event + ';run=' + run + ' -->';
export const publicationReceipt = (issue: number, event: number, run: string) =>
  '<!-- pr-worker:receipt=' + issue + ';event=' + event + ';run=' + run + ' -->';
export function readPending(
  c: J | undefined,
  issue: number,
  bot = 'github-actions[bot]',
): Pending | undefined {
  if (!c || !botOwner(c, bot)) return;
  const receipt = new RegExp('^<!-- pr-worker:receipt=' + issue + ';event=\\d+;run=\\d+ -->\\n');
  if (!receipt.test(String(c.body)) && !readMarker(c, issue, bot)) return;
  const m =
    /\n<!-- pr-worker:pending=([\w./-]+);base=([\w./-]+);head=([a-f0-9]{40});source=([a-f0-9]{40}) -->/.exec(
      String(c.body),
    );
  if (m) return { branch: branchName(m[1]), base: branchName(m[2]), head: m[3], source: m[4] };
}
export const marker = (issue: number) => '<!-- pr-worker:issue=' + issue + ';';
export function readMarker(c: J, issue: number, bot?: string) {
  if (!botOwner(c, bot)) return null;
  const m = new RegExp(
    '^<!-- pr-worker:issue=' +
      issue +
      ';event=(\\d+);run=(\\d+);state=(active|done|failed|cancelled) -->',
  ).exec(String(c.body));
  return m ? { event: Number(m[1]), run: m[2], state: m[3], id: c.id as number } : null;
}
export function status(
  issue: number,
  event: number,
  run: string,
  state: 'active' | 'done' | 'failed' | 'cancelled',
  body: string,
) {
  return marker(issue) + 'event=' + event + ';run=' + run + ';state=' + state + ' -->\n' + body;
}
