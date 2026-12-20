// #5 browser acceptance through the repository's existing Playwright flow:
// real Node, a Chromium page and a real module Worker run the same cases.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { build } from 'esbuild'
import * as image from '@photoshop-pipeline/image'
import * as core from '@photoshop-pipeline/core'
import * as runtime from '@photoshop-pipeline/runtime'
import { readPsd, writePsdUint8Array } from 'ag-psd'
import { runColorAcceptance, EXPECTATIONS, writerSamples, paddedSamples } from './color-acceptance.mjs'
import { parsePng, stripColourAndPhys, EXPECTED_RGBA, FIXED_PPM } from '../packages/image/test/color-samples.mjs'
import { runReceiptReview, verifyReceiptReview } from '../packages/ag-psd/test/receipt-browser-review.mjs'

const root = resolve(import.meta.dirname, '..')
const browserRoot = resolve(root, 'dist/browser')
const writerBundle = await build({
  stdin: {
    contents: [
      "export { writePngOptions } from './packages/image/src/png-chunks.ts'",
      "export { pixelsPerMetre } from './packages/image/src/resolution.ts'",
    ].join('\n'),
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true, platform: 'neutral', format: 'esm', target: 'es2022', write: false,
})
const writerSource = writerBundle.outputFiles[0].text
const internalWriter = await import('data:text/javascript;base64,' + Buffer.from(writerSource).toString('base64'))

const resources = new Map()
resources.set('/pipeline.mjs', { bytes: await readFile(resolve(browserRoot, 'pipeline.mjs')), type: 'text/javascript' })
resources.set('/ag-psd.mjs', { bytes: await readFile(resolve(browserRoot, 'ag-psd.mjs')), type: 'text/javascript' })
resources.set('/internal-writer.mjs', { bytes: Buffer.from(writerSource), type: 'text/javascript' })
resources.set('/color-acceptance.mjs', { bytes: await readFile(resolve(root, 'scripts/color-acceptance.mjs')), type: 'text/javascript' })
resources.set('/receipt-browser-review.mjs', { bytes: await readFile(resolve(root, 'packages/ag-psd/test/receipt-browser-review.mjs')), type: 'text/javascript' })
resources.set('/packages/image/test/color-samples.mjs', { bytes: await readFile(resolve(root, 'packages/image/test/color-samples.mjs')), type: 'text/javascript' })
resources.set('/scripts/resolution-samples.mjs', { bytes: await readFile(resolve(root, 'scripts/resolution-samples.mjs')), type: 'text/javascript' })
resources.set('/color-samples.json', {
  bytes: Buffer.from(JSON.stringify(writerSamples.map(([id, bytes]) => [id, Array.from(bytes)]))),
  type: 'application/json',
})
// The independent sample module imports the shared resolution sample constants.
resources.set('/exercise.mjs', {
  bytes: Buffer.from(`import * as api from './pipeline.mjs'
import { readPsd, writePsdUint8Array } from './pipeline.mjs'
import { runColorAcceptance } from './color-acceptance.mjs'
import { runReceiptReview } from './receipt-browser-review.mjs'
import * as internalWriter from './internal-writer.mjs'
export async function runColor() {
  const samples = (await (await fetch('/color-samples.json')).json()).map(([id, bytes]) => {
    const padded = new Uint8Array(bytes.length + 10).fill(77)
    padded.set(bytes, 5)
    return [id, padded.subarray(5, 5 + bytes.length)]
  })
  return runColorAcceptance({ ...api, readPsd, writePsdUint8Array }, internalWriter, samples)
}
export async function runReceipt() {
  const { parsePipeline, createPipeline } = await import('./pipeline.mjs')
  const { psdRenderer } = await import('./ag-psd.mjs')
  return runReceiptReview({ parsePipeline, createPipeline, psdRenderer })
}
`),
  type: 'text/javascript',
})
resources.set('/worker.mjs', {
  bytes: Buffer.from(`import { runColor, runReceipt } from './exercise.mjs'
self.onmessage = async () => {
  try { self.postMessage({ color: await runColor(), receipt: await runReceipt(), isolated: self.crossOriginIsolated }) }
  catch (error) { self.postMessage({ error: String(error), stack: String(error?.stack) }) }
}`),
  type: 'text/javascript',
})
for (const name of ['squoosh_png_bg.wasm', 'squoosh_resize_bg.wasm', 'mozjpeg_enc.wasm', 'mozjpeg_dec.wasm', 'webp_enc.wasm', 'webp_enc_simd.wasm', 'webp_dec.wasm'])
  resources.set('/wasm/' + name, { bytes: await readFile(resolve(browserRoot, 'wasm', name)), type: 'application/wasm' })

const server = createServer((request, response) => {
  const pathname = new URL(request.url, 'http://127.0.0.1').pathname
  if (pathname === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><title>Color acceptance</title>')
    return
  }
  const item = resources.get(pathname)
  if (!item) { response.writeHead(404); response.end(); return }
  response.writeHead(200, { 'Content-Type': item.type })
  response.end(item.bytes)
})
let browser
let listening = false
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  listening = true
  const official = { ...image, ...core, ...runtime, readPsd, writePsdUint8Array }
  // All three ends run the same padded, non-zero-offset sample views.
  const expected = await runColorAcceptance(official, internalWriter, paddedSamples())
  const verify = async (outcome, label) => {
    assert.equal(outcome.cases.length, expected.cases.length, label + ' case count')
    assert.deepEqual(outcome.cases.map((c) => c.id), expected.cases.map((c) => c.id), label + ' case ids')
    const byName = (id) => outcome.cases.find((c) => c.id === id)
    for (const [id, want] of Object.entries(EXPECTATIONS)) {
      const entry = byName(id)
      assert.equal(entry.status, want.status, label + ' ' + id + ' status')
      assert.deepEqual(entry.codes, want.codes, label + ' ' + id + ' diagnostics')
      if (want.decisions) assert.deepEqual(entry.colors?.map((c) => c.decision) ?? entry.colors, want.decisions, label + ' ' + id + ' decisions')
      if (want.colors !== undefined) assert.deepEqual(entry.colors, want.colors)
      if (want.names) assert.deepEqual(entry.artifacts.map((a) => a.name), want.names, label + ' ' + id + ' names')
      if (want.requests) assert.deepEqual(entry.requests.map((r) => r.color), want.requests)
      if (want.colorsInPng) assert.deepEqual(entry.artifacts.map((a) => a.colors), want.colorsInPng)
    }
    const png = byName('confirmed').artifacts[0]
    assert.deepEqual(png.colors, ['sRGB'], label + ' confirmed sRGB declaration')
    assert.deepEqual([...parsePng(new Uint8Array(png.bytes)).find((c) => c.type === 'sRGB').data], [0])
    assert.deepEqual(png.order, ['IHDR', 'sRGB', 'IDAT', 'IEND'])
    assert.deepEqual(png.rgba, Array.from((await image.decodeImage(new Uint8Array(png.bytes))).data))
    assert.equal(png.targetIndex, 0)
    const resolution = byName('resolution').artifacts[0]
    assert.deepEqual([resolution.phys.x, resolution.phys.y, resolution.phys.unit], [2835, 5669, 1])
    assert.deepEqual(resolution.colors, ['sRGB'], label + ' resolution and colour coexist')
    assert.ok(resolution.order.indexOf('sRGB') < resolution.order.indexOf('pHYs'))
    assert.ok(resolution.order.indexOf('pHYs') < resolution.order.indexOf('IDAT'))
    for (const artifact of byName('mixed').artifacts) {
      if (artifact.mediaType === 'image/png') assert.deepEqual(artifact.colors, ['sRGB'])
      assert.equal(artifact.targetIndex, artifact.name.startsWith('a') ? 0 : 1)
    }
    const report = byName('reportWarning').artifacts[0]
    assert.deepEqual(report.colors, [], label + ' unmarked has no declaration')
    assert.equal(byName('failed').artifacts.length, 0)
    assert.equal(byName('failed').renders, 2)
    assert.deepEqual(outcome.direct.map((d) => d.id), expected.direct.map((d) => d.id))
    for (const entry of outcome.direct) {
      if (entry.id === 'bad' || entry.id === 'nonPng') assert.equal(entry.error, 'TypeError')
      else assert.equal(entry.error, null, label + ' ' + entry.id)
    }
    // Independently recomputed direct expectations.
    const direct = (id) => outcome.direct.find((d) => d.id === id)
    assert.deepEqual(direct('srgb').colors, ['sRGB'])
    assert.deepEqual(direct('unmarked').colors, [])
    assert.deepEqual(direct('none').colors, [])
    assert.deepEqual(direct('both').colors, ['sRGB'])
    assert.deepEqual([direct('both').phys.x, direct('both').phys.y], [2835, 5669])
    assert.ok(direct('both').order.indexOf('sRGB') < direct('both').order.indexOf('pHYs'))
    for (const id of ['srgb', 'unmarked', 'both', 'none'])
      assert.deepEqual(direct(id).rgba, [220, 12, 50, 255, 11, 60, 200, 128], label + ' direct RGBA ' + id)
    assert.equal(outcome.writerCases.length, outcome.writerIds.length * 4)
    for (const entry of outcome.writerCases) {
      const [id, variant] = entry.id.split('/')
      const original = writerSamples.find(([key]) => key === id)[1]
      // The empty-options fast path never scans or rewrites the input.
      if (variant === 'keep') {
        assert.equal(entry.error, null, label + ' ' + entry.id + ' empty options')
        if (['srgb-empty', 'srgb-two-bytes', 'duplicate-srgb', 'srgb-intent-4', 'srgb-intent-255'].includes(id))
          assert.equal(entry.rgba, null, label + ' ' + entry.id + ' undecodable samples are not decoded')
        if (!id.startsWith('reject-')) {
          assert.deepEqual(entry.order, parsePng(original).map((c) => c.type), label + ' ' + entry.id + ' original chunk order')
          assert.deepEqual(entry.stripped, Array.from(stripColourAndPhys(original)), label + ' ' + entry.id + ' original bytes')
        }
        continue
      }
      assert.ok(entry.sentinels, label + ' ' + entry.id + ' padded offset view observed')
      assert.ok(entry.sentinels.offset >= 5, label + ' ' + entry.id + ' non-zero byteOffset')
      assert.deepEqual(entry.sentinels.before, [77, 77, 77, 77, 77], label + ' ' + entry.id + ' leading sentinels')
      assert.deepEqual(entry.sentinels.after, [77, 77, 77, 77, 77], label + ' ' + entry.id + ' trailing sentinels')
      assert.equal(entry.sentinels.unchanged, true, label + ' ' + entry.id + ' sentinels never written')
      if (entry.error === null) {
        // keep and no-op unmarked return the input view itself; rewrites are tight.
        assert.equal(entry.sentinels.sameView, variant === 'keep' ||
          (variant === 'unmarked' && entry.order.join() === parsePng(original).map((c) => c.type).join()),
        label + ' ' + entry.id + ' unchanged view is returned only for no-op rewrites')
        assert.equal(entry.sentinels.outputOffset, entry.sentinels.sameView ? entry.sentinels.offset : 0,
          label + ' ' + entry.id + ' tight output view')
      }
      if (id.startsWith('reject-')) {
        assert.equal(entry.error, 'Error', label + ' ' + entry.id)
        continue
      }
      if (['srgb-empty', 'srgb-two-bytes', 'duplicate-srgb', 'srgb-intent-4', 'srgb-intent-255'].includes(id)) {
        assert.equal(entry.error, 'Error', label + ' ' + entry.id)
        continue
      }
      assert.equal(entry.error, null, label + ' ' + entry.id)
      assert.deepEqual(entry.rgba, EXPECTED_RGBA, label + ' ' + entry.id + ' RGBA')
      assert.deepEqual(entry.stripped, Array.from(stripColourAndPhys(original)), label + ' ' + entry.id + ' other bytes')
      if (variant === 'unmarked') assert.deepEqual(entry.colors, [])
      else assert.deepEqual(entry.colors, ['sRGB'])
      if (variant === 'srgb' || variant === 'both') {
        assert.ok(entry.order.indexOf('sRGB') < entry.order.indexOf('IDAT'))
        if (['late-icc', 'late-srgb-intent-3'].includes(id))
          assert.deepEqual(entry.order.slice(0, 2), ['IHDR', 'sRGB'], label + ' ' + entry.id + ' sRGB after IHDR')
      }
      if (variant === 'both') {
        if (['late-icc', 'late-srgb-intent-3'].includes(id))
          assert.deepEqual(entry.order.slice(0, 3), ['IHDR', 'sRGB', 'pHYs'], label + ' ' + entry.id + ' pHYs after sRGB')
        assert.deepEqual([entry.phys.x, entry.phys.y], [FIXED_PPM.x, FIXED_PPM.y])
        assert.ok(entry.order.indexOf('sRGB') < entry.order.indexOf('pHYs'))
        assert.ok(entry.order.indexOf('pHYs') < entry.order.indexOf('PLTE') || !entry.order.includes('PLTE'))
      }
      // The independent parser rechecks each chunk's CRC as bytes are rebuilt.
      if (variant !== 'keep') assert.ok(entry.order.length >= 3, label + ' ' + entry.id + ' chunk order')
    }
  }
  await verify(expected, 'Node')

  // Gap E: the real browser bundle goes through the public psdRenderer and a
  // controlled PsdEngine; no custom Renderer stands in for the adapter.
  const receiptApi = { ...official, psdRenderer: (await import('@photoshop-pipeline/ag-psd')).psdRenderer }
  const expectedReceipt = await runReceiptReview(receiptApi)
  verifyReceiptReview(expectedReceipt, 'Node')
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:' + server.address().port + '/')
  const pageResult = await page.evaluate(async () => (await import('/exercise.mjs')).runColor())
  assert.deepEqual(pageResult, expected, 'Page #5 acceptance matches Node.js')
  await verify(pageResult, 'Page')
  const pageReceipt = await page.evaluate(async () => (await import('/exercise.mjs')).runReceipt())
  assert.deepEqual(pageReceipt, expectedReceipt, 'Page receipt bridge matches Node.js')
  verifyReceiptReview(pageReceipt, 'Page')
  const worker = await page.evaluate(() => new Promise((resolve, reject) => {
    const w = new Worker('/worker.mjs', { type: 'module' })
    const timeout = setTimeout(() => { w.terminate(); reject(new Error('Worker color cases timed out')) }, 120_000)
    w.onmessage = (event) => {
      clearTimeout(timeout); w.terminate()
      if (event.data.error) reject(new Error(event.data.stack || event.data.error))
      else resolve(event.data)
    }
    w.onerror = (event) => { clearTimeout(timeout); w.terminate(); reject(new Error(event.message)) }
    w.postMessage({ kind: 'color' })
  }))
  assert.equal(worker.isolated, false)
  assert.deepEqual(worker.color, expected, 'Worker #5 acceptance matches Node.js')
  await verify(worker.color, 'Worker')
  assert.deepEqual(worker.receipt, expectedReceipt, 'Worker receipt bridge matches Node.js')
  verifyReceiptReview(worker.receipt, 'Worker')
  console.log('Node.js, page and module Worker matched on #5 color records, decisions, PNG declarations, CRC and RGBA')
  console.log('Node.js, page and module Worker matched on the public psdRenderer colour/text receipt bridge')
} finally {
  try { await browser?.close() } finally { if (listening) await new Promise((resolve) => server.close(resolve)) }
}
