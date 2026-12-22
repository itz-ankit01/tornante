// Vite config for the audio bench only (port 5179, its own dependency cache so it never
// disturbs the game's dev server):
//   npx vite --config dev/audio/vite.config.ts            -> http://localhost:5179/dev/audio/
//   npx vite build --config dev/audio/vite.config.ts      -> bundles the bench (checks the worklet bundle)
import { mkdirSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { type Plugin, defineConfig } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const analysisDir = path.join(root, 'dev/audio/analysis');

/**
 * The bench's self-test (index.html?selftest=NAME) posts its result here, so a browser that no
 * script can drive (Safari without remote automation) can still report what it did:
 * POST /__audio-report?name=selftest-NAME  ->  dev/audio/analysis/selftest-NAME.json
 */
function reportSink(): Plugin {
  type Middlewares = { use(route: string, handler: (req: IncomingMessage, res: ServerResponse) => void): void };
  const install = (middlewares: Middlewares): void => {
    middlewares.use('/__audio-report', (req, res) => {
      // AUDIO_BENCH_LOG=1 lists the reports as they arrive (to see how far a browser nobody can script has got)
      if (process.env.AUDIO_BENCH_LOG) console.log(`[audio-report] ${req.method} ${req.url} from ${String(req.headers['user-agent']).slice(0, 80)}`);
      const name = new URL(req.url ?? '', 'http://localhost').searchParams.get('name') ?? '';
      if (req.method !== 'POST' || !/^[a-z0-9-]{1,60}$/.test(name)) {
        res.statusCode = 400;
        res.end('bad request');
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size < 4_000_000) chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          JSON.parse(text); // only well-formed JSON is kept
          mkdirSync(analysisDir, { recursive: true });
          writeFileSync(path.join(analysisDir, `${name}.json`), text);
          res.statusCode = 200;
          res.end('saved');
        } catch {
          res.statusCode = 400;
          res.end('not JSON');
        }
      });
    });
  };
  return {
    name: 'audio-report-sink',
    // the development server and the server of the production build both take reports
    configureServer(server) {
      install(server.middlewares);
    },
    configurePreviewServer(server) {
      install(server.middlewares);
    },
  };
}

export default defineConfig({
  root,
  cacheDir: path.join(root, 'node_modules/.vite-audio'),
  // the bench uses no files from public/ (all sound is synthesised); do not copy the game's assets
  publicDir: false,
  plugins: [reportSink()],
  server: { port: 5179, strictPort: true },
  preview: { port: 5179, strictPort: true },
  optimizeDeps: { entries: ['dev/audio/index.html'] },
  build: {
    target: 'es2022',
    // under node_modules so a stray build never shows up in git
    outDir: process.env.AUDIO_BENCH_OUT ?? path.join(root, 'node_modules/.vite-audio/bench'),
    emptyOutDir: true,
    rollupOptions: { input: path.join(root, 'dev/audio/index.html') },
  },
});
