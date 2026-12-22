import test from 'node:test';
import assert from 'node:assert/strict';
import { command } from '../src/policy.ts';
test('configured slash verb shortcuts support flags/tasks without redundant verbs', () => {
  assert.equal(command('/fix Make the logo smaller.', ['/fix'])?.action, 'fix');
  assert.equal(
    command('/fix --model coder --effort high Add a link', ['/fix'])?.text,
    'Add a link',
  );
  assert.equal(command('/fix fix Add a link', ['/fix'])?.text, 'Add a link');
  assert.equal(command('/fix', ['/fix'])?.action, 'fix');
  assert.equal(command('> /fix now', ['/fix']), null);
});
