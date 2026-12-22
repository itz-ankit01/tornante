/**
 * Type shim for Node built-in modules.
 *
 * `@types/node` is not installed and tsconfig.json targets the browser (`types: ["vite/client"]`),
 * yet the project type-check also covers Node-side files: vite.config.ts (`node:url`), Playwright
 * specs and some Vitest helpers (`node:fs`, `node:path`). This pattern declaration types those
 * imports as `any` so `npm run typecheck` passes without touching package.json or tsconfig.json.
 *
 * It is safe to keep after `@types/node` is added: exact module declarations always take
 * precedence over a wildcard pattern, so the real Node types win automatically.
 */
declare module 'node:*';
