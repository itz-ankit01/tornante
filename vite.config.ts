import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// three.js r188: the official examples map 'three' to the WebGPU build so that
// addons importing 'three' share one copy of three.core.js with 'three/webgpu'.
const threeWebGPU = fileURLToPath(new URL('./node_modules/three/build/three.webgpu.js', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [{ find: /^three$/, replacement: threeWebGPU }],
  },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: {
    target: 'es2022',
    sourcemap: true,
    chunkSizeWarningLimit: 2500,
  },
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
  },
});
