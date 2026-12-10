import { defineConfig } from 'vitest/config';

// Cloudflare Pages sets CF_PAGES_COMMIT_SHA when it builds; feedback quotes it.
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const buildId = env.CF_PAGES_COMMIT_SHA ? env.CF_PAGES_COMMIT_SHA.slice(0, 7) : '';

export default defineConfig({
  define: buildId ? { 'import.meta.env.VITE_BUILD_ID': JSON.stringify(buildId) } : {},
  build: {
    rolldownOptions: {
      // Two pages: the app, and the method page built from METHOD.md (served at /method).
      input: { main: 'index.html', method: 'method.html' },
    },
  },
  test: {
    include: ['tests/**/*.spec.ts'],
    environment: 'node',
    // Let tests read styles.css as text (tests/lift/wording.spec.ts checks the status colours).
    css: { include: [/styles\.css/] },
  },
});
