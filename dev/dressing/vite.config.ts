// The kit's dev pages on their own server:  npx vite --config dev/dressing/vite.config.ts
// Same settings as the game's config, on the lane's port, with two differences that matter when
// several dev servers and several people (or agents) work in one folder:
//  - a dependency cache of its own. Servers otherwise share node_modules/.vite, and when one of
//    them re-optimises three.js the others serve two generations of it at once (two copies of
//    every node class — "getCacheKey is not a function").
//  - no hot reload unless asked for (DRESSING_HMR=1). The screenshot and measurement scripts hold
//    a page for a minute or two, and Vite reloads every open page whenever any file under the
//    project root changes — somebody else's file included — which kills them mid-run. Without
//    hot reload a page still gets the current code each time it is loaded.
import { mergeConfig } from 'vite';
import base from '../../vite.config.ts';

// (the project's tsconfig carries no Node types, so the environment is read without them)
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

export default mergeConfig(base, {
  cacheDir: 'node_modules/.vite-dressing',
  server: { port: 5180, strictPort: true, hmr: env.DRESSING_HMR === '1' },
});
