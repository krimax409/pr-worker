import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { parse, stringify } from 'yaml';
const w = parse(await readFile('examples/minimal/workflow.yml', 'utf8'));
const y = (o) => stringify(o, { lineWidth: 0 });
const ex = {
  'custom-provider': {
    config: {
      version: 1,
      provider: {
        name: 'company',
        protocol: 'responses',
        base_url: 'https://gateway.example.com/providers/openai/v1',
      },
      agent: { model: 'coder', effort: 'high' },
      models: {
        coder: {
          id: 'replace-with-provider-model',
          efforts: ['none', 'high'],
          context: 32768,
          output: 4096,
        },
      },
    },
  },
  'compatible-gateway': {
    config: {
      version: 1,
      agent: { model: 'coder', effort: 'medium', language: 'ru' },
      provider: {
        name: 'gateway',
        protocol: 'openai-compatible',
        base_url: 'https://gateway.example.com/api/v1',
      },
      models: {
        coder: { id: 'replace-with-model-id', efforts: ['none', 'medium', 'high'] },
      },
      limits: { max_cost_usd: 0.5, provider_hard_cap: true, timeout_minutes: 12 },
      security: { allowed_users: ['example-customer'], protected_paths: ['infra/**'] },
    },
  },
  frontend: {
    config: {
      version: 1,
      agent: { profile: 'frontend' },
      checks: { lint: 'auto', typecheck: 'auto', build: true, tests: 'auto' },
      preview: { root: 'dist', page: '/', viewports: { desktop: [1440, 900], mobile: [390, 844] } },
    },
  },
  'pnpm-workspace': {
    config: {
      version: 1,
      agent: { profile: 'frontend' },
      git: { draft: true, auto_merge: false },
      checks: { lint: true, build: true },
      preview: { root: 'out', build: ['pnpm', 'run', 'build'], gif: false, page: '/' },
      security: {
        only_listed_users: true,
        allowed_users: ['replace-with-maintainer'],
        editable_paths: ['pages/**', 'packages/ui/**'],
        // The bundled public Next fixture only; replace after reviewing your own complete lock.
        approved_public_pnpm_locks: [
          '4966c3e2ee531d39da75cc68ad0877c8a3d7033a65b8404ad354c0ec926ee731',
        ],
      },
      diagnostics: { enabled: false },
    },
  },
  'visual-preview': {
    config: {
      version: 1,
      preview: {
        enabled: true,
        root: '.',
        page: '/',
        component: 'main',
        before_after: true,
        gif: true,
        video: true,
        webp: true,
        scenario: [
          { op: 'click', selector: 'button[aria-controls="menu"]' },
          { op: 'wait', selector: 'nav:visible' },
        ],
        viewports: { desktop: [1440, 900], tablet: [820, 1180], mobile: [390, 844] },
      },
    },
  },
  'automatic-review': {
    config: {
      version: 1,
      review: {
        enabled: true,
        engine: 'pr-agent',
        model: 'openai/replace-with-reviewer',
        provider: 'https://review.example.com/v1',
        min_severity: 'high',
        auto_fix: true,
        max_iterations: 2,
        max_cost_usd: 0.25,
        input_price: 1, // Example prices; replace with your actual reviewer tariff.
        output_price: 3,
      },
    },
    secrets: ['WORKER_REVIEW_KEY'],
  },
  'self-hosted': {
    config: { version: 1, security: { allow_ephemeral_self_hosted: true } },
    with: { runner: 'my-ephemeral-linux-x64' },
  },
};
for (const [name, v] of Object.entries(ex)) {
  await mkdir('examples/' + name, { recursive: true });
  const wf = structuredClone(w);
  if (v.with) wf.jobs.agent.with = v.with;
  for (const k of v.secrets ?? []) wf.jobs.agent.secrets[k] = '$' + '{{ secrets.' + k + ' }}';
  await writeFile('examples/' + name + '/workflow.yml', y(wf));
  await writeFile('examples/' + name + '/config.yml', y(v.config));
}
