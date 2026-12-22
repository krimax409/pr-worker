import test from 'node:test';
import assert from 'node:assert/strict';
import { withServices } from '../src/services.ts';
import { container, NODE_IMAGE } from '../src/process.ts';
import { readConfig } from '../src/policy.ts';
test(
  'Full profile trusted fixture service runs on private loopback then cleans up',
  { skip: !process.env.WORKER_RUN_ENGINE, timeout: 90000 },
  async () => {
    const cfg = readConfig(
      JSON.stringify({
        checks: {
          services: {
            fixture: {
              image: NODE_IMAGE,
              port: 9432,
              argv: [
                'node',
                '-e',
                "require('node:http').createServer((q,s)=>s.end('ok')).listen(9432,'127.0.0.1')",
              ],
            },
          },
        },
      }),
    );
    const signal = new AbortController().signal;
    await withServices(cfg.services, signal, async (n) => {
      const s = await container(
        NODE_IMAGE,
        ['--network', n],
        ['node', '-e', "fetch('http://127.0.0.1:9432').then(r=>r.text()).then(t=>console.log(t))"],
        { signal },
      );
      assert.equal(s.out.toString().trim(), 'ok');
    });
  },
);
