import { readFile, rm, writeFile } from 'node:fs/promises';

const { pages } = await import(new URL('../dist-ssr/prerender.js', import.meta.url).href);
const slot = '<div id="root"></div>';

for (const [file, render] of Object.entries(pages)) {
  const target = new URL(`../dist/${file}`, import.meta.url);
  const html = await readFile(target, 'utf8');
  if (!html.includes(slot)) throw new Error(`${file} has no empty root to prerender into`);
  await writeFile(target, html.replace(slot, `<div id="root">${render()}</div>`));
  console.log(`prerendered ${file}`);
}
await rm(new URL('../dist-ssr', import.meta.url), { recursive: true });
