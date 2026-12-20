import resize, { initResize } from '@jsquash/resize'
import encodePng, { init as initPngEncode } from '@jsquash/png/encode.js'
import decodePng, { init as initPngDecode } from '@jsquash/png/decode.js'
import encodeJpeg, { init as initJpegEncode } from '@jsquash/jpeg/encode.js'
import decodeJpeg, { init as initJpegDecode } from '@jsquash/jpeg/decode.js'
import encodeWebp, { init as initWebpEncode } from '@jsquash/webp/encode.js'
import decodeWebp, { init as initWebpDecode } from '@jsquash/webp/decode.js'

import { assertRaster, validDimensions, type Raster } from './raster.js'
import { writePngOptions } from './png-chunks.js'
import { pixelsPerMetre, type PngEncodeOptions, type PixelsPerMetre } from './resolution.js'

export type ImageFormat = 'png' | 'jpeg' | 'webp'

let assetBaseUrl = new URL('./wasm/', import.meta.url)
let initialized = false
const loaded = new Map<string, Promise<WebAssembly.Module>>()
const ready = new Map<string, Promise<void>>()

/** Configure the location of bundled WASM files before the first codec call. */
export function configureImageCodecs(options: { wasmBaseUrl: string | URL }): void {
  if (initialized) throw new Error('Image codecs have already been initialized')
  const url =
    typeof options.wasmBaseUrl === 'string'
      ? new URL(options.wasmBaseUrl, import.meta.url)
      : new URL(options.wasmBaseUrl.href)
  assetBaseUrl = url.href.endsWith('/') ? url : new URL(url.href + '/')
}

async function loadWasm(name: string): Promise<WebAssembly.Module> {
  let pending = loaded.get(name)
  if (!pending) {
    initialized = true
    pending = (async () => {
      const url = new URL(name, assetBaseUrl)
      let bytes: Uint8Array
      if (url.protocol === 'file:' && typeof process !== 'undefined' && process.versions?.node) {
        // Keep the Node-only module out of browser bundles.
        const moduleName = 'node:fs/promises'
        const fs = await import(moduleName)
        bytes = await fs.readFile(url)
      } else {
        const response = await fetch(url)
        if (!response.ok) throw new Error(`Could not load image WASM ${name} (${response.status})`)
        bytes = new Uint8Array(await response.arrayBuffer())
      }
      return WebAssembly.compile(new Uint8Array(bytes).buffer)
    })()
    loaded.set(name, pending)
    void pending.catch(() => {
      if (loaded.get(name) === pending) loaded.delete(name)
    })
  }
  return pending
}

function initialize(name: string, start: () => Promise<unknown>): Promise<void> {
  let pending = ready.get(name)
  if (!pending) {
    pending = Promise.resolve()
      .then(start)
      .then(() => undefined)
    ready.set(name, pending)
    void pending.catch(() => {
      if (ready.get(name) === pending) ready.delete(name)
    })
  }
  return pending
}

function imageData(input: Raster): ImageData {
  // The resize and PNG codecs read data.buffer without respecting a view's
  // byteOffset. Give them a tight buffer for subarrays and shared memory.
  const data = input.data
  const exact =
    data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer
  return {
    width: input.width,
    height: input.height,
    data: exact ? data : new Uint8ClampedArray(data),
  } as ImageData
}

function rasterFrom(data: ImageData): Raster {
  assertRaster(data)
  return { width: data.width, height: data.height, data: new Uint8ClampedArray(data.data) }
}

function exactBuffer(data: Uint8Array): ArrayBuffer {
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
}

export async function resizePixels(input: Raster, width: number, height: number): Promise<Raster> {
  assertRaster(input)
  if (!validDimensions(width, height)) {
    throw new RangeError('Invalid resize dimensions')
  }
  await initialize('resize', async () => initResize(await loadWasm('squoosh_resize_bg.wasm')))
  const result = await resize(imageData(input), {
    width,
    height,
    method: 'lanczos3',
    fitMethod: 'stretch',
    premultiply: true,
    linearRGB: false,
  })
  return rasterFrom(result)
}

function jpegWhiteMatte(input: Raster): Raster {
  const data = new Uint8ClampedArray(input.data.length)
  for (let i = 0; i < data.length; i += 4) {
    const alpha = input.data[i + 3]! / 255
    for (let channel = 0; channel < 3; channel++) {
      data[i + channel] = input.data[i + channel]! * alpha + 255 * (1 - alpha)
    }
    data[i + 3] = 255
  }
  return { width: input.width, height: input.height, data }
}

async function initializeWebpEncoder(): Promise<void> {
  await initialize('webp-encode', async () => {
    // Use the same feature probe as the upstream encoder. Asset errors must
    // propagate instead of silently selecting another build.
    const supportsSimd = WebAssembly.validate(
      new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253,
        98, 11,
      ]),
    )
    const wasm = await loadWasm(supportsSimd ? 'webp_enc_simd.wasm' : 'webp_enc.wasm')
    // The upstream declaration omits the documented WebAssembly.Module overload.
    await (initWebpEncode as unknown as (module: WebAssembly.Module) => Promise<unknown>)(wasm)
  })
}

export async function encodeImage(
  input: Raster,
  format: ImageFormat,
  quality = 90,
  png?: PngEncodeOptions,
): Promise<Uint8Array> {
  assertRaster(input)
  if (!Number.isInteger(quality) || quality < 0 || quality > 100) {
    throw new RangeError('Image quality must be an integer from 0 to 100')
  }
  if (format !== 'png' && png !== undefined)
    throw new TypeError('PNG options are only valid for PNG encoding')
  // Read the declared property directly: a class instance may expose
  // resolution through a prototype getter rather than an own enumerable key.
  // Resolve and freeze the integer pair before the first await.
  const resolution = png?.resolution
  const color = png?.color
  const ppm: PixelsPerMetre | undefined = resolution === undefined ? undefined : pixelsPerMetre(resolution)
  const pngOptions = ppm === undefined && color === undefined ? undefined : { ...(ppm === undefined ? {} : { ppm }), ...(color === undefined ? {} : { color }) }
  switch (format) {
    case 'png': {
      await initialize('png-encode', async () => initPngEncode(await loadWasm('squoosh_png_bg.wasm')))
      const encoded = new Uint8Array(await encodePng(imageData(input)))
      return pngOptions ? writePngOptions(encoded, pngOptions) : encoded
    }
    case 'jpeg': {
      await initialize('jpeg-encode', async () => {
        const module = await loadWasm('mozjpeg_enc.wasm')
        await (initJpegEncode as unknown as (module: WebAssembly.Module) => Promise<unknown>)(module)
      })
      return new Uint8Array(await encodeJpeg(imageData(jpegWhiteMatte(input)), { quality }))
    }
    case 'webp': {
      await initializeWebpEncoder()
      return new Uint8Array(await encodeWebp(imageData(input), { quality }))
    }
    default:
      throw new Error(`Unsupported image format: ${format as string}`)
  }
}

function detectFormat(input: Uint8Array): ImageFormat {
  if (
    input.length >= 8 &&
    input[0] === 137 &&
    input[1] === 80 &&
    input[2] === 78 &&
    input[3] === 71 &&
    input[4] === 13 &&
    input[5] === 10 &&
    input[6] === 26 &&
    input[7] === 10
  )
    return 'png'
  if (input.length >= 3 && input[0] === 255 && input[1] === 216 && input[2] === 255) return 'jpeg'
  if (
    input.length >= 12 &&
    String.fromCharCode(...input.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...input.subarray(8, 12)) === 'WEBP'
  )
    return 'webp'
  throw new Error('Unsupported image format')
}

export async function decodeImage(input: Uint8Array): Promise<Raster> {
  const format = detectFormat(input)
  const buffer = exactBuffer(input)
  switch (format) {
    case 'png': {
      await initialize('png-decode', async () => initPngDecode(await loadWasm('squoosh_png_bg.wasm')))
      return rasterFrom(await decodePng(buffer))
    }
    case 'jpeg': {
      await initialize('jpeg-decode', async () => {
        const module = await loadWasm('mozjpeg_dec.wasm')
        await (initJpegDecode as unknown as (module: WebAssembly.Module) => Promise<unknown>)(module)
      })
      return rasterFrom(await decodeJpeg(buffer))
    }
    case 'webp': {
      await initialize('webp-decode', async () => {
        const module = await loadWasm('webp_dec.wasm')
        await (initWebpDecode as unknown as (module: WebAssembly.Module) => Promise<unknown>)(module)
      })
      return rasterFrom(await decodeWebp(buffer))
    }
  }
}
