// Contract test of the M4 (nothing here is used by the game build):
//   PATH="$PWD/tools/node/bin:$PATH" npx vitest run --config scripts/car-m4/vitest.config.ts
//   STRADA_M4_GLB=work/car-m4/adapt/out/strada-m4.glb (path from the repository root) checks another build
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const threeWebGPU = fileURLToPath(new URL('../../node_modules/three/build/three.webgpu.js', import.meta.url));

export default defineConfig({
  root,
  // a cache of its own, so that this never touches the game's dev-server cache
  cacheDir: fileURLToPath(new URL('./.vite', import.meta.url)),
  resolve: {
    alias: [{ find: /^three$/, replacement: threeWebGPU }],
  },
  test: {
    include: ['scripts/car-m4/**/*.test.ts'],
    environment: 'node',
  },
});
