import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import tailwindcss from 'tailwindcss'
import { build } from 'vite'

const root = fileURLToPath(new URL('../..', import.meta.url))

/** One page on its own, perhaps with one module replaced. */
const buildPage = (name: string, replaced?: RegExp, by?: string) => build({
  configFile: false,
  root,
  base: `/${name}-test/`,
  publicDir: false,
  logLevel: 'warn',
  plugins: [vue(), {
    name: 'stand-in',
    enforce: 'pre',
    resolveId: source => replaced?.test(source) ? `${root}e2e/${name}/${by}` : null
  }],
  css: { postcss: { plugins: [tailwindcss({ content: ['./{pages,components}/**/*.vue'].map(path => root + path) })] } },
  build: { outDir: `${root}.output/${name}`, emptyOutDir: true, minify: false, rollupOptions: { input: `${root}e2e/${name}/main.ts`, output: { entryFileNames: 'main.js', assetFileNames: 'main[extname]', inlineDynamicImports: true } } }
})

/** Playwright's global setup: builds the pages of e2e/watching.spec.ts, e2e/nursery.spec.ts and e2e/roomNotice.spec.ts. */
export default async (): Promise<void> => {
  await buildPage('watching', /\/useMonitorViewer$/, 'viewer.ts')
  await buildPage('nursery', /^livekit-client$/, 'liveKit.ts')
  await buildPage('notice')
}
