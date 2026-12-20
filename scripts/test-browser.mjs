import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { build } from 'esbuild'
import { buildCountedSdk } from '../packages/image/test/codec-counts.mjs'
import { LATE_FAILURE_YAML, lateFailureDocument } from '../packages/image/test/late-encoder-failure.mjs'
import {
  runCodecCountScenario,
  sourceBytes,
  expectRect,
  sample,
  psd,
  WIDTH,
  HEIGHT,
  VISIBLE,
  TRANSPARENT_RGB,
} from '../packages/image/test/codec-count-scenario.mjs'
import { exerciseDirectionalTrim, yaml as trimYaml, multiYaml } from '../packages/image/test/trim-cross-platform.mjs'
import * as image from '@photoshop-pipeline/image'
import {
  runAcceptance, EXPECTATIONS, ACCEPTANCE_YAML, psdWithResolution, resourceBytesFromPsd,
  readPhys, stripPhys, parsePng, EXPECTED_RGBA, ICC_ZLIB,
} from './resolution-acceptance.mjs'
import { fixedSamples } from './resolution-samples.mjs'
import { resolutionResource } from './resolution-acceptance.mjs'
import * as core from '@photoshop-pipeline/core'
import * as runtime from '@photoshop-pipeline/runtime'
import { readPsd, writePsdUint8Array } from 'ag-psd'
import { createFixture, createEmbeddedFixture, createFlatFixture } from '../packages/ag-psd/test/fixture.mjs'
import { attachVectorFrame } from './vector-frame-browser.mjs'
import { exerciseVectorFrame } from '../packages/ag-psd/test/vector-frame-cross-platform.mjs'
import * as vectorHelper from '../packages/core/test/helpers/vector-frame.mjs'
import { psdRenderer } from '../packages/ag-psd/dist/index.js'
import { runTextScenario } from '../packages/ag-psd/test/text-scenario.mjs'
import { verifyTextOutcome } from './text-acceptance.mjs'

// A test-only build of the real SDK whose jSquash PNG codecs are wrapped with
// counters; the public browser bundle is untouched.
async function exerciseCodecCounts(api) {
  return runCodecCountScenario(api, { bytes: sourceBytes })
}

const root = resolve(import.meta.dirname, '..')
const browserRoot = resolve(root, 'dist/browser')

// The internal chunk writer and its dependency are bundled into a test-only
// in-memory ESM. The formal build and public exports stay unchanged.
const writerBundle = await build({
  stdin: {
    contents: [
      "export { writePngOptions } from './packages/image/src/png-chunks.ts'",
      "export { pixelsPerMetre } from './packages/image/src/resolution.ts'",
    ].join('\n'),
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  platform: 'neutral',
  format: 'esm',
  target: 'es2022',
  write: false,
})
const writerSource = writerBundle.outputFiles[0].text
const internalWriter = await import('data:text/javascript;base64,' + Buffer.from(writerSource).toString('base64'))

// One shared set of fixed, independently constructed PNG samples.
const writerSamples = fixedSamples()
// Sentinels around each sample prove a non-zero byteOffset is respected in the Worker.
const sampleArgs = writerSamples.map(([id, bytes, mode, request]) => [id, Array.from(bytes), mode, request ?? true])

function inputImage() {
  const width = 9
  const height = 5
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4
      data[offset] = x * 25
      data[offset + 1] = y * 47
      data[offset + 2] = 199
      data[offset + 3] = x === 0 || x === width - 1 ? 0 : x * 21 + y * 9
    }
  }
  return { width, height, data }
}

async function exercise(api, input, reader) {
  const hash = async (value) => {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (x) =>
      x.toString(16).padStart(2, '0'),
    ).join('')
  }
  const edits = [
    { crop: { x: 1, y: 0, width: 7, height: 5 } },
    {
      resize: { width: 24, height: 24, fit: 'contain', position: { x: 'left', y: 'center' } },
    },
  ]
  const rasters = await api.applyEdits(input, edits)
  if (rasters.length !== 1 || rasters[0].width !== 24 || rasters[0].height !== 24)
    throw new Error('Image geometry mismatch')
  const rawHash = await hash(rasters[0].data)
  const formats = {}
  for (const format of ['png', 'jpeg', 'webp']) {
    const encoded = await api.encodeImage(rasters[0], format, 90)
    const decoded = await api.decodeImage(encoded)
    if (decoded.width !== 24 || decoded.height !== 24) throw new Error(format + ' dimensions mismatch')
    formats[format] = { hash: await hash(decoded.data) }
  }
  if (formats.png.hash !== rawHash) throw new Error('PNG changed pixels')

  const pipeline = api.parsePipeline(`
id: browser-parity
script: ./hooks.mjs
outputs:
  - id: icon
    name: Icons
    each: { type: image, match: "/^item$/i" }
    with: { name: "标记_{name}" }
    file: "{folder}/{name}.png"
    edit:
      - resize: { width: 24, height: 24, fit: contain, position: { x: left, y: center } }
`)
  const psd = reader.readPsd(
    reader.writePsdUint8Array({
      width: input.width,
      height: input.height,
      children: [
        {
          id: 100,
          name: 'Icons',
          children: [
            { id: 101, name: 'Item', left: 0, top: 0, imageData: input },
            { id: 102, name: 'Other', left: 0, top: 0, imageData: input },
          ],
        },
        { id: 103, name: '标记_Item', left: 0, top: 0, imageData: input, hidden: true },
      ],
    }),
    { useRawData: true, skipThumbnail: true, skipCompositeImageData: true },
  )
  const scripts = { './hooks.mjs': { variables: () => ({ folder: 'icons' }) } }
  const engine = api.createPipeline(pipeline, {
    scripts,
  })
  const validation = await engine.validate(psd)
  if (validation.diagnostics.some((d) => d.severity === 'error'))
    throw new Error('Validation rejected the pipeline')
  const renderer = api.createRenderer({
    async render(request) {
      if (
        request.source !== 'layer' ||
        request.layer.id !== 101 ||
        request.area.width !== input.width ||
        request.area.height !== input.height
      )
        throw new Error('Wrong render target')
      return input
    },
  })
  const result = await engine.run(psd, { renderer })
  if (result.status !== 'succeeded' || result.artifacts.length !== 1) throw new Error('Runtime failed')
  const artifact = result.artifacts[0]
  if (artifact.name !== 'icons/Item.png' || artifact.width !== 24 || artifact.height !== 24)
    throw new Error('Runtime artifact mismatch')
  return {
    rawHash,
    formats,
    pipeline: {
      name: artifact.name,
      mediaType: artifact.mediaType,
      decodedHash: await hash((await api.decodeImage(artifact.data)).data),
    },
  }
}

const resources = new Map()
const fixtures = [createFixture(), createEmbeddedFixture(), createFlatFixture()].map(
  ({ bytes, yaml }, index) => {
    const url = `/fixture-${index}.psd`
    resources.set(url, { bytes, type: 'application/octet-stream' })
    return { url, yaml }
  },
)
resources.set('/ag-psd.mjs', {
  bytes: await readFile(resolve(browserRoot, 'ag-psd.mjs')),
  type: 'text/javascript',
})
resources.set('/test-psd.mjs', {
  bytes: await readFile(resolve(root, 'packages/ag-psd/test/browser.mjs')),
  type: 'text/javascript',
})
resources.set('/pipeline.mjs', {
  bytes: await readFile(resolve(browserRoot, 'pipeline.mjs')),
  type: 'text/javascript',
})
// Register ownership of the isolated build immediately: any later failure
// (WASM read, listen error, browser work) must still reclaim its temp directory.
let countedBuild
let browser
let listening = false
const acquired = []
const server = createServer((request, response) => {
  const pathname = new URL(request.url, 'http://127.0.0.1').pathname
  if (pathname === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><title>Browser parity</title>')
    return
  }
  const resource = resources.get(pathname)
  if (!resource) {
    response.writeHead(404)
    response.end()
    return
  }
  response.writeHead(200, { 'Content-Type': resource.type })
  response.end(resource.bytes)
})
try {
countedBuild = await buildCountedSdk({
  platform: 'browser',
  // Cleanup regression gives the subprocess an isolated temp root.
  tempRoot: process.env.PIPELINE_TEST_TEMP_ROOT,
})
acquired.push(countedBuild)
resources.set('/codec-counts.mjs', {
  bytes: countedBuild.bytes,
  type: 'text/javascript',
})
resources.set('/internal-writer.mjs', { bytes: Buffer.from(writerSource), type: 'text/javascript' })
resources.set('/resolution-acceptance.mjs', {
  bytes: await readFile(resolve(root, 'scripts/resolution-acceptance.mjs')),
  type: 'text/javascript',
})
resources.set('/resolution-samples.mjs', {
  bytes: await readFile(resolve(root, 'scripts/resolution-samples.mjs')),
  type: 'text/javascript',
})
resources.set('/text-scenario.mjs', {
  bytes: await readFile(resolve(root, 'packages/ag-psd/test/text-scenario.mjs')),
  type: 'text/javascript',
})
resources.set('/text-acceptance.mjs', {
  bytes: await readFile(resolve(root, 'scripts/text-acceptance.mjs')),
  type: 'text/javascript',
})
resources.set('/packages/core/test/helpers/resolution.mjs', {
  bytes: await readFile(resolve(root, 'packages/core/test/helpers/resolution.mjs')),
  type: 'text/javascript',
})
for (const name of ['squoosh_resize_bg.wasm','mozjpeg_enc.wasm','mozjpeg_dec.wasm','webp_enc.wasm','webp_enc_simd.wasm','webp_dec.wasm']) {
  resources.set('/wasm-no-png/' + name, { bytes: await readFile(resolve(browserRoot, 'wasm', name)), type: 'application/wasm' })
}
resources.set('/resolution-samples.json', {
  bytes: Buffer.from(JSON.stringify(sampleArgs)),
  type: 'application/json',
})
resources.set('/resolution-psd.bin', {
  bytes: Buffer.from(psdWithResolution(300, 300, { xUnit: 1, yUnit: 2 })),
  type: 'application/octet-stream',
})
await attachVectorFrame(resources, root, browserRoot)
resources.set('/exercise.mjs', {
  bytes: Buffer.from(`import * as api from './pipeline.mjs'
import { readPsd, writePsdUint8Array, psdRenderer } from './ag-psd.mjs'
import { exercisePsd } from './test-psd.mjs'
import * as internalWriter from './internal-writer.mjs'
import { runAcceptance } from './resolution-acceptance.mjs'
import { exerciseVectorFrame } from './vector-frame.mjs'
import * as vectorHelper from './vector-frame-helper.mjs'
import { runTextScenario } from './text-scenario.mjs'
const exercise = ${exercise.toString()}
const exerciseCodecCounts = ${exerciseCodecCounts.toString()}
const runCodecCountScenario = ${runCodecCountScenario.toString()}
const sample = ${sample.toString()}
const sourceBytes = ${sourceBytes.toString()}
const expectRect = ${expectRect.toString()}
const WIDTH = ${WIDTH}
const HEIGHT = ${HEIGHT}
const VISIBLE = ${JSON.stringify(VISIBLE)}
const TRANSPARENT_RGB = ${JSON.stringify(TRANSPARENT_RGB)}
const psd = ${psd.toString()}
const yaml = ${JSON.stringify(trimYaml)}
const multiYaml = ${JSON.stringify(multiYaml)}
const exerciseDirectionalTrim = ${exerciseDirectionalTrim.toString()}
export async function run(input) {
  await exercisePsd(${JSON.stringify(fixtures)})
  return exercise(api, input, { readPsd, writePsdUint8Array })
}
export async function officialTrim() {
  return exerciseDirectionalTrim(api)
}
export { exerciseCodecCounts }
export async function runVectorFrame() {
  return exerciseVectorFrame({...api, psdRenderer}, vectorHelper, { readPsd, writePsdUint8Array })
}
export async function runText() {
  const { parsePipeline, createPipeline } = await import('./pipeline.mjs')
  return runTextScenario({ psdRenderer, parsePipeline, createPipeline })
}
export async function runResolution() {
  const samples = (await (await fetch('/resolution-samples.json')).json()).map(([id, bytes, mode, request]) => {
    // Rebuild each sample as a non-zero byteOffset view with front/back sentinels.
    const padded = new Uint8Array(bytes.length + 10).fill(77)
    padded.set(bytes, 5)
    const view = padded.subarray(5, 5 + bytes.length)
    return [id, view, mode, request]
  })
  return runAcceptance({...api, readPsd, writePsdUint8Array}, internalWriter, samples)
}
`),
  type: 'text/javascript',
})
resources.set('/worker.mjs', {
  bytes: Buffer.from(`import {run, exerciseCodecCounts, officialTrim, runResolution, runVectorFrame, runText} from './exercise.mjs'
import * as counted from './codec-counts.mjs'
import { decodeImage } from './pipeline.mjs'
self.onmessage = async ({data}) => {
  try {
    if (data.kind === 'vectorFrame') {
      self.postMessage({vectorFrame: await runVectorFrame(), isolated:self.crossOriginIsolated})
      return
    }
    if (data.kind === 'text') {
      self.postMessage({text: await runText(), isolated:self.crossOriginIsolated})
      return
    }
    if (data.kind === 'resolution') {
      self.postMessage({resolution: await runResolution(), isolated:self.crossOriginIsolated})
      return
    }
    if (data.kind === 'lateEncoderFailure') {
      // Only this fresh Worker configures a WASM directory without
      // squoosh_png_bg.wasm. The counted build's own wrapper records the real
      // encode calls of the same batch; no separate encode stands in for them.
      const before = counted.snapshot()
      counted.configureImageCodecs({ wasmBaseUrl: '/wasm-no-png/' })
      const result = await counted.createPipeline(${JSON.stringify(LATE_FAILURE_YAML)}).run(${JSON.stringify(lateFailureDocument())}, { renderer: counted.createRenderer({ render: ({ area }) => ({ width: area.width, height: area.height, data: new Uint8ClampedArray(area.width * area.height * 4).fill(200) }) }) })
      const calls = counted.delta(before, counted.snapshot())
      self.postMessage({ late: {
        status: result.status,
        codes: result.diagnostics.map((d) => [d.code, d.outputId, d.layerId, d.message]),
        artifacts: result.artifacts.length,
        calls,
      } })
      return
    }
    const result = await run({width:data.width,height:data.height,data:new Uint8ClampedArray(data.data)})
    const trim = await officialTrim()
    const codecCounts = await exerciseCodecCounts(counted)
    self.postMessage({result, trim, codecCounts, isolated:self.crossOriginIsolated})
  } catch (error) {
    self.postMessage({error:String(error),stack:String(error?.stack)})
  }
}`),
  type: 'text/javascript',
})
for (const name of [
  'squoosh_resize_bg.wasm',
  'squoosh_png_bg.wasm',
  'mozjpeg_enc.wasm',
  'mozjpeg_dec.wasm',
  'webp_enc_simd.wasm',
  'webp_enc.wasm',
  'webp_dec.wasm',
]) {
  // Failure-injection hook used only by codec-counts.test.mjs cleanup regression.
  if (process.env.PIPELINE_TEST_FAIL_WASM_READ === '1')
    throw new Error('Injected WASM read failure')
  resources.set('/wasm/' + name, {
    bytes: await readFile(resolve(browserRoot, 'wasm', name)),
    type: 'application/wasm',
  })
}

  // Failure-injection hook used only by codec-counts.test.mjs cleanup regression.
  if (process.env.PIPELINE_TEST_FAIL_LISTEN === '1') throw new Error('Injected listen failure')
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  listening = true
  const input = inputImage()
  const official = { ...image, ...core, ...runtime }
  const expected = await exercise(official, input, { readPsd, writePsdUint8Array })
  const expectedTrim = await exerciseDirectionalTrim(official)
  const nodeCounted = await import(pathToFileURL(countedBuild.outfile).href)
  nodeCounted.configureImageCodecs({ wasmBaseUrl: new URL('./packages/image/dist/wasm/', pathToFileURL(root + '/')).href })
  const expectedCodecCounts = await exerciseCodecCounts(nodeCounted)
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:' + server.address().port + '/')
  const pageResult = await page.evaluate(async (input) => {
    const { run } = await import('/exercise.mjs')
    return run({ width: input.width, height: input.height, data: new Uint8ClampedArray(input.data) })
  }, input)
  assert.deepEqual(pageResult, expected)
  const actual = await page.evaluate(
    (input) =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/worker.mjs', { type: 'module' })
        const timeout = setTimeout(() => {
          worker.terminate()
          reject(new Error('Browser worker timed out'))
        }, 30_000)
        worker.onmessage = (event) => {
          clearTimeout(timeout)
          worker.terminate()
          if (event.data.error) reject(new Error(event.data.stack || event.data.error))
          else resolve(event.data)
        }
        worker.onerror = (event) => {
          clearTimeout(timeout)
          worker.terminate()
          reject(new Error(event.message))
        }
        worker.postMessage(input)
      }),
    input,
  )
  assert.equal(actual.isolated, false, 'Browser test should work without cross-origin isolation')
  assert.deepEqual(actual.result, expected)
  assert.deepEqual(actual.codecCounts, expectedCodecCounts)
  // The official browser bundle (./pipeline.mjs) drives this scenario in both
  // the page and the module Worker; the counted build never stands in for it.
  assert.deepEqual(actual.trim, expectedTrim)
  const pageChecks = await page.evaluate(async () => {
    const { exerciseCodecCounts, officialTrim } = await import('/exercise.mjs')
    return {
      codecCounts: await exerciseCodecCounts(await import('/codec-counts.mjs')),
      trim: await officialTrim(),
    }
  })
  assert.deepEqual(pageChecks.codecCounts, expectedCodecCounts)
  assert.deepEqual(pageChecks.trim, expectedTrim)
  console.log('Browser page, Worker and Node.js produced identical decoded pixels and pipeline results')
  console.log('Official Node/browser packages: directional trim raw RGBA, YAML and variant artifacts match')
  console.log(
    'Node, page and Worker PNG codec counts: fluent=1/0, run=3/0, decode control=0/1 (encode/decode)',
  )

  // #4 acceptance: the same cases run in Node.js, the page and a real module Worker.
  const expectedResolution = await runAcceptance(
    { ...image, ...core, ...runtime, readPsd, writePsdUint8Array },
    internalWriter,
    writerSamples,
  )
  const pageResolution = await page.evaluate(async () => {
    const { runResolution } = await import('/exercise.mjs')
    return runResolution()
  })
  const workerResolution = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/worker.mjs', { type: 'module' })
        const timeout = setTimeout(() => {
          worker.terminate()
          reject(new Error('Browser worker resolution cases timed out'))
        }, 120_000)
        worker.onmessage = (event) => {
          clearTimeout(timeout)
          worker.terminate()
          if (event.data.error) reject(new Error(event.data.stack || event.data.error))
          else resolve(event.data)
        }
        worker.onerror = (event) => {
          clearTimeout(timeout)
          worker.terminate()
          reject(new Error(event.message))
        }
        worker.postMessage({ kind: 'resolution' })
      }),
  )
  assert.equal(workerResolution.isolated, false)

  // Independent chunk/CRC/order parser (no production routine is reused).
  const independentChunks = (bytes) => {
    const list = parsePng(bytes)
    assert.equal(list[0].type, 'IHDR')
    assert.equal(list[0].length, 13)
    assert.equal(list.at(-1).type, 'IEND')
    assert.equal(list.at(-1).length, 0)
    assert.equal(list.filter((c) => c.type === 'IHDR').length, 1)
    assert.equal(list.filter((c) => c.type === 'IEND').length, 1)
    const idat = list.map((c, i) => (c.type === 'IDAT' ? i : -1)).filter((i) => i >= 0)
    assert.ok(idat.length >= 1)
    assert.deepEqual(idat, idat.map((_, i) => idat[0] + i), 'IDAT continuity')
    const firstIdat = list[idat[0]].at
    const phys = list.filter((c) => c.type === 'pHYs')
    assert.ok(phys.length <= 1)
    for (const c of phys) {
      assert.equal(c.length, 9)
      assert.ok(c.at < firstIdat, 'pHYs before IDAT')
    }
    return list.map((c) => c.type)
  }
  // Equal pixel count, swapped width/height: proves the independent IHDR/decoded-size
  // assertions would catch a geometry swap even when the RGBA sequence is unchanged.
  {
    const swapped = new Uint8Array(writerSamples.find(([id]) => id === 'no-colour')[1])
    const ihdr = parsePng(swapped).find((c) => c.type === 'IHDR')
    const view = new DataView(swapped.buffer, swapped.byteOffset, swapped.byteLength)
    assert.equal(ihdr.length, 13)
    const w = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, ihdr.data.byteLength)
    assert.deepEqual([w.getUint32(0), w.getUint32(4)], [3, 2])
    w.setUint32(0, 2)
    w.setUint32(4, 3)
    // Recompute the IHDR CRC independently for the swapped geometry.
    let crc = 0xffffffff
    for (let i = ihdr.at + 4; i < ihdr.at + 8 + ihdr.length; i++) {
      crc ^= swapped[i]
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
    view.setUint32(ihdr.at + 8 + ihdr.length, (crc ^ 0xffffffff) >>> 0)
    independentChunks(swapped)
    const swappedIhdr = parsePng(swapped).find((c) => c.type === 'IHDR')
    const swappedView = new DataView(swappedIhdr.data.buffer, swappedIhdr.data.byteOffset, swappedIhdr.data.byteLength)
    assert.deepEqual([swappedView.getUint32(0), swappedView.getUint32(4)], [2, 3], 'swapped IHDR geometry is detectable')
    assert.equal(2 * 3, 3 * 2, 'same pixel count as the original')
  }
  const verifyOutcome = async (outcome, label) => {
    const byName = (id) => outcome.cases.find((c) => c.id === id)
    assert.equal(outcome.cases.length, Object.keys(EXPECTATIONS).length, label + ' case count')
    assert.deepEqual(outcome.cases.map((c) => c.id).sort(), Object.keys(EXPECTATIONS).sort(), label + ' case ids')
    // Fixed expectations first: no empty-set or same-error cross-end passes.
    for (const [id, want] of Object.entries(EXPECTATIONS)) {
      const entry = byName(id)
      assert.ok(entry, label + ' missing ' + id)
      assert.equal(entry.status, want.status, label + ' ' + id + ' status')
      assert.deepEqual(entry.codes, want.codes, label + ' ' + id + ' diagnostics')
      assert.equal(entry.renders, want.renders, label + ' ' + id + ' render count')
      if (want.names) assert.deepEqual(entry.artifacts.map((a) => a.name), want.names, label + ' ' + id + ' names')
      for (const [name, x, y] of want.phys) {
        const artifact = entry.artifacts.find((a) => a.name === name)
        assert.ok(artifact, label + ' ' + id + ' artifact ' + name)
        if (x === null) assert.equal(artifact.phys, null, label + ' ' + name)
        else assert.deepEqual([artifact.phys.x, artifact.phys.y, artifact.phys.unit], [x, y, 1], label + ' ' + name)
      }
      for (const artifact of entry.artifacts) {
        const bytes = new Uint8Array(artifact.bytes)
        if (artifact.mediaType === 'image/png') {
          const list = independentChunks(bytes)
          // Independently read IHDR width/height from the returned bytes.
          const ihdr = parsePng(bytes).find((c) => c.type === 'IHDR')
          const view = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, ihdr.data.byteLength)
          const size = [view.getUint32(0), view.getUint32(4)]
          assert.deepEqual(size, [artifact.width, artifact.height], label + ' ' + artifact.name + ' IHDR size')
          assert.deepEqual(artifact.decodedSize, size, label + ' ' + artifact.name + ' decoded size')
        } else {
          assert.deepEqual(artifact.decodedSize, [artifact.width, artifact.height], label + ' ' + artifact.name + ' decoded size')
        }
        assert.deepEqual(artifact.rgba, Array.from((await image.decodeImage(bytes)).data), label + ' ' + artifact.name)
      }
    }
    // RGBA must match the deterministic renderer / independently computed edit result, not just another SDK decode.
    const cover = byName('typical').artifacts.find((a) => a.name === 'cover.png')
    const frame = new Uint8ClampedArray(8 * 8 * 4)
    for (let y = 0; y < 8; y++)
      for (let x = 0; x < 8; x++) {
        const at = (y * 8 + x) * 4
        frame[at] = (x * 37 + y * 11) % 256
        frame[at + 1] = (x * 19 + y * 53) % 256
        frame[at + 2] = 173
        frame[at + 3] = x === 0 ? 0 : (x * 29 + y * 7) % 256
      }
    assert.deepEqual(cover.rgba, Array.from(frame), label + ' deterministic renderer RGBA')
    assert.deepEqual([cover.width, cover.height], [8, 8])
    const rotations = byName('rotations').artifacts.map((a) => a.name)
    assert.deepEqual(rotations, ['a/1.png', 'a/2.png', 'b/1.png', 'b/2.png'], label + ' all four rotated files')
    // Independently compute rotate-90 + split-columns-2, then the branch's second rotate-90.
    const pixelAt = (data, w, x, y) => [...data.subarray((y * w + x) * 4, (y * w + x + 1) * 4)]
    const rotate90 = (data, w, h) => {
      const out = new Uint8ClampedArray(w * h * 4)
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++)
          out.set(pixelAt(data, w, x, y), ((x) * h + (h - 1 - y)) * 4)
      return { data: out, width: h, height: w }
    }
    const splitColumns = (data, w, h, columns) =>
      Array.from({ length: columns }, (_, i) => {
        const left = Math.floor((w * i) / columns), right = Math.floor((w * (i + 1)) / columns)
        const out = new Uint8ClampedArray((right - left) * h * 4)
        for (let y = 0; y < h; y++) out.set(data.subarray((y * w + left) * 4, (y * w + right) * 4), y * (right - left) * 4)
        return { data: out, width: right - left, height: h }
      })
    const common = splitColumns(rotate90(frame, 8, 8).data, 8, 8, 2)
    const branches = [...common, ...common.map((tile) => rotate90(tile.data, tile.width, tile.height))]
    const expectedTiles = [
      ['a/1.png', common[0]], ['a/2.png', common[1]],
      ['b/1.png', branches[2]], ['b/2.png', branches[3]],
    ]
    for (const [name, tile] of expectedTiles) {
      const artifact = byName('rotations').artifacts.find((a) => a.name === name)
      assert.deepEqual([artifact.width, artifact.height], [tile.width, tile.height], label + ' ' + name + ' geometry')
      assert.deepEqual(artifact.rgba, Array.from(tile.data), label + ' ' + name + ' independent rotate/split RGBA')
    }
    const mixed = byName('mixedSpecs')
    assert.equal(mixed.renders, 1, label + ' mixed specs render once')
    assert.equal(mixed.artifacts.length, 8)
    assert.deepEqual(mixed.artifacts.filter((a) => a.mediaType !== 'image/png').map((a) => a.mediaType),
      ['image/jpeg', 'image/jpeg', 'image/webp', 'image/webp'])
    const mixedOff = byName('mixedOff')
    assert.equal(mixedOff.renders, 1, label + ' switch-off case renders once')
    for (const [name, size] of Object.entries(EXPECTATIONS.mixedSpecs.sizes)) {
      const artifact = mixed.artifacts.find((a) => a.name === name)
      assert.deepEqual([artifact.width, artifact.height], size, label + ' ' + name + ' mixed geometry')
      const off = mixedOff.artifacts.find((a) => a.name === name)
      assert.deepEqual(artifact.rgba, off.rgba, label + ' ' + name + ' switch leaves RGBA unchanged')
      assert.deepEqual(Array.from(stripPhys(new Uint8Array(artifact.bytes))), off.bytes, label + ' ' + name + ' only pHYs differs')
    }
    // Non-PNG outputs must be byte-identical with the flag on and off.
    for (const name of ['c/1.jpg','c/2.jpg','d/1.webp','d/2.webp']) {
      const on = mixed.artifacts.find((a) => a.name === name)
      const off = mixedOff.artifacts.find((a) => a.name === name)
      assert.deepEqual(on.bytes, off.bytes, label + ' ' + name + ' non-PNG bytes unchanged')
    }
    assert.equal(byName('isolationJpeg').artifacts[0].phys, null, label + ' embedded JPEG has no fallback source')
    for (const [id, x, y] of [['isolationPlaced', 2835, 2835], ['isolationInside', 11811, 11811], ['isolationCanvas', 11811, 11811], ['isolationDeep', 2835, 5669]]) {
      const a = byName(id).artifacts[0]
      assert.deepEqual([a.phys.x, a.phys.y], [x, y], label + ' ' + id)
    }
    for (const id of ['isolationNoFallback', 'isolationBitmap'])
      assert.equal(byName(id).artifacts[0].phys, null, label + ' ' + id + ' no outer fallback')
    assert.deepEqual(byName('rerun').artifacts.map((a) => [a.name, a.phys.x, a.phys.y]),
      [['first.png', 2835, 5669], ['second.png', 11811, 11811]], label + ' no plan residue')
    assert.deepEqual(byName('rerun').runs, [
      { run: 'first', status: 'succeeded', codes: [], renders: 1 },
      { run: 'second', status: 'succeeded', codes: [], renders: 1 },
    ], label + ' real rerun status, diagnostics and render counts')

    for (const [id, expected] of [['ppi72', [2835, 5669]], ['ppcm', [3000, 6000]], ['mixed', [2835, 3000]], ['boundary', [2147483647, 113]]]) {
      const entry = outcome.direct.find((d) => d.id === id)
      assert.equal(entry.error, null, label + ' ' + id)
      assert.deepEqual([entry.phys.x, entry.phys.y, entry.phys.unit], [...expected, 1])
      assert.deepEqual([entry.expected[0], entry.expected[1]], expected)
      independentChunks(new Uint8Array(entry.bytes))
    }
    for (const entry of outcome.direct.filter((d) => d.id.startsWith('reject-')))
      assert.equal(entry.error, 'RangeError', label + ' ' + entry.id)
    assert.equal(outcome.direct.find((d) => d.id === 'nonPng-option').error, 'TypeError')
    const offset = outcome.direct.find((d) => d.id === 'offset-view')
    assert.equal(offset.error, null, label + ' offset-view')
    assert.deepEqual([offset.phys.x, offset.phys.y, offset.phys.unit], [2835, 5669, 1])
    assert.deepEqual(offset.rgba, offset.input, label + ' offset-view RGBA')
    assert.deepEqual(offset.sentinels, [77, 77, 77, 77], label + ' offset-view sentinels intact')
    independentChunks(new Uint8Array(offset.bytes))
    assert.deepEqual(outcome.ppm.find((p) => p.id === 'mixed').value, { x: 2835, y: 3000 })

    // Legal sample positives: decodable RGBA, colour chunks, no pHYs inference and byte-for-byte preservation.
    for (const entry of outcome.writerCases.filter((c) => c.mode !== 'reject')) {
      assert.equal(entry.error, null, label + ' ' + entry.id)
      const bytes = new Uint8Array(entry.bytes)
      const types = independentChunks(bytes)
      assert.equal(types.filter((t) => t === 'pHYs').length, 1)
      if (entry.mode !== 'keep') assert.deepEqual([entry.phys.x, entry.phys.y, entry.phys.unit], [2835, 5669, 1])
      else assert.deepEqual([entry.phys.x, entry.phys.y, entry.phys.unit], [1, 2, 0])
      const original = writerSamples.find(([id]) => id === entry.id)[1]
      assert.deepEqual(entry.stripped, Array.from(stripPhys(original)), label + ' ' + entry.id + ' other bytes unchanged')
      if (entry.mode === 'replace') assert.equal(entry.bytes.length, original.length, label + ' ' + entry.id)
      if (entry.mode === 'insert') assert.equal(entry.bytes.length, original.length + 21, label + ' ' + entry.id)
      assert.deepEqual(entry.rgba ?? Array.from((await image.decodeImage(bytes)).data), EXPECTED_RGBA, label + ' ' + entry.id + ' RGBA')
      if (entry.id === 'legal-icc' || entry.id === 'colour-phys-replace') {
        assert.equal(types.filter((t) => t === 'iCCP').length, 1)
        assert.equal(types.includes('sRGB'), false, 'iCCP and sRGB are not combined')
      }
      if (entry.id === 'legal-srgb') {
        assert.equal(types.filter((t) => t === 'sRGB').length, 1)
        assert.equal(types.includes('gAMA'), false, 'legal-srgb carries no inconsistent gamma')
        assert.equal(types.includes('cHRM'), false, 'legal-srgb carries no inconsistent chromaticities')
      }
      if (entry.id === 'gama-chrm') {
        assert.equal(types.filter((t) => t === 'gAMA').length, 1)
        assert.equal(types.filter((t) => t === 'cHRM').length, 1)
        assert.equal(types.includes('sRGB'), false)
      }
      if (entry.id === 'colour-phys-replace') {
        assert.ok(types.indexOf('pHYs') < types.indexOf('PLTE'), label + ' pHYs precedes PLTE in the written result')
        assert.ok(types.indexOf('pHYs') > types.indexOf('iCCP'), label + ' colour chunk precedes pHYs in the written result')
      }
      if (entry.id === 'no-colour') assert.equal(types.includes('sRGB'), false, 'no inferred sRGB')
      if (entry.id === 'plte-insert') {
        assert.ok(types.indexOf('pHYs') > types.indexOf('iCCP'), label + ' new pHYs follows colour chunk')
        assert.ok(types.indexOf('pHYs') < types.indexOf('PLTE'), label + ' new pHYs precedes PLTE')
      }
      assert.equal(entry.keptError, null, label + ' ' + entry.id + ' no-request')
      assert.deepEqual(entry.keptBytes, Array.from(original), label + ' ' + entry.id + ' no-request keeps bytes')
      if (entry.id === 'phys-unit0-keep') {
        assert.equal(entry.request, false)
        assert.deepEqual([entry.phys.x, entry.phys.y, entry.phys.unit], [1, 2, 0])
        assert.equal(entry.bytes.length, original.length, 'a legal aspect-ratio pHYs is kept unchanged')
      }
      if (entry.id === 'phys-unit0-replace') assert.deepEqual([entry.phys.x, entry.phys.y, entry.phys.unit], [2835, 5669, 1])
      if (entry.id === 'phys-max') assert.deepEqual([entry.phys.x, entry.phys.y], [2835, 5669], 'a legal maximum pHYs is replaced')
    }
    for (const entry of outcome.writerCases.filter((c) => c.mode === 'reject')) {
      assert.equal(entry.error, 'Error', label + ' ' + entry.id)
      assert.equal(entry.bytes, null, label + ' ' + entry.id)
      assert.equal(entry.keptError, null, label + ' ' + entry.id + ' empty options fast path')
      assert.deepEqual(entry.keptBytes, Array.from(writerSamples.find(([id]) => id === entry.id)[1]), label + ' ' + entry.id)
    }
    assert.deepEqual(outcome.writerCases.filter((c) => c.mode === 'reject').map((c) => c.id).sort(),
      ['bad-crc','bad-signature','duplicate-iend','duplicate-ihdr','no-idat','no-iend','no-ihdr','nonempty-iend','phys-after-idat','phys-duplicate','phys-short','phys-unit2','phys-x-overflow','phys-y-overflow','short-ihdr','split-idat','trailing','truncated'].sort(), label + ' named rejects')
    assert.deepEqual(outcome.writerCases.map((c) => c.id).sort(), writerSamples.map(([id]) => id).sort(), label + ' sample ids')
    // Fixed direct-rejection list: deleting a counterexample cannot pass silently.
    assert.deepEqual(outcome.direct.filter((d) => d.error).map((d) => d.id).sort(),
      ['reject-small','reject-large','reject-zero','reject-unit','reject-axis','nonPng-option'].sort(), label + ' direct rejects')
    assert.deepEqual(outcome.direct.filter((d) => d.id.startsWith('reject-')).map((d) => d.error),
      ['RangeError','RangeError','RangeError','RangeError','RangeError'], label + ' direct reject classes')
    // P3-2: fixed extra cross-end checks with real results.
    const check = (id) => outcome.checks.find((c) => c.id === id)
    assert.deepEqual(outcome.checks.map((c) => c.id).sort(),
      ['dualValidate','insideOptionalMiss','insideRequiredMiss','insidePlainLayer','insideUnavailable',
       'invalidVariantField','directnegative','directnonFinite','directstring'].sort(), label + ' check ids')
    assert.deepEqual(check('dualValidate').value, {
      status: 'unsupported', codes: [['PNG_RESOLUTION_INVALID','error'],['UNSUPPORTED','error']],
    }, label + ' dual validate')
    for (const [id, codes, targets] of [
      ['insideOptionalMiss', [], 0],
      ['insideRequiredMiss', ['LAYER_NOT_FOUND'], 0],
      ['insidePlainLayer', ['INVALID_INSIDE'], 0],
      ['insideUnavailable', ['UNSUPPORTED'], 0],
    ]) {
      const entry = check(id)
      assert.equal(entry.error, null, label + ' ' + id)
      assert.deepEqual(entry.value.codes.map((c) => c[0]), codes, label + ' ' + id + ' codes')
      assert.equal(entry.value.targets, targets, label + ' ' + id + ' targets')
      assert.ok(!entry.value.codes.some((c) => c[0].startsWith('PNG_RESOLUTION')), label + ' ' + id + ' no resolution diagnostic')
    }
    assert.equal(check('invalidVariantField').error, 'ZodError', label + ' invalid variant field')
    for (const id of ['directnegative','directnonFinite','directstring'])
      assert.equal(check(id).error, 'RangeError', label + ' ' + id)

  }
  await verifyOutcome(expectedResolution, 'Node')

  // #6 acceptance: one controlled contract scenario with explicit engine reports
  // runs in Node, the page and a real module Worker. No real font selection here.
  const expectedText = await runTextScenario({ ...official, psdRenderer: (await import('@photoshop-pipeline/ag-psd')).psdRenderer })
  await verifyTextOutcome(expectedText, 'Node')
  const pageText = await page.evaluate(async () => {
    const { runText } = await import('/exercise.mjs')
    return runText()
  })
  assert.deepEqual(pageText, expectedText, 'Page #6 acceptance matches Node.js')
  await verifyTextOutcome(pageText, 'Page')
  const workerText = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/worker.mjs', { type: 'module' })
        const timeout = setTimeout(() => { worker.terminate(); reject(new Error('Browser worker text cases timed out')) }, 60_000)
        worker.onmessage = (event) => {
          clearTimeout(timeout); worker.terminate()
          if (event.data.error) reject(new Error(event.data.stack || event.data.error))
          else resolve(event.data)
        }
        worker.onerror = (event) => { clearTimeout(timeout); worker.terminate(); reject(new Error(event.message)) }
        worker.postMessage({ kind: 'text' })
      }),
  )
  assert.equal(workerText.isolated, false)
  assert.deepEqual(workerText.text, expectedText, 'Worker #6 acceptance matches Node.js')
  await verifyTextOutcome(workerText.text, 'Worker')
  console.log('Node.js, page and module Worker matched on #6 text-evidence diagnostics, status and artifacts')
  assert.deepEqual(pageResolution, expectedResolution, 'Page #4 acceptance matches Node.js')
  await verifyOutcome(pageResolution, 'Page')
  assert.deepEqual(workerResolution.resolution, expectedResolution, 'Worker #4 acceptance matches Node.js')
  await verifyOutcome(workerResolution.resolution, 'Worker')
  const late = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/worker.mjs', { type: 'module' })
        const timeout = setTimeout(() => { worker.terminate(); reject(new Error('late encoder failure worker timed out')) }, 60_000)
        worker.onmessage = (event) => {
          clearTimeout(timeout); worker.terminate()
          if (event.data.error) reject(new Error(event.data.stack || event.data.error))
          else resolve(event.data.late)
        }
        worker.onerror = (event) => { clearTimeout(timeout); worker.terminate(); reject(new Error(event.message)) }
        worker.postMessage({ kind: 'lateEncoderFailure' })
      }),
  )
  assert.equal(late.status, 'failed')
  assert.equal(late.codes.length, 1)
  assert.equal(late.codes[0][0], 'EXPORT_FAILED')
  assert.equal(late.codes[0][1], 'second', 'the later PNG specification failed in the Worker')
  assert.equal(late.codes[0][2], '1')
  assert.match(late.codes[0][3], /squoosh_png_bg.wasm/, 'Worker failure came from the PNG encoder')
  // Real encode calls of the same batch, from the counted build's wrapper.
  assert.equal(late.calls.jpegEncode, 1, 'the first JPEG specification completed one encode in the Worker')
  assert.deepEqual(late.calls.encoded, ['jpeg'], 'no PNG encode completed before the Worker failure')
  assert.deepEqual(late.calls.inputs, [[8, 8]], 'the Worker encoded the requested 8x8 area')
  assert.equal(late.calls.encode, 0, 'the failing PNG encoder never encoded in the Worker')
  assert.equal(late.calls.decode, 0, 'no decode in the Worker batch')
  assert.equal(late.artifacts, 0, 'Worker publishes nothing after a later encoder failure')

  // #2 acceptance: the same vector-frame scenario runs in Node, the page and a module Worker.
  const vectorSources = { '/vector-frame.psd': vectorHelper.roundTripBytes(), '/vector-frame-overlap.psd': vectorHelper.overlapBytes(), '/vector-frame-visible-marker.psd': vectorHelper.visibleMarkerBytes() }
  const expectedVector = await exerciseVectorFrame(
    { ...official, psdRenderer },
    vectorHelper,
    { readPsd, writePsdUint8Array },
    async (url) => vectorSources[url],
  )
  const pageVector = await page.evaluate(async () => {
    const { runVectorFrame } = await import('/exercise.mjs')
    return runVectorFrame()
  })
  const workerVector = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/worker.mjs', { type: 'module' })
        const timeout = setTimeout(() => {
          worker.terminate()
          reject(new Error('Browser worker vector-frame cases timed out'))
        }, 120_000)
        worker.onmessage = (event) => {
          clearTimeout(timeout)
          worker.terminate()
          if (event.data.error) reject(new Error(event.data.stack || event.data.error))
          else resolve(event.data)
        }
        worker.onerror = (event) => {
          clearTimeout(timeout)
          worker.terminate()
          reject(new Error(event.message))
        }
        worker.postMessage({ kind: 'vectorFrame' })
      }),
  )
  assert.equal(workerVector.isolated, false)
  assert.deepEqual(pageVector, expectedVector, 'Page #2 vector frame matches Node.js')
  assert.deepEqual(workerVector.vectorFrame, expectedVector, 'Worker #2 vector frame matches Node.js')
  console.log('Node.js, page and Worker matched on vector frame geometry, requests, PNG pixels and failures')

  // The real LittleCMS sRGB profile is the exact constant embedded in the shared sample.
  const iccpItem = parsePng(writerSamples.find(([id]) => id === 'legal-icc')[1]).find((c) => c.type === 'iCCP')
  assert.equal(String.fromCharCode(...iccpItem.data.subarray(0, 4)), 'sRGB')
  assert.equal(iccpItem.data[5], 0)
  assert.deepEqual([...iccpItem.data.subarray(6)], [...ICC_ZLIB])
  const fixedPsd = psdWithResolution()
  assert.deepEqual([...resourceBytesFromPsd(fixedPsd)], [...resolutionResource(300, 300, 1, 2)])
  console.log('Node.js, page and Worker matched on PNG resolution bytes, pHYs, RGBA and diagnostics')
  console.log('Page and Worker passed PSD/PSB checks')
} finally {
  try {
    await browser?.close()
  } finally {
    if (listening) await new Promise((resolve) => server.close(resolve))
    await Promise.all(acquired.map((b) => b.cleanup()))
  }
}
