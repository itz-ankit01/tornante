// The render sandbox on its own server:  npx vite --config dev/render/vite.config.ts
// Same settings as the game's config, on the render lane's port, with a dependency cache of its
// own (several dev servers in one folder otherwise share node_modules/.vite and serve two
// generations of three.js at once) and a watcher that ignores what other lanes write while a
// capture runs: a page reload in the middle of a measurement is worse than a stale asset.
import { mergeConfig } from 'vite';
import base from '../../vite.config.ts';

export default mergeConfig(base, {
  cacheDir: 'node_modules/.vite-render',
  server: {
    port: 5184,
    strictPort: true,
    // no hot reload: other lanes edit src/ all the time, and a capture must not be reloaded
    // under its feet (every capture opens a fresh page anyway)
    hmr: false,
    watch: { ignored: ['**/work/**', '**/test-results/**', '**/docs/**', '**/public/**', '**/tools/**', '**/reference images/**', '**/dist/**', '**/scripts/**', '**/tests/**'] },
  },
});
