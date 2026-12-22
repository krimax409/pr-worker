// Generate readable, immutable release workflows. Pass the commit containing the JS action, never a branch.
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { stringify } from 'yaml';
const pin = process.argv[2] ?? (await readFile('action-revision.txt', 'utf8')).trim();
if (!/^[a-f0-9]{40}$/.test(pin)) throw Error('Pass a full action commit');
await writeFile('action-revision.txt', pin + '\n');
const own = 'krimax409/pr-worker@' + pin,
  checkout = 'actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
  up = 'actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f',
  down = 'actions/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131',
  cacheRev = 'caa296126883cff596d87d8935842f9db880ef25',
  restore = 'actions/cache/restore@' + cacheRev,
  save = 'actions/cache/save@' + cacheRev;
const exp = (x) => '${{ ' + x + ' }}',
  t = (x) => exp('inputs.' + x),
  g = (x) => exp('github.' + x),
  n = (j, o) => exp('needs.' + j + '.outputs.' + o),
  s = (j, o) => exp('steps.' + j + '.outputs.' + o),
  rt = exp('runner.temp') + '/pr-worker/',
  art = (x) => 'pr-worker-' + x + '-' + g('run_id') + '-' + g('run_attempt'),
  round = t('round'),
  artifact = (x) => art(x) + '-' + round;
const out = (id, names) => Object.fromEntries(names.map((k) => [k, s(id, k)]));
const write = async (f, x) => {
  await mkdir('.github/workflows', { recursive: true });
  await writeFile(f, stringify(x, { lineWidth: 0, aliasDuplicateObjects: false }));
};
const pinInputs = [
  'stage',
  'token',
  'status-token',
  'failure-kind',
  'api-key',
  'review-key',
  'bot-login',
  'base-url',
  'protocol',
  'model-id',
  'language',
  'demo-fixture',
  'plan-digest',
  'draft-digest',
  'checks-digest',
  'published-digest',
  'review-digest',
  'checkout',
  'progress',
  'media-url',
  'provider-headers',
  'storage-digest',
  's3-access',
  's3-secret',
  's3-session',
];
await write('action.yml', {
  name: 'PR-Worker',
  description:
    'Policy-bound repository maintenance with OpenCode V2, isolated verification, previews and independent review.',
  author: 'PR-Worker contributors',
  branding: { icon: 'git-pull-request', color: 'gray-dark' },
  inputs: Object.fromEntries(
    pinInputs.map((x) => [
      x,
      {
        required: x === 'stage',
        description:
          {
            stage:
              'Isolated stage of the reusable workflow. Optional warm-engine and warm-visual only prime verified public archives on a manual default-branch dispatch.',
            token:
              'Stage-scoped GitHub token. Never pass a write token to the work or verify stage.',
            'api-key': 'Coding-provider credential.',
            'review-key': 'Independent reviewer credential.',
            'demo-fixture': 'Use a deterministic local provider; explicitly reported as a fixture.',
          }[x] ?? x,
      },
    ]),
  ),
  outputs: Object.fromEntries(
    [
      'failure-kind',
      'run-task',
      'plan-digest',
      'draft-digest',
      'diagnostics',
      'checks-digest',
      'published-digest',
      'review-digest',
      'next-digest',
      'again',
      'source',
      'preview-base',
      'sha',
      'has-pr',
      'branch',
      'issue',
      'media',
      'visual',
      'review',
      'store',
      'storage-digest',
    ].map((x) => [x, { description: x }]),
  ),
  runs: { using: 'node24', main: 'dist/index.cjs' },
});
const ins = (type, def, req = false) => ({
  type,
  required: req,
  ...(def !== undefined ? { default: def } : {}),
});
const secs = {
  WORKER_API_KEY: { required: false },
  WORKER_REVIEW_KEY: { required: false },
  WORKER_APP_TOKEN: { required: false },
  WORKER_APP_ID: { required: false },
  WORKER_APP_PRIVATE_KEY: { required: false },
  WORKER_PROVIDER_HEADERS: { required: false },
  WORKER_S3_ACCESS: { required: false },
  WORKER_S3_SECRET: { required: false },
  WORKER_S3_SESSION: { required: false },
};
const allSecrets = Object.fromEntries(Object.keys(secs).map((k) => [k, exp('secrets.' + k)]));
const skey = (k) => exp('secrets.' + k),
  token = exp('github.token'),
  pub = exp('steps.app.outputs.token || secrets.WORKER_APP_TOKEN || github.token');
const job = (name, perm, steps, options = {}) => ({
  name,
  'runs-on': 'ubuntu-24.04',
  'timeout-minutes': 15,
  permissions: perm,
  steps,
  ...options,
});
const act = (id, stage, withs) => ({
  id,
  uses: own,
  env: { WORKER_RUNNER_CLASS: exp('runner.environment') },
  with: { stage, ...withs },
});
const upload = (id, folder, name) => ({
  id,
  uses: up,
  with: {
    name,
    path: rt + folder,
    'if-no-files-found': 'error',
    'retention-days': 3,
    'compression-level': 6,
  },
});
const download = (folder, name) => ({ uses: down, with: { name, path: rt + folder } });
const actionToken = { 'bot-login': t('bot_login') };
const prepIn = {
  base_url: ins('string', ''),
  protocol: ins('string', ''),
  model_id: ins('string', ''),
  language: ins('string', ''),
  bot_login: ins('string', 'github-actions[bot]'),
  runner: ins('string', 'ubuntu-24.04'),
  demo_fixture: ins('boolean', false),
};
const caches = {
  engine: {
    path: '~/.cache/pr-worker-engine/opencode-2.6.7-*.tar.gz',
    key: 'pr-worker-opencode-v2.6.7-' + exp('runner.arch') + '-official-archive-v2',
  },
  visual: {
    path: '~/.cache/pr-worker-preview/playwright-core-1.66.1.tgz\n~/.cache/pr-worker-preview/ffmpeg-n9.1-55-g7b14643730-*-gpl-9.1.tar.xz',
    key: 'pr-worker-preview-pw-1.66.1-ffmpeg-9.1-v2-' + exp('runner.arch'),
  },
};
const warmSteps = Object.entries(caches).flatMap(([name, target]) => {
  const requested = name === 'visual' ? "github.event.inputs.warm_visuals == 'true'" : undefined;
  const miss =
    (requested ? requested + ' && ' : '') + 'steps.lookup_' + name + ".outputs.cache-hit != 'true'";
  return [
    {
      id: 'lookup_' + name,
      uses: restore,
      ...(requested ? { if: requested } : {}),
      with: { ...target, 'lookup-only': true },
    },
    { ...act('verify_' + name, 'warm-' + name, {}), if: miss },
    { id: 'save_' + name, uses: save, if: miss, with: target },
  ];
});
const pjobs = {
  warm: job('Prime verified public archives', {}, warmSteps, {
    if: "github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    concurrency: { group: 'pr-worker-warm-' + g('repository_id'), 'cancel-in-progress': false },
    'timeout-minutes': 7,
  }),
  prepare: job(
    'Authorize command',
    {
      contents: 'read',
      issues: 'write',
      'pull-requests': 'write',
      actions: 'write',
      checks: 'read',
    },
    [
      act('prepare', 'prepare', {
        token,
        ...actionToken,
        'base-url': t('base_url'),
        protocol: t('protocol'),
        'model-id': t('model_id'),
        language: t('language'),
        'demo-fixture': t('demo_fixture'),
      }),
      {
        ...upload('plan', 'plan', art('plan') + '-0'),
        if: "steps.prepare.outputs.run-task == 'true'",
      },
    ],
    {
      if: "github.event_name == 'issue_comment' && github.event.action == 'created' && github.event.comment.user.type == 'User' && (startsWith(github.event.comment.body, '@') || startsWith(github.event.comment.body, '/'))",
      concurrency: {
        queue: 'max',
        // The originating issue and its bot PR are aliases, but issue_comment does not
        // supply an authenticated PR head. Serialize only the short authorization
        // transaction; different task branches still run/tests/preview in parallel.
        group: 'pr-worker-claim-' + g('repository_id'),
        'cancel-in-progress': false,
      },
      outputs: out('prepare', [
        'run-task',
        'plan-digest',
        'source',
        'preview-base',
        'branch',
        'issue',
      ]),
    },
  ),
};
const perms = {
  actions: 'read',
  contents: 'write',
  issues: 'write',
  'pull-requests': 'write',
  checks: 'read',
};
for (let i = 0; i < 3; i++) {
  const prev = i ? 'pass' + (i - 1) : 'prepare';
  pjobs['pass' + i] = {
    name: i ? 'Repair pass ' + i : 'Initial pass',
    needs: i ? ['prepare', prev] : ['prepare'],
    if: 'needs.' + prev + '.outputs.' + (i ? 'again' : 'run-task') + " == 'true'",
    permissions: perms,
    uses: './.github/workflows/cycle.yml',
    with: {
      round: i,
      runner: t('runner'),
      source: n(prev, 'source'),
      preview_base: n(prev, 'preview-base'),
      plan_digest: n(prev, i ? 'next-digest' : 'plan-digest'),
      branch: n('prepare', 'branch'),
    },
    secrets: allSecrets,
  };
}
await write('.github/workflows/agent.yml', {
  name: 'PR-Worker',
  on: { workflow_call: { inputs: prepIn, secrets: secs } },
  permissions: {},
  jobs: pjobs,
});
const pd = { 'plan-digest': t('plan_digest') },
  dd = { 'draft-digest': n('work', 'draft-digest') },
  vd = { 'checks-digest': n('verify', 'checks-digest') },
  ud = { 'published-digest': n('publish', 'published-digest') },
  rd = { 'review-digest': n('review', 'review-digest') };
const plan = () => download('plan', artifact('plan')),
  draft = () => download('draft', artifact('draft')),
  checks = () => download('checks', artifact('checks')),
  published = () => download('published', artifact('published')),
  rv = () => download('review', artifact('review'));
const ck = () => ({
  uses: checkout,
  with: {
    ref: t('source'),
    path: 'source',
    'persist-credentials': false,
    'fetch-depth': 1,
    submodules: false,
    lfs: false,
  },
});
const rjob = {};
const progress = (phase, needs) =>
  job(
    'Status: ' + phase,
    { issues: 'write', 'pull-requests': 'write' },
    [plan(), act('status', 'progress', { ...pd, token, progress: phase })],
    { ...(needs ? { needs } : {}), 'timeout-minutes': 3 },
  );
rjob.start = progress('work');
rjob.work = job(
  'OpenCode · no publish credentials',
  { contents: 'read', issues: 'read', 'pull-requests': 'read' },
  [
    plan(),
    act('runner_policy', 'runner-policy', pd),
    ck(),
    {
      uses: restore,
      with: caches.engine,
    },
    act('work', 'work', {
      ...pd,
      token,
      checkout: 'source',
      'api-key': skey('WORKER_API_KEY'),
      'provider-headers': skey('WORKER_PROVIDER_HEADERS'),
    }),
    {
      name: 'Save optional private aggregate diagnostics',
      if: "always() && github.event.repository.private == true && github.event.repository.visibility == 'private' && steps.work.outputs.diagnostics == 'true'",
      uses: up,
      with: {
        name: artifact('diagnostics'),
        path: rt + 'diagnostics/metrics.json',
        'retention-days': 1,
        'if-no-files-found': 'ignore',
      },
    },
    upload('artifact', 'draft', artifact('draft')),
  ],
  {
    needs: 'start',
    'runs-on': t('runner'),
    'timeout-minutes': 50,
    outputs: out('work', ['draft-digest', 'visual', 'failure-kind']),
  },
);
rjob.mark_verify = progress('verify', 'work');
rjob.verify = job(
  'Validate patch · test without credentials',
  { contents: 'read' },
  [
    plan(),
    draft(),
    act('runner_policy', 'runner-policy', pd),
    ck(),
    {
      ...ck(),
      if: 'inputs.preview_base != inputs.source',
      with: { ...ck().with, ref: t('preview_base'), path: 'baseline' },
    },
    {
      uses: restore,
      if: "needs.work.outputs.visual == 'true'",
      with: caches.visual,
    },
    act('verify', 'verify', { ...pd, ...dd, checkout: 'source' }),
    upload('artifact', 'checks', artifact('checks')),
    {
      ...upload('media', 'media', artifact('preview')),
      'continue-on-error': true,
      if: "steps.verify.outputs.media == 'true'",
      with: {
        ...upload('media', 'media', artifact('preview')).with,
        'compression-level': 0,
        'retention-days': 14,
      },
    },
  ],
  {
    needs: ['work', 'mark_verify'],
    'runs-on': t('runner'),
    'timeout-minutes': 35,
    outputs: {
      ...out('verify', ['checks-digest', 'store', 'failure-kind']),
      'media-url': s('media', 'artifact-url'),
    },
  },
);
rjob.store = job(
  'Optional private preview storage',
  {},
  [
    plan(),
    draft(),
    checks(),
    download('media', artifact('preview')),
    act('store', 'store', {
      ...pd,
      ...dd,
      ...vd,
      's3-access': skey('WORKER_S3_ACCESS'),
      's3-secret': skey('WORKER_S3_SECRET'),
      's3-session': skey('WORKER_S3_SESSION'),
    }),
    upload('artifact', 'storage', artifact('storage')),
  ],
  {
    needs: ['work', 'verify'],
    if: "needs.verify.outputs.store == 'true' && needs.verify.outputs.media-url != ''",
    outputs: out('store', ['storage-digest']),
  },
);
rjob.publish = job(
  'Publish checked objects',
  { contents: 'write', issues: 'write', 'pull-requests': 'write' },
  [
    plan(),
    draft(),
    checks(),
    {
      id: 'app',
      if: "env.WORKER_APP_ID != ''",
      uses: 'actions/create-github-app-token@acaece7d8da19e4b5d04e168913c70a76932682e',
      with: {
        'app-id': skey('WORKER_APP_ID'),
        'private-key': skey('WORKER_APP_PRIVATE_KEY'),
        'permission-contents': 'write',
        'permission-pull-requests': 'write',
        'permission-issues': 'write',
      },
    },
    act('publish', 'publish', { ...pd, ...dd, ...vd, token: pub, 'status-token': token }),
    upload('artifact', 'published', artifact('published')),
  ],
  {
    needs: ['work', 'verify'],
    env: { WORKER_APP_ID: skey('WORKER_APP_ID') },
    outputs: out('publish', ['published-digest', 'sha', 'has-pr', 'failure-kind']),
  },
);
rjob.mark_review = progress('review', 'publish');
rjob.review = job(
  'Independent review · no write credentials',
  { contents: 'read', 'pull-requests': 'read', issues: 'read' },
  [
    plan(),
    draft(),
    checks(),
    published(),
    act('review', 'review', {
      ...pd,
      ...dd,
      ...vd,
      ...ud,
      token,
      'review-key': skey('WORKER_REVIEW_KEY'),
    }),
    upload('artifact', 'review', artifact('review')),
    {
      ...upload('next', 'next', art('plan') + '-' + t('next_round')),
      if: "steps.review.outputs.again == 'true'",
    },
  ],
  {
    needs: ['work', 'verify', 'publish', 'mark_review'],
    outputs: out('review', ['review-digest', 'again', 'next-digest', 'source', 'preview-base']),
    'timeout-minutes': 12,
  },
);
rjob.finish = job(
  'Update task report',
  { contents: 'read', issues: 'write', 'pull-requests': 'write' },
  [
    plan(),
    draft(),
    checks(),
    published(),
    rv(),
    { ...download('storage', artifact('storage')), if: "needs.store.outputs.storage-digest != ''" },
    act('report', 'finish', {
      ...pd,
      ...dd,
      ...vd,
      ...ud,
      ...rd,
      token,
      'media-url': n('verify', 'media-url'),
      'storage-digest': n('store', 'storage-digest'),
    }),
  ],
  {
    if: "always() && !cancelled() && needs.review.result == 'success' && needs.review.outputs.again != 'true'",
    needs: ['work', 'verify', 'store', 'publish', 'review'],
  },
);
rjob.failed = job(
  'Report failed or cancelled stage',
  { issues: 'write', 'pull-requests': 'write' },
  [
    plan(),
    act('report', 'fail', {
      ...pd,
      token,
      'failure-kind': exp(
        'needs.publish.outputs.failure-kind || needs.verify.outputs.failure-kind || needs.work.outputs.failure-kind',
      ),
      progress: exp(
        "contains(needs.*.result, 'cancelled') && 'cancelled' || needs.work.result == 'failure' && 'work' || needs.verify.result == 'failure' && 'verify' || needs.publish.result == 'failure' && 'publish' || needs.review.result == 'failure' && 'review' || 'finish'",
      ),
    }),
  ],
  {
    if: 'always() && (failure() || cancelled())',
    needs: ['start', 'work', 'mark_verify', 'verify', 'publish', 'mark_review', 'review', 'finish'],
  },
);
for (let i = 0; i < 3; i++) pjobs['pass' + i].with.next_round = i + 1;
await write('.github/workflows/agent.yml', {
  name: 'PR-Worker',
  on: { workflow_call: { inputs: prepIn, secrets: secs } },
  permissions: {},
  jobs: pjobs,
});
await write('.github/workflows/cycle.yml', {
  name: 'PR-Worker · isolated pass',
  on: {
    workflow_call: {
      inputs: {
        round: ins('number', undefined, true),
        next_round: ins('number', undefined, true),
        source: ins('string', undefined, true),
        preview_base: ins('string', undefined, true),
        branch: ins('string', undefined, true),
        plan_digest: ins('string', undefined, true),
        runner: ins('string', 'ubuntu-24.04'),
      },
      secrets: secs,
      outputs: Object.fromEntries(
        ['again', 'source', 'preview-base', 'next-digest'].map((x) => [
          x,
          { value: exp('jobs.review.outputs.' + x) },
        ]),
      ),
    },
  },
  permissions: {},
  concurrency: {
    group: 'pr-worker-branch-' + g('repository_id') + '-' + t('branch'),
    'cancel-in-progress': false,
  },
  jobs: rjob,
});
const example = {
  name: 'PR-Worker',
  on: {
    issue_comment: { types: ['created'] },
    workflow_dispatch: {
      inputs: {
        warm_visuals: {
          type: 'boolean',
          description: 'Also seed verified Playwright and FFmpeg archives',
          required: false,
          default: false,
        },
      },
    },
  },
  permissions: {},
  jobs: {
    agent: {
      permissions: { ...perms, actions: 'write' },
      uses:
        'krimax409/pr-worker/.github/workflows/agent.yml@' +
        (await readFile('workflow-revision.txt', 'utf8')
          .then((s) => s.trim())
          .catch(() => pin)),
      secrets: { WORKER_API_KEY: skey('WORKER_API_KEY') },
    },
  },
};
await mkdir('examples/minimal', { recursive: true });
await write('examples/minimal/workflow.yml', example);
await write('.github/workflows/demo.yml', {
  ...example,
  name: 'Demo · deterministic local model',
  jobs: {
    agent: {
      ...example.jobs.agent,
      if: "github.repository == 'krimax409/pr-worker' && github.actor == github.repository_owner && (github.event_name == 'workflow_dispatch' || startsWith(github.event.comment.body, '@worker') || startsWith(github.event.comment.body, '/pr-worker'))",
      uses: example.jobs.agent.uses,
      with: { demo_fixture: true },
      secrets: undefined,
    },
  },
});
