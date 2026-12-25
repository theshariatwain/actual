import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = `${root}dist`;

await fs.rm(dist, { recursive: true, force: true });
await build({
  entryPoints: { app: `${root}client/main.js` },
  outdir: dist,
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['safari16.4', 'chrome111', 'firefox115'],
  logLevel: 'info',
});
await fs.cp(`${root}client/public`, dist, { recursive: true });

// A new hash makes installed apps pick up the new build.
const hash = createHash('sha256');
for (const name of (await fs.readdir(dist)).sort()) {
  hash.update(await fs.readFile(`${dist}/${name}`));
}
const sw = await fs.readFile(`${root}client/sw.js`, 'utf8');
hash.update(sw);
await fs.writeFile(`${dist}/sw.js`, sw.replace('__BUILD__', hash.digest('hex').slice(0, 12)));
