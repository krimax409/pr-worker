import { readdir, readFile, access } from 'node:fs/promises';
import path from 'node:path';
let checked = 0;
async function walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (['.git', 'node_modules', 'dist'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      await walk(p);
      continue;
    }
    if (!e.name.endsWith('.md')) continue;
    const src = await readFile(p, 'utf8');
    for (const m of src.matchAll(/!?\[[^\]\n]+\]\(([^)\s]+)\)/g)) {
      const x = m[1].split('#')[0];
      if (!x || /^(?:https?:|mailto:|\/)/.test(x)) continue;
      try {
        await access(path.join(dir, decodeURIComponent(x)));
      } catch {
        throw Error('Missing local documentation link in ' + p + ': ' + x);
      }
      checked++;
    }
  }
}
await walk('.');
console.log('Verified ' + checked + ' local documentation and media links.');
