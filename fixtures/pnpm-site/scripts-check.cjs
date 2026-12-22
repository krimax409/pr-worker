const assert = require('node:assert/strict');
assert.equal(require('@worker-fixture/banner'), 'Field journal');
assert.match(process.env.npm_config_user_agent ?? '', /pnpm\/10\.28\.1/);
assert.equal(process.env.CACHE_DIR, '/tmp/pr-worker-cache');
assert.equal(process.env.CIRCLE_NODE_TOTAL, '2');
