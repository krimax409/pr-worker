import test from 'node:test';
import assert from 'node:assert/strict';
import { command, readConfig, protectedPath, selectModel, chooseProfile } from '../src/policy.ts';
test('triggers are anchored; quotes, fences, embedded mentions and suffixes are inert', () => {
  for (const a of [
    'text @worker fix',
    '> @worker fix',
    '\x60\x60\x60\n@worker fix\n\x60\x60\x60',
    '  @worker fix',
    '@worker-b fix',
  ])
    assert.equal(command(a), null);
  const c = command(
    '@worker fix --model coder --effort high --preview\nUse the blue footer.\nKeep the rest.',
  );
  assert.equal(c?.text, 'Use the blue footer.\nKeep the rest.');
  assert.equal(c?.preview, true);
  assert.throws(() => command('@worker fix --timeout 10000'));
  assert.throws(() => command('@worker fix --effort expensive'));
  assert.equal(command('/pr-worker ask What renders the footer?', ['/pr-worker'])?.action, 'ask');
  assert.equal(command('@worker fix coder high')?.effort, 'high');
});
test('both default PR-Worker triggers use the same policy and custom aliases replace them', () => {
  const cfg = readConfig('');
  for (const prefix of ['@worker', '/pr-worker']) {
    assert.equal(command(prefix + ' fix', cfg.triggers)?.action, 'fix');
    assert.equal(command('> ' + prefix + ' fix', cfg.triggers), null);
  }
  assert.equal(command('@worker fix', ['/maintain']), null);
  assert.equal(command('/maintain fix', ['/maintain'])?.action, 'fix');
});
test('policy is non-negotiable and checked on both rename endpoints', () => {
  const cfg = readConfig('');
  for (const name of [
    '../foo',
    '.github/workflows/p.yml',
    '.env.sample',
    'x/.env',
    '.pr-worker/config.yml',
    'src/auth/callback.ts',
    'src/payments/pay.ts',
    '.git/config',
    'src/../file',
    'a\\b',
    '/absolute',
    'app/.env.prod',
    'x/.opencode/plugins/run.js',
  ])
    assert.equal(protectedPath(name, cfg), true, name);
  assert.equal(protectedPath('web/footer.html', cfg), false);
  assert.throws(() => readConfig('limits:\n  max_attempts: 500'));
});
test('bad config, duplicate aliases, URLs and unavailable efforts fail before running', () => {
  assert.throws(() => readConfig('bogus: true'));
  assert.throws(() => readConfig('version: 1\nversion: 1'));
  const c = readConfig('');
  assert.throws(() => selectModel(c, 'not-allowed', 'high'));
  assert.throws(() => selectModel(c, 'coder', 'max'));
  assert.equal(selectModel(c, 'coder', 'none').alias, 'coder');
});
test('Auto profile escalates on actual changes, never guesses down', () => {
  assert.equal(chooseProfile('auto', ['README.md']), 'content');
  assert.equal(chooseProfile('auto', ['src/view.tsx']), 'frontend');
  assert.equal(chooseProfile('content', ['server/main.go']), 'full');
});
