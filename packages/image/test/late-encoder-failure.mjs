// Shared #4 late-encoder-failure case for Node.js and the browser module Worker.
// The first JPEG artifact must actually be encoded by the same SDK instance that
// later fails to load the PNG encoder; no separate encode stands in for it.
import { mkdtemp, copyFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const LATE_FAILURE_YAML = `id: later-encoder
outputs:
  - id: first
    name: A
    file: first.jpg
  - id: second
    name: A
    preservePngResolution: true
    file: second.png
`

export const lateFailureDocument = () => ({
  width: 16,
  height: 16,
  imageResources: { resolutionInfo: { horizontalResolution: 72, verticalResolution: 144 } },
  children: [{ id: 1, name: 'A', left: 1, top: 2, right: 9, bottom: 10 }],
})

export const lateFailureRenderer = (api) =>
  api.createRenderer({
    render: ({ area }) => ({
      width: area.width,
      height: area.height,
      data: new Uint8ClampedArray(area.width * area.height * 4).fill(200),
    }),
  })

const WASM_ASSETS = [
  'mozjpeg_enc.wasm',
  'mozjpeg_dec.wasm',
  'squoosh_resize_bg.wasm',
  'webp_enc.wasm',
  'webp_enc_simd.wasm',
  'webp_dec.wasm',
]

/**
 * Node-only setup: a fresh WASM directory with every codec asset except
 * squoosh_png_bg.wasm. Call configureImageCodecs before the first codec call.
 * Returns the directory's cleanup function.
 */
export async function withoutPngWasm(wasmDir, configure) {
  const folder = await mkdtemp(join(tmpdir(), 'png-missing-'))
  try {
    const src = pathToFileURL(wasmDir.replace(/\\/g, '/').replace(/\/?$/, '/')).href
    for (const name of WASM_ASSETS) await copyFile(new URL(name, src), join(folder, name))
    configure(pathToFileURL(folder.replace(/\\/g, '/') + '/').href)
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    throw error
  }
  return async () => rm(folder, { recursive: true, force: true })
}

/**
 * Observe the codec calls of `run` without a global shim: the counted build's
 * own wrapper records each completed encode in module-local state, exposed via
 * the same `snapshot`/`delta` helpers used by codec-counts.test.mjs.
 */
export async function countEncodes(snapshot, delta, run) {
  const before = snapshot()
  const value = await run()
  return { ...value, calls: delta(before, snapshot()) }
}
