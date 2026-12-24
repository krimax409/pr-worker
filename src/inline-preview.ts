import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GitHub } from './github.ts';
import { digest, gitBlob, isSha } from './files.ts';
import { manifest, sniffImage } from './media.ts';
import type { MediaFile } from './media.ts';
import { repositoryVisibility } from './policy.ts';
import type { RepositoryVisibility } from './policy.ts';
import type { Verification } from './verify.ts';

type Preview = Verification['preview'];
export type InlineTarget = {
  repository: string;
  visibility?: RepositoryVisibility;
  pr: number;
  branch: string;
  base: string;
  baseSha: string;
  headSha: string;
  beforeSha: string;
  run: string;
  attempt: string;
  round: number;
};
const fileLimit = 1024 * 1024;
const totalLimit = 3 * fileLimit;
const scope = (t: InlineTarget) => {
  if (
    !Number.isSafeInteger(t.pr) ||
    t.pr < 1 ||
    !/^\d{1,20}$/.test(t.run) ||
    !/^\d{1,6}$/.test(t.attempt) ||
    ![0, 1, 2].includes(t.round) ||
    !isSha(t.baseSha) ||
    !isSha(t.headSha) ||
    !isSha(t.beforeSha)
  )
    throw Error('Invalid inline preview identity');
  const ref = `pr-worker-preview-assets/pr-${t.pr}/run-${t.run}-${t.attempt}-${t.round}`;
  if (ref === t.branch || ref === t.base) throw Error('Inline media ref overlaps the code branch');
  return {
    ref,
    message: `PR-Worker verified preview\n\nPR: ${t.pr}\nRun: ${t.run}/${t.attempt}/${t.round}\nBefore: ${t.beforeSha}\nAfter: ${t.headSha}`,
  };
};
export function primaryFiles(preview: Preview, viewports: string[]): MediaFile[] {
  if (!preview.manifest?.length || !['created', 'partial'].includes(preview.status)) return [];
  if (
    !viewports.length ||
    viewports.length > 4 ||
    new Set(viewports).size !== viewports.length ||
    viewports.some((v) => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(v))
  )
    throw Error('Invalid inline viewport names');
  const names = preview.manifest.map((f) => f.path).sort();
  if (
    new Set(names).size !== names.length ||
    JSON.stringify(names) !== JSON.stringify([...preview.files].sort())
  )
    throw Error('Inline media manifest mismatch');
  const index = new Map(preview.manifest.map((f) => [f.path, f]));
  const files: MediaFile[] = [];
  let total = 0;
  for (const viewport of viewports) {
    for (const side of ['before', 'after']) {
      const file = index.get(side + '/' + viewport + '.png');
      if (!file) continue;
      if (
        !Number.isSafeInteger(file.bytes) ||
        file.bytes < 45 ||
        file.bytes > fileLimit ||
        !/^[a-f0-9]{64}$/.test(file.sha) ||
        (total += file.bytes) > totalLimit
      )
        throw Error('Inline media size or hash limit');
      files.push(file);
    }
  }
  return files;
}
async function authorize(gh: GitHub, t: InlineTarget, guard: () => Promise<void>) {
  await guard();
  if (!t.visibility || gh.repo !== t.repository) throw Error('Inline preview audience unknown');
  const repo = await gh.request('');
  if (
    repo.full_name !== t.repository ||
    repositoryVisibility(repo) !== t.visibility ||
    typeof repo.default_branch !== 'string' ||
    scope(t).ref === repo.default_branch
  )
    throw Error('Inline preview repository identity or visibility changed');
  await gh.assertPR(t.pr, t.branch, t.base, t.baseSha, t.headSha);
  gh.signal?.throwIfAborted();
}
async function checkedCommit(
  gh: GitHub,
  t: InlineTarget,
  expected: MediaFile[],
  sha: string,
  requireRef = true,
) {
  if (!isSha(sha) || !expected.length) throw Error('Invalid media commit');
  const s = scope(t);
  if (requireRef && (await gh.head(s.ref)) !== sha) throw Error('Inline preview branch moved');
  const commit = await gh.request('/git/commits/' + sha);
  if (!Array.isArray(commit.parents) || commit.parents.length || commit.message !== s.message)
    throw Error('Unexpected media commit');
  const tree = await gh.tree(sha);
  const expectedPaths = new Set([
    ...expected.map((x) => x.path),
    ...expected.map((x) => x.path.split('/')[0]),
  ]);
  if (
    tree.index.size !== expectedPaths.size ||
    [...tree.index.keys()].some((p) => !expectedPaths.has(p))
  )
    throw Error('Unexpected files in the inline media tree');
  for (const f of expected) {
    const item = tree.index.get(f.path),
      dir = tree.index.get(f.path.split('/')[0]);
    if (!item || item.type !== 'blob' || item.mode !== '100644' || dir?.type !== 'tree')
      throw Error('Bad inline media tree entry');
    if (!isSha(item.sha)) throw Error('Invalid inline blob identifier');
    // Use Git object endpoints rather than the Contents API: the fresh root commit
    // is not yet attached to a branch during pre-publication validation.
    const blob = await gh.request('/git/blobs/' + item.sha);
    if (
      blob.encoding !== 'base64' ||
      blob.sha !== item.sha ||
      blob.size !== f.bytes ||
      typeof blob.content !== 'string' ||
      blob.content.length > 2 * fileLimit
    )
      throw Error('Invalid inline media blob');
    const b = Buffer.from(blob.content, 'base64');
    if (
      b.length !== f.bytes ||
      digest(b) !== f.sha ||
      sniffImage(b) !== 'png' ||
      gitBlob(b) !== item.sha
    )
      throw Error('Inline media bytes cannot be verified');
  }
}
// Only the separate trusted job calls this using the ephemeral repository GITHUB_TOKEN.
// A fresh orphan ref contains PNGs and nothing else; no application branch is updated.
export async function publishInlineMedia(
  gh: GitHub,
  t: InlineTarget,
  preview: Preview,
  dir: string,
  viewports: string[],
  guard: () => Promise<void>,
): Promise<string | null> {
  if (!t.visibility) return null;
  const files = primaryFiles(preview, viewports);
  if (!files.length) return null;
  const s = scope(t);
  if (JSON.stringify(await manifest(dir)) !== JSON.stringify(preview.manifest))
    throw Error('Inline media inventory mismatch');
  const local = await Promise.all(
    files.map(async (f) => {
      const b = await readFile(join(dir, f.path));
      if (b.length !== f.bytes || digest(b) !== f.sha || sniffImage(b) !== 'png')
        throw Error('Inline PNG changed');
      return { f, b };
    }),
  );
  await authorize(gh, t, guard);
  const existing = await gh.head(s.ref);
  if (existing) {
    await checkedCommit(gh, t, files, existing);
    return existing;
  }
  const entries = [];
  for (const { f, b } of local) {
    gh.signal?.throwIfAborted();
    const blob = await gh.request('/git/blobs', 'POST', {
      encoding: 'base64',
      content: b.toString('base64'),
    });
    if (blob.sha !== gitBlob(b)) throw Error('Inline media blob hash mismatch');
    entries.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const tree = await gh.request('/git/trees', 'POST', { tree: entries });
  if (!isSha(tree.sha)) throw Error('Invalid inline media tree');
  const commit = await gh.request('/git/commits', 'POST', {
    tree: tree.sha,
    message: s.message,
    parents: [],
  });
  if (!isSha(commit.sha)) throw Error('Invalid inline media commit');
  // Validate the immutable root tree before exposing the new ref.
  await checkedCommit(gh, t, files, commit.sha, false);
  // Recheck the live PR/visibility/cancellation immediately before the only ref write.
  await authorize(gh, t, guard);
  if (await gh.head(s.ref)) throw Error('Inline media namespace collision');
  const ref = await gh.request('/git/refs', 'POST', {
    ref: 'refs/heads/' + s.ref,
    sha: commit.sha,
  });
  if (ref.ref !== 'refs/heads/' + s.ref || ref.object?.sha !== commit.sha)
    throw Error('Unconfirmed inline media ref');
  if ((await gh.head(s.ref)) !== commit.sha) throw Error('Inline preview branch moved');
  return commit.sha as string;
}
export async function inlineMarkdown(
  gh: GitHub,
  t: InlineTarget,
  preview: Preview,
  viewports: string[],
  mediaSha: string,
  ru: boolean,
  guard: () => Promise<void>,
) {
  const files = primaryFiles(preview, viewports);
  if (!files.length) return '';
  await authorize(gh, t, guard);
  await checkedCommit(gh, t, files, mediaSha);
  await authorize(gh, t, guard);
  const title = ru
    ? '**Визуальное сравнение (до / после)**'
    : '**Visual comparison (before / after)**';
  const out = [
    title,
    (ru ? 'Проверенная ревизия: ' : 'Checked revision: ') + '`' + t.headSha.slice(0, 12) + '`',
  ];
  for (const f of files) {
    const [side, name] = f.path.split('/');
    const vp = name.slice(0, -4),
      label = vp + ' · ' + (side === 'before' ? (ru ? 'до' : 'before') : ru ? 'после' : 'after');
    // GitHub documents this repository-relative image syntax for private PR comments.
    out.push(
      '**' + label + '**',
      '![' + label + '](../blob/' + mediaSha + '/' + f.path + '?raw=true)',
    );
  }
  return out.join('\n\n');
}
