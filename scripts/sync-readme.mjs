import { readFile, writeFile } from 'node:fs/promises';
const w = (await readFile('examples/minimal/workflow.yml', 'utf8')).trimEnd();
for (const path of ['README.md', 'README.ru.md']) {
  const doc = await readFile(path, 'utf8');
  const re = /<!-- minimal:begin -->[\s\S]*?<!-- minimal:end -->/;
  if (!re.test(doc)) throw Error('Missing workflow marker: ' + path);
  const target = doc.replace(
    re,
    () => '<!-- minimal:begin -->\n```yaml\n' + w + '\n```\n<!-- minimal:end -->',
  );
  if (process.argv.includes('--check') && target !== doc)
    throw Error('Outdated minimal workflow in ' + path);
  if (!process.argv.includes('--check')) await writeFile(path, target);
}
