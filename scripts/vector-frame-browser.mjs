import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { roundTripBytes, overlapBytes, visibleMarkerBytes } from '../packages/core/test/helpers/vector-frame.mjs'

/** Bundle the #2 helper and scenario into plain browser ESM, with ag-psd shared. */
export async function attachVectorFrame(resources, root, browserRoot) {
  const helper = await build({
    entryPoints: [resolve(root, 'packages/core/test/helpers/vector-frame.mjs')],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    write: false,
    plugins: [
      {
        name: 'shared-ag-psd',
        setup(plugin) {
          plugin.onResolve({ filter: /^ag-psd$/ }, () => ({ path: '/ag-psd.mjs', external: true }))
        },
      },
    ],
  })
  resources.set('/vector-frame-helper.mjs', {
    bytes: Buffer.from(helper.outputFiles[0].text.replace(/from "\.\/ag-psd\.mjs"/g, 'from "/ag-psd.mjs"')),
    type: 'text/javascript',
  })
  resources.set('/vector-frame.mjs', {
    bytes: await readFile(resolve(root, 'packages/ag-psd/test/vector-frame-cross-platform.mjs')),
    type: 'text/javascript',
  })
  resources.set('/vector-frame-ag-psd.mjs', {
    bytes: await readFile(resolve(browserRoot, 'ag-psd.mjs')),
    type: 'text/javascript',
  })
  resources.set('/vector-frame.psd', { bytes: roundTripBytes(), type: 'application/octet-stream' })
  resources.set('/vector-frame-overlap.psd', { bytes: overlapBytes(), type: 'application/octet-stream' })
  // D: a real PSD whose marker and both parent groups are visible.
  resources.set('/vector-frame-visible-marker.psd', { bytes: visibleMarkerBytes(), type: 'application/octet-stream' })
}
