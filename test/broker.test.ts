import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { request } from 'node:http';
import { temporary } from '../src/process.ts';
import { readConfig, selectModel } from '../src/policy.ts';
import { broker } from '../src/broker.ts';
import { mockProvider } from '../integration/mock-provider.ts';
import { attachURL, sniffImage, storeConfig } from '../src/media.ts';
async function http(sock: string, path: string, body: object, method = 'POST') {
  return new Promise<number>((ok, fail) => {
    const q = request(
      { socketPath: sock, path, method, headers: { 'content-type': 'application/json' } },
      (r) => {
        r.resume();
        r.on('end', () => ok(r.statusCode!));
      },
    );
    q.on('error', fail);
    q.end(JSON.stringify(body));
  });
}
test('egress accepts only the configured method, model and endpoint and reserves before spending', async () =>
  temporary('brokertest', async (dir) => {
    const cfg = readConfig(
      'models:\n  coder: {id: test, context: 2048, output: 128, input_price: 1, output_price: 1}\nlimits: {max_cost_usd: 0.003, max_attempts: 1}',
    );
    const sock = join(dir, 's'),
      fx = await mockProvider(),
      b = await broker(
        sock,
        cfg,
        selectModel(cfg),
        'fixture-key',
        new AbortController().signal,
        fx.url,
      );
    try {
      const payload = { model: 'test', messages: [], stream: false };
      assert.equal(await http(sock, '/untrusted', payload), 403);
      assert.equal(await http(sock, '/v1/chat/completions', { model: 'different' }), 403);
      assert.equal(
        await http(sock, '/v1/chat/completions', {
          ...payload,
          messages: [{ role: 'user', content: 'ordinary text '.repeat(200) }],
        }),
        403,
      );
      for (const field of [{ n: 2 }, { n: '2' }, { n: 0 }, { best_of: 3 }])
        assert.equal(await http(sock, '/v1/chat/completions', { ...payload, ...field }), 403);
      assert.equal(fx.seen.length, 0);
      assert.equal(await http(sock, '/v1/chat/completions', payload), 200);
      assert.equal(await http(sock, '/v1/chat/completions', payload), 403);
      assert.equal(fx.seen.length, 1);
      assert.equal(fx.seen[0].path, '/custom/v1/chat/completions');
      assert.ok(fx.seen[0].key);
    } finally {
      await b.close();
      await fx.close();
    }
  }));
test('unknown prices cannot silently disable configured cost limit', async () => {
  const cfg = readConfig('limits: {max_cost_usd: 0.5}');
  await assert.rejects(
    broker('/unneeded', cfg, selectModel(cfg), '', new AbortController().signal),
    /Budget/,
  );
  assert.throws(() => readConfig('provider: {base_url: "https://server.example/v1/messages"}'));
  assert.throws(() => readConfig('review: {max_iterations: 3}'));
});
test('attachment and private storage restrictions are fail-closed', () => {
  assert.equal(
    attachURL('https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000000'),
    true,
  );
  for (const x of [
    'file:///etc/hosts',
    'https://github.com.evil.example/a',
    'https://127.0.0.1/a',
    'https://github.com@outside.example/a',
    'http://github.com/user-attachments/assets/id',
  ])
    assert.equal(attachURL(x), false);
  assert.equal(sniffImage(Buffer.from('<svg></svg>')), null);
  assert.throws(() => storeConfig({ bucket: 'hi', prefix: '../shared' }));
  assert.throws(() => storeConfig({ bucket: 'valid-bucket', presign_seconds: 86400 }));
  assert.equal(storeConfig({ bucket: 'private-demo' })?.presign, 0);
});
