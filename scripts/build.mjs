import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node24',
  outfile: 'dist/index.cjs',
  legalComments: 'eof',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
});
await writeFile('dist/LICENSE-yaml.txt', await readFile('node_modules/yaml/LICENSE'));
