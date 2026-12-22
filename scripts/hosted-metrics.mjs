// Public repo, authenticated locally by gh or via GitHub's unauthenticated API rate limit.
import { spawnSync } from 'node:child_process';
const run = process.argv[2];
if (!/^\d+$/.test(run ?? '')) throw Error('Usage: node scripts/hosted-metrics.mjs RUN_ID');
const repo = 'krimax409/pr-worker';
function api(p) {
  const r = spawnSync('gh', ['api', 'repos/' + repo + p], { encoding: 'utf8' });
  if (r.status) throw Error('GitHub API unavailable');
  return JSON.parse(r.stdout);
}
const x = api('/actions/runs/' + run),
  j = api('/actions/runs/' + run + '/jobs?per_page=100');
console.log(
  JSON.stringify(
    {
      id: x.id,
      url: x.html_url,
      sha: x.head_sha,
      conclusion: x.conclusion,
      wallMs: new Date(x.updated_at) - new Date(x.run_started_at),
      jobs: j.jobs
        .filter((j) => j.conclusion !== 'skipped')
        .map((j) => ({
          name: j.name,
          ms: new Date(j.completed_at) - new Date(j.started_at),
          conclusion: j.conclusion,
        })),
    },
    null,
    2,
  ),
);
