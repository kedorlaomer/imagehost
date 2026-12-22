import react from '@vitejs/plugin-react'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'

/**
 * The album page is written out by a Netlify Function, which has to name the bundle it
 * loads. That bundle therefore keeps a fixed name instead of a hashed one, and
 * `netlify.toml` keeps it out of the long-lived cache of `/assets/*`.
 *
 * The names the function uses are written next to it as it is built, so that the two can
 * never drift apart.
 */
function albumAssetNames(): Plugin {
  const script = '/album.js'
  const css = '/album.css'
  return {
    name: 'album-asset-names',
    apply: 'build',
    writeBundle() {
      writeFileSync(
        resolve('netlify/lib/album-assets.ts'),
        `// Where the app that makes an album page interactive is built to. Written by\n` +
          `// \`vite.config.ts\` on every \`npm run build\`, before the functions are bundled; the\n` +
          `// names are fixed rather than hashed because this file has to name them.\n` +
          `export default {\n  script: '${script}',\n  css: '${css}',\n}\n`,
      )
    },
  }
}

export default defineConfig({
  plugins: [react(), albumAssetNames()],
  build: {
    rollupOptions: {
      output: {
        entryFileNames: 'album.js',
        // Only the stylesheet the page links to gets a fixed name; anything else a build
        // emits keeps its hash.
        assetFileNames: (info) => (info.names?.[0] === 'index.css' ? 'album.css' : 'assets/[name]-[hash][extname]'),
      },
    },
  },
})
