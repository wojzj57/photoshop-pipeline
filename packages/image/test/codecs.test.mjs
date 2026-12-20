import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, copyFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { decodeImage, encodeImage, resizePixels } from '../dist/codecs.js'

const pixel = (image, x, y) => [
  ...image.data.subarray((y * image.width + x) * 4, (y * image.width + x + 1) * 4),
]

test('PNG lossless round trip preserves RGBA and byte offsets', async () => {
  const original = {
    width: 2,
    height: 2,
    data: new Uint8ClampedArray([220, 12, 50, 255, 11, 60, 200, 100, 0, 0, 0, 0, 255, 100, 0, 255]),
  }
  const bytes = await encodeImage(original, 'png')
  const padded = new Uint8Array(bytes.length + 7)
  padded.set(bytes, 3)
  const decoded = await decodeImage(padded.subarray(3, 3 + bytes.length))
  assert.equal(decoded.width, 2)
  assert.equal(decoded.height, 2)
  assert.deepEqual([...decoded.data], [...original.data])
})

test('transparent source color cannot bleed into visible pixels during resize', async () => {
  const original = { width: 2, height: 1, data: new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 0]) }
  const scaled = await resizePixels(original, 16, 1)
  assert.equal(scaled.width, 16)
  assert.ok([...scaled.data].some((_, i) => i % 4 === 3 && scaled.data[i] > 0 && scaled.data[i] < 255))
  for (let x = 0; x < 16; x++) {
    const [red, , blue, alpha] = pixel(scaled, x, 0)
    if (alpha > 0) {
      assert.ok(red >= 254, `red at ${x}`)
      assert.equal(blue, 0, `blue at ${x}`)
    }
  }
  assert.deepEqual(pixel(original, 1, 0), [0, 0, 255, 0])
})

test('JPEG applies white matte and WebP keeps format and dimensions', async () => {
  const original = { width: 32, height: 32, data: new Uint8ClampedArray(32 * 32 * 4) }
  for (let y = 0; y < 32; y++)
    for (let x = 0; x < 32; x++) {
      const offset = (y * 32 + x) * 4
      original.data.set(x < 16 ? [255, 0, 0, 0] : [0, 128, 0, 255], offset)
    }
  for (const format of ['jpeg', 'webp']) {
    const bytes = await encodeImage(original, format, 90)
    const decoded = await decodeImage(bytes)
    assert.deepEqual([decoded.width, decoded.height], [32, 32])
    if (format === 'jpeg') {
      const [r, g, b] = pixel(decoded, 1, 1)
      assert.ok(r > 240 && g > 240 && b > 240)
    } else {
      assert.equal(pixel(decoded, 1, 1)[3], 0)
    }
  }
})

test('invalid dimensions and unknown input formats fail clearly', async () => {
  await assert.rejects(
    resizePixels({ width: 1, height: 1, data: new Uint8ClampedArray(0) }, 2, 2),
    /Invalid RGBA/,
  )
  await assert.rejects(
    resizePixels({ width: 1, height: 1, data: new Uint8ClampedArray(4) }, 0, 2),
    /Invalid resize/,
  )
  await assert.rejects(
    resizePixels({ width: 1, height: 1, data: new Uint8ClampedArray(4) }, 32769, 1),
    /Invalid resize/,
  )
  await assert.rejects(
    resizePixels({ width: 1, height: 1, data: new Uint8ClampedArray(4) }, 10001, 10000),
    /Invalid resize/,
  )
  await assert.rejects(
    resizePixels({ width: 32769, height: 1, data: new Uint8ClampedArray(4) }, 2, 2),
    /Invalid RGBA/,
  )
  await assert.rejects(resizePixels({ width: 1, height: 1, data: new Uint8Array(4) }, 2, 2), /Invalid RGBA/)
  await assert.rejects(
    encodeImage({ width: 1, height: 1, data: new Uint8ClampedArray(4) }, 'png', 101),
    /quality/,
  )
  await assert.rejects(decodeImage(new Uint8Array([1, 2, 3])), /Unsupported image/)
})

test('zero quality is accepted by JPEG and WebP encoders', async () => {
  const data = new Uint8ClampedArray(8 * 8 * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = i % 256
    data[i + 1] = 100
    data[i + 2] = 240
    data[i + 3] = 255
  }
  const input = { width: 8, height: 8, data }
  for (const format of ['jpeg', 'webp']) {
    const encoded = await encodeImage(input, format, 0)
    assert.ok(encoded.length > 0)
    const decoded = await decodeImage(encoded)
    assert.equal(decoded.width, 8)
    assert.equal(decoded.height, 8)
  }
})

test('a raster subarray passes only its own pixels to resize and every encoder', async () => {
  const pixels = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 100, 255, 255, 0, 255])
  const backing = new Uint8ClampedArray(pixels.length + 11).fill(77)
  backing.set(pixels, 5)
  const tight = { width: 2, height: 2, data: pixels }
  const offset = { width: 2, height: 2, data: backing.subarray(5, 5 + pixels.length) }
  assert.equal(offset.data.byteOffset, 5)
  assert.deepEqual([...(await resizePixels(offset, 7, 9)).data], [...(await resizePixels(tight, 7, 9)).data])
  for (const format of ['png', 'jpeg', 'webp']) {
    const expected = await encodeImage(tight, format)
    const actual = await encodeImage(offset, format)
    assert.deepEqual([...(await decodeImage(actual)).data], [...(await decodeImage(expected)).data], format)
  }
  assert.deepEqual([...offset.data], [...pixels])
  assert.equal(backing[0], 77)
  assert.equal(backing.at(-1), 77)
})

test('WebP uses the non-SIMD encoder when SIMD is unavailable', () => {
  const moduleUrl = new URL('../dist/codecs.js', import.meta.url).href
  const program = `
    WebAssembly.validate = () => false
    const { encodeImage, decodeImage } = await import(${JSON.stringify(moduleUrl)})
    const image = {width:1,height:1,data:new Uint8ClampedArray([12,34,56,255])}
    const encoded = await encodeImage(image,'webp')
    const decoded = await decodeImage(encoded)
    if(decoded.width!==1||decoded.height!==1)throw Error('fallback failed')
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})

test('a missing SIMD asset fails instead of falling back to the other encoder', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'pipeline-codec-assets-'))
  try {
    await copyFile(new URL('../dist/wasm/webp_enc.wasm', import.meta.url), join(folder, 'webp_enc.wasm'))
    const moduleUrl = new URL('../dist/codecs.js', import.meta.url).href
    const program = `
      const { configureImageCodecs, encodeImage } = await import(${JSON.stringify(moduleUrl)})
      configureImageCodecs({wasmBaseUrl:${JSON.stringify(pathToFileURL(folder + '/').href)}})
      const image = {width:1,height:1,data:new Uint8ClampedArray([12,34,56,255])}
      try { await encodeImage(image,'webp'); process.exitCode=1 }
      catch (e) { if (e.code !== 'ENOENT') throw e }
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
