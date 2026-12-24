import { defineConfig } from 'vitest/config'

// `logic` tests call functions directly; `api` tests send requests to the Netlify Functions,
// with Netlify's own local Blobs server as storage (see tests/support/site.ts).
export default defineConfig({
  test: {
    silent: 'passed-only',
    projects: [
      { test: { name: 'logic', include: ['tests/logic/**/*.test.ts'] } },
      { test: { name: 'api', include: ['tests/api/**/*.test.ts'], setupFiles: ['tests/support/setup-api.ts'] } },
    ],
    coverage: { include: ['shared/**', 'netlify/**', 'src/**'], reporter: ['text', 'html'] },
  },
})
