/**
 * Dev server for the HUD page only. It serves the repository root (so the page lives at
 * /dev/hud/index.html and can import ../../src/hud) but keeps its own cache directory, never
 * scans the other dev pages, and watches only the HUD's own files — so work going on elsewhere
 * in the repository neither reloads this page nor is disturbed by it.
 *
 *   npx vite --config dev/hud/vite.config.ts --port 5178 --strictPort
 */
import { defineConfig } from 'vite';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
/** what this page is made of: changes anywhere else do not concern it */
const WATCHED = ['src/hud', 'dev/hud', 'src/app', 'src/config'].map((path) => path.split('/').join(sep));

function unwatched(path: string): boolean {
  const rel = relative(root, path);
  if (rel === '' || rel.startsWith('..')) return false;
  // keep the watched folders, what is inside them, and the folders that lead to them
  return !WATCHED.some((mine) => rel === mine || rel.startsWith(mine + sep) || mine.startsWith(rel + sep));
}

export default defineConfig({
  root,
  cacheDir: fileURLToPath(new URL('./.vite', import.meta.url)),
  server: { port: 5178, strictPort: true, watch: { ignored: unwatched } },
  optimizeDeps: { entries: ['dev/hud/index.html'] },
});
