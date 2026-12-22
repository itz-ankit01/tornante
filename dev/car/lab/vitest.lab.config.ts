// Lab runner for car-lane experiments (not part of `npm test`):
//   dev/car/lab/run.sh <name>      e.g.  dev/car/lab/run.sh straight
// or
//   npx vitest run --config dev/car/lab/vitest.lab.config.ts <name> --reporter=verbose
import { defineConfig } from 'vitest/config';

const path = (relative: string): string => decodeURIComponent(new URL(relative, import.meta.url).pathname);

export default defineConfig({
  root: path('../../..'),
  // three.js r188: map 'three' to the WebGPU build, as the project's own config does
  resolve: { alias: [{ find: /^three$/, replacement: path('../../../node_modules/three/build/three.webgpu.js') }] },
  test: {
    include: ['dev/car/lab/**/*.lab.ts'],
    environment: 'node',
    testTimeout: 900000,
    cache: false,
  },
});
