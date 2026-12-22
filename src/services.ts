import { randomUUID } from 'node:crypto';
import { run, NODE_IMAGE } from './process.ts';
export type Service = {
  name: string;
  image: string;
  argv: string[];
  port: number;
  env: Record<string, string>;
};
const rules = [
  '--init',
  '--read-only',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--pids-limit',
  '128',
  '--memory',
  '384m',
  '--cpus',
  '1',
  '--tmpfs',
  '/tmp:rw,nosuid,nodev,size=128m',
  '--user',
  String(process.getuid?.() ?? 1000) + ':' + String(process.getgid?.() ?? 1000),
];
// Cooperative services share the loopback namespace of an otherwise networkless sandbox.
// No bridge, published port, host mounts, Docker socket or provider/Git credentials.
export async function withServices<T>(
  services: Service[],
  signal: AbortSignal,
  f: (network: string) => Promise<T>,
) {
  if (!services.length) return f('none');
  const root = 'pr-worker-svc-' + randomUUID(),
    ids: string[] = [];
  async function launch(
    name: string,
    image: string,
    args: string[],
    net: string,
    env: Record<string, string> = {},
  ) {
    ids.push(name);
    await run(
      'docker',
      [
        'run',
        '--rm',
        '--detach',
        '--name',
        name,
        ...rules,
        '--network',
        net,
        ...Object.entries(env).flatMap(([k, v]) => ['--env', k + '=' + v]),
        image,
        ...args,
      ],
      { signal, ms: 100000, limit: 200000 },
    );
  }
  try {
    await launch(root, NODE_IMAGE, ['node', '-e', 'setInterval(()=>{},2147483647)'], 'none');
    const net = 'container:' + root;
    for (const s of services) {
      await launch(root + '-' + s.name, s.image, s.argv, net, s.env);
      const js =
        "const net=require('node:net');let n=0;function check(){const c=net.connect(+process.argv[1],'127.0.0.1');c.once('connect',()=>{c.end();process.exit(0)});c.once('error',()=>{if(++n>80)process.exit(1);setTimeout(check,200)})}check()";
      await run('docker', ['exec', root, 'node', '-e', js, String(s.port)], {
        signal,
        ms: 20000,
        limit: 5000,
      });
    }
    return await f(net);
  } finally {
    for (const n of ids.reverse())
      await run('docker', ['rm', '-f', n], { ms: 7000, ok: [0, 1] }).catch(() => {});
  }
}
