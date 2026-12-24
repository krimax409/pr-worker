import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest, isSha } from './files.ts';
import { manifest, sniffImage } from './media.ts';
import type { GitHub } from './github.ts';
import { repositoryVisibility } from './policy.ts';
import type { RepositoryVisibility } from './policy.ts';
import type { Verification } from './verify.ts';

// Only validated raster evidence is embedded. No repository HTML, scripts, external URLs,
// model text, bearer links or production state is allowed into this document.
const name = 'PR-Worker visual preview';
const bodyLimit = 900_000;
type Preview = Verification['preview'];
type NativeTarget = {
  repository: string;
  visibility?: RepositoryVisibility;
  pr: number;
  branch: string;
  base: string;
  baseSha: string;
  beforeSha: string;
  headSha: string;
};
export type NativeDelivery =
  { status: 'published'; number: number } | { status: 'skipped' | 'unavailable' };
const css = `:root{color-scheme:light dark;font:14px/1.5 system-ui,sans-serif}body{max-width:1400px;margin:0 auto;padding:20px;box-sizing:border-box}h1{font-size:24px;margin:0 0 8px}h2{font-size:18px;margin:24px 0 10px}p{margin:8px 0}code{overflow-wrap:anywhere}.comparison{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;align-items:start}figure{margin:0;min-width:0;border:1px solid #8886;border-radius:8px;overflow:hidden}figcaption{padding:8px 12px;font-weight:600;background:#8882}img{display:block;max-width:100%;width:auto;height:auto;margin:0 auto}.missing{padding:12px}@media(max-width:680px){.comparison{grid-template-columns:1fr}body{padding:12px}}`;
const shell = (contents: string, before: string, after: string) =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><title>PR-Worker visual preview</title><style>' +
  css +
  '</style></head><body><h1>Visual verification</h1><p>Before: <code>' +
  before +
  '</code><br>After: <code>' +
  after +
  '</code></p><p>Primary screenshots from the isolated verification job. Additional captures or recordings remain in the Actions archive.</p>' +
  contents +
  '</body></html>';

export async function renderNativePreview(
  dir: string,
  preview: Preview,
  viewports: string[],
  before: string,
  after: string,
): Promise<string | null> {
  if (!isSha(before) || !isSha(after)) throw Error('Invalid visual revisions');
  if (!preview.manifest?.length || !['created', 'partial'].includes(preview.status)) return null;
  if (
    !viewports.length ||
    viewports.length > 4 ||
    new Set(viewports).size !== viewports.length ||
    viewports.some((v) => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(v))
  )
    throw Error('Invalid viewport names');
  // Match exactly the digest-bound verification inventory, including files not displayed.
  const actual = await manifest(dir);
  if (
    JSON.stringify(actual) !== JSON.stringify(preview.manifest) ||
    JSON.stringify(actual.map((f) => f.path)) !==
      JSON.stringify([...preview.files].sort((a, b) => a.localeCompare(b)))
  )
    throw Error('Media manifest mismatch');
  const index = new Map(actual.map((f) => [f.path, f]));
  let content = '',
    bytes = 0,
    count = 0;
  for (const viewport of viewports) {
    let pair = '',
      hasImage = false;
    for (const side of ['before', 'after'] as const) {
      const file = index.get(side + '/' + viewport + '.png');
      const label = side === 'before' ? 'Before' : 'After';
      if (!file) {
        pair +=
          '<figure><figcaption>' +
          label +
          '</figcaption><div class="missing">No capture for this revision.</div></figure>';
        continue;
      }
      if ((bytes += file.bytes) > (bodyLimit * 3) / 4) throw Error('Native preview size limit');
      const data = await readFile(join(dir, file.path));
      if (data.length !== file.bytes || digest(data) !== file.sha || sniffImage(data) !== 'png')
        throw Error('Media changed after validation');
      hasImage = true;
      count++;
      // viewport is ASCII allowlisted; image bytes are base64. Neither can introduce markup.
      pair +=
        '<figure><figcaption>' +
        label +
        '</figcaption><img alt="' +
        label +
        ' ' +
        viewport +
        '" src="data:image/png;base64,' +
        data.toString('base64') +
        '"></figure>';
    }
    if (hasImage)
      content +=
        '<section><h2>' + viewport + '</h2><div class="comparison">' + pair + '</div></section>';
  }
  if (!count) return null;
  const body = shell(content, before, after);
  if (Buffer.byteLength(body) > bodyLimit) throw Error('Native preview size limit');
  return body;
}

// Called only by the final trusted GitHub job after patch/verification provenance checks.
export async function publishNativePreview(
  gh: GitHub,
  target: NativeTarget,
  preview: Preview,
  dir: string,
  viewports: string[],
  guard: () => Promise<void>,
): Promise<NativeDelivery> {
  if (!target.visibility || !preview.manifest?.length || !preview.files.length)
    return { status: 'skipped' };
  try {
    if (
      gh.repo !== target.repository ||
      !isSha(target.baseSha) ||
      !Number.isSafeInteger(target.pr) ||
      target.pr < 1
    )
      throw Error('Invalid native preview target');
    const body = await renderNativePreview(
      dir,
      preview,
      viewports,
      target.beforeSha,
      target.headSha,
    );
    if (!body) return { status: 'skipped' };
    // Bind to the actual recipient repository and current immutable PR base/head, not just
    // fields from the event or the model. A visibility change aborts optional publication.
    await guard();
    const repo = await gh.request('');
    if (repo.full_name !== target.repository || repositoryVisibility(repo) !== target.visibility)
      throw Error('Repository visibility or identity changed');
    await gh.assertPR(target.pr, target.branch, target.base, target.baseSha, target.headSha);
    gh.signal?.throwIfAborted();
    const artifact = await gh.request(
      '/pulls/' + target.pr + '/artifacts/' + encodeURIComponent(name),
      'PUT',
      { type: 'embedded_html', body, commit_oid: target.headSha },
      undefined,
      '2026-03-10',
    );
    if (
      artifact.name !== name ||
      artifact.type !== 'embedded_html' ||
      artifact.commit_oid !== target.headSha ||
      artifact.body !== body ||
      !Number.isSafeInteger(artifact.number) ||
      artifact.number < 1
    )
      throw Error('Unconfirmed native artifact');
    return { status: 'published', number: artifact.number };
  } catch {
    // This is optional evidence delivery: older GitHub tenants, API failures, cancellation,
    // oversized or tampered files must not change the already verified ZIP/patch result.
    return { status: 'unavailable' };
  }
}
