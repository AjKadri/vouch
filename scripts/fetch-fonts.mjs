// General Sans comes from Fontshare under the ITF Free Font License, so the font file is fetched at build time and
// served by Vouch itself instead of being committed to this public repository. Inter comes from npm.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

const dir = new URL('../public/fonts/', import.meta.url);
const file = new URL('general-sans-600.woff2', dir);
if (!existsSync(file)) {
  const css = await (await fetch('https://api.fontshare.com/v2/css?f[]=general-sans@600')).text();
  const src = css.match(/url\('?((?:https:)?\/\/[^')]+\.woff2)'?\)/)?.[1];
  if (!src) throw new Error('Fontshare did not return a woff2 file for General Sans');
  const res = await fetch(src.startsWith('//') ? `https:${src}` : src);
  if (!res.ok) throw new Error(`General Sans download failed (${res.status})`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}
