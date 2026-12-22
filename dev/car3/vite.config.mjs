// Vite config for the coupe viewer only: same aliases as the game's config, but its own cache
// directory and port so it never collides with another dev server running on this project.
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const at = (p) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: at('../..'),
  publicDir: at('../../public'),
  cacheDir: at('./.vite'),
  resolve: {
    alias: [{ find: /^three$/, replacement: at('../../node_modules/three/build/three.webgpu.js') }],
  },
  server: { port: 5181, strictPort: true },
});
