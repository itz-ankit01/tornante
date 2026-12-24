import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { GAME_TITLE } from './src/config/brand';

// three.js r188: the official examples map 'three' to the WebGPU build so that
// addons importing 'three' share one copy of three.core.js with 'three/webgpu'.
const threeWebGPU = fileURLToPath(new URL('./node_modules/three/build/three.webgpu.js', import.meta.url));

/**
 * The card a shared link shows. Its picture needs a full address: scripts/deploy-play.sh gives
 * the site's in SITE_URL; a plain build falls back to the site's own root.
 */
const shareCard = {
  name: 'share-card',
  transformIndexHtml() {
    const site = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env['SITE_URL'];
    const tag = (attrs: Record<string, string>) => ({ tag: 'meta', attrs, injectTo: 'head' as const });
    const text = 'Drive a mountain road round an alpine lake at sunset. No download: it runs in your browser.';
    return [
      tag({ property: 'og:type', content: 'website' }),
      tag({ property: 'og:title', content: GAME_TITLE }),
      tag({ property: 'og:description', content: text }),
      tag({ property: 'og:image', content: `${site ?? '/'}share.jpg` }),
      tag({ property: 'og:image:width', content: '1200' }),
      tag({ property: 'og:image:height', content: '630' }),
      ...(site === undefined ? [] : [tag({ property: 'og:url', content: site })]),
      tag({ name: 'twitter:card', content: 'summary_large_image' }),
    ];
  },
};

export default defineConfig({
  plugins: [shareCard],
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
