/**
 * Dev server for looking at the M4 inside the game's own car materials (port 5194).
 *
 * It serves the repository root and opens the car-look viewer that the materials work keeps in dev/carlook
 * (read only, nothing there is changed), with a dependency cache of its own, so it never touches the cache
 * of anybody else's server. Used by shoot-m4.mjs, which starts and stops it.
 *
 *   npx vite --config scripts/car-m4/vite.viewer.config.ts --port 5194 --strictPort
 *   http://localhost:5194/dev/carlook/index.html?car=/assets/car/m4/strada-m4.glb&env=studio&view=front34
 */
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const threeWebGPU = fileURLToPath(new URL('../../node_modules/three/build/three.webgpu.js', import.meta.url));

export default defineConfig({
  root,
  cacheDir: fileURLToPath(new URL('./.vite', import.meta.url)),
  resolve: {
    alias: [{ find: /^three$/, replacement: threeWebGPU }],
  },
  server: {
    port: 5194,
    strictPort: true,
    hmr: false,
    watch: null,
  },
  optimizeDeps: { entries: ['dev/carlook/index.html'], exclude: ['three'] },
});
