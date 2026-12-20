import './assets.mjs'
import { build } from 'esbuild'
import { resolve } from 'node:path'

const agPsdExports = ['readPsd', 'writePsdUint8Array', 'initializeCanvas']

await build({
  stdin: {
    contents: [
      "export * from '@photoshop-pipeline/image'",
      "export * from '@photoshop-pipeline/core'",
      "export * from '@photoshop-pipeline/runtime'",
      `export { ${agPsdExports.join(', ')} } from 'ag-psd'`,
    ].join('\n'),
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  minify: true,
  outfile: 'dist/browser/pipeline.mjs',
})

// The adapter bundle shares the reader and runtime modules with pipeline.mjs so
// error classes and reader state stay identical across both entry points.
await build({
  entryPoints: ['packages/ag-psd/browser.mjs'],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  minify: true,
  outfile: 'dist/browser/ag-psd.mjs',
  plugins: [
    {
      name: 'shared-pipeline',
      setup(build) {
        build.onResolve({ filter: /^@photoshop-pipeline\/(core|image|runtime)$/ }, () => ({
          path: './pipeline.mjs',
          external: true,
        }))
        build.onResolve({ filter: /^ag-psd$/ }, () => ({
          path: 'shared-ag-psd',
          namespace: 'pipeline',
        }))
        build.onResolve({ filter: /^\.\/pipeline\.mjs$/, namespace: 'pipeline' }, () => ({
          path: './pipeline.mjs',
          external: true,
        }))
        build.onLoad({ filter: /^shared-ag-psd$/, namespace: 'pipeline' }, () => ({
          contents: `export { ${agPsdExports.join(', ')} } from './pipeline.mjs'`,
          resolveDir: resolve('dist/browser'),
          loader: 'js',
        }))
      },
    },
  ],
})
