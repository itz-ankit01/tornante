/**
 * Dev server for the car-look viewer only (port 5190). It serves the repository root, so the page
 * lives at /dev/carlook/index.html and can import ../../src/car/model and load /assets/car/*.glb,
 * but it keeps its own dependency cache and watches only the viewer's own files, so work going on
 * elsewhere in the repository neither reloads this page nor is disturbed by it.
 *
 *   npx vite --config dev/carlook/vite.config.ts --port 5190 --strictPort
 *
 * CARLOOK_WATCH=0 (set by capture.mjs) switches file watching and hot reload off altogether: a
 * capture run must not reload half way because another file in the repository changed.
 */
import { defineConfig } from 'vite';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const threeWebGPU = fileURLToPath(new URL('../../node_modules/three/build/three.webgpu.js', import.meta.url));
/** what this page is made of: changes anywhere else do not concern it */
const WATCHED = ['dev/carlook', 'src/car/model.ts'].map((path) => path.split('/').join(sep));
const watching = process.env.CARLOOK_WATCH !== '0';

function unwatched(path: string): boolean {
  const rel = relative(root, path);
  if (rel === '' || rel.startsWith('..')) return false;
  // keep the watched paths, what is inside them, and the folders that lead to them
  return !WATCHED.some((mine) => rel === mine || rel.startsWith(mine + sep) || mine.startsWith(rel + sep));
}

export default defineConfig({
  root,
  cacheDir: fileURLToPath(new URL('../../node_modules/.vite-carlook', import.meta.url)),
  resolve: {
    // same as the game's config: one copy of three, the WebGPU build
    alias: [{ find: /^three$/, replacement: threeWebGPU }],
  },
  server: {
    port: 5190,
    strictPort: true,
    hmr: watching,
    watch: watching ? { ignored: unwatched } : null,
  },
  // three is served as it is, never pre-bundled: the page imports parts of the game that other people
  // are editing, and a dependency discovered half way through a capture run would otherwise be
  // bundled as a second copy of three ("Multiple instances of Three.js")
  optimizeDeps: { entries: ['dev/carlook/index.html'], exclude: ['three'] },
});
