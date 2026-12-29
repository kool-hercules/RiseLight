import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import tailwindcss from 'tailwindcss'
import { build } from 'vite'

const root = fileURLToPath(new URL('../..', import.meta.url))
export const BUILT = `${root}.output/watching`

/** Playwright's global setup: builds the page of e2e/watching.spec.ts. */
export default async (): Promise<void> => {
  await build({
    configFile: false,
    root,
    base: '/watching-test/',
    publicDir: false,
    logLevel: 'warn',
    plugins: [vue(), {
      name: 'fake-viewer',
      enforce: 'pre',
      resolveId: source => /\/useMonitorViewer$/.test(source) ? `${root}e2e/watching/viewer.ts` : null
    }],
    css: { postcss: { plugins: [tailwindcss({ content: ['./{pages,components}/**/*.vue'].map(path => root + path) })] } },
    build: { outDir: BUILT, emptyOutDir: true, minify: false, rollupOptions: { input: `${root}e2e/watching/main.ts`, output: { entryFileNames: 'main.js', assetFileNames: 'main[extname]', inlineDynamicImports: true } } }
  })
}
