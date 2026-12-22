// One config for the alternative car's tools (nothing here is used by the game build):
//   contract test (game binder, read-only use of src/car):
//     PATH="$PWD/tools/node/bin:$PATH" npx vitest run --config scripts/car-alt/vitest.config.ts
//   in-engine viewer on port 5177 (stop it when done):
//     PATH="$PWD/tools/node/bin:$PATH" npx vite --config scripts/car-alt/vitest.config.ts
//     -> http://localhost:5177/scripts/car-alt/viewer.html
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const threeWebGPU = fileURLToPath(new URL('../../node_modules/three/build/three.webgpu.js', import.meta.url));

export default defineConfig({
  root,
  // own optimizer cache, so that this server never touches the game's dev-server cache
  cacheDir: fileURLToPath(new URL('./.vite', import.meta.url)),
  resolve: {
    alias: [{ find: /^three$/, replacement: threeWebGPU }],
  },
  server: { port: 5177, strictPort: true },
  test: {
    include: ['scripts/car-alt/**/*.test.ts'],
    environment: 'node',
  },
});
