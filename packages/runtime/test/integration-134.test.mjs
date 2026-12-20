// Joint #1/#3/#4 regression: one public createPipeline/validate/run chain with a
// deterministic in-memory renderer. No host SDK, no files, no shared mutable state.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPipeline, createRenderer } from '../dist/index.js'
import { decodeImage } from '@photoshop-pipeline/image'

const TARGET = { indices: [0, 3, 0] }
const MARKER = { indices: [0, 0, 0, 0] }
const FRAME = { x: 2, y: 0, width: 10, height: 8 }
const DENSITY = { x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } }
// 72 PPI -> 2835 pixels/metre, 144 PPI -> 5669 pixels/metre (PNG pHYs integers).
const PPM = { x: 2835, y: 5669 }

const VISIBLE = [
  [2, 2, [211, 17, 33, 255]],
  [6, 1, [19, 97, 233, 1]], // alpha 1 still counts as content
  [3, 5, [71, 149, 13, 128]], // rightmost and bottommost points differ
]
const INVISIBLE_RGB = [
  [1, 0, [123, 45, 67, 0]],
  [9, 7, [200, 100, 50, 0]],
]

/** Independent hand-written source raster; trim must copy [0,7)x[0,6). */
function frame() {
  const data = new Uint8ClampedArray(FRAME.width * FRAME.height * 4)
  for (const [x, y, rgba] of [...VISIBLE, ...INVISIBLE_RGB])
    data.set(rgba, (y * FRAME.width + x) * 4)
  return { width: FRAME.width, height: FRAME.height, data }
}
/** Independent rectangle copy, written by hand rather than via the trim/crop routine. */
function expectRect(source, left, top, right, bottom) {
  const width = right - left
  const height = bottom - top
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++)
    data.set(
      source.data.subarray(((top + y) * source.width + left) * 4, ((top + y) * source.width + right) * 4),
      y * width * 4,
    )
  return { width, height, data }
}
/** Independent 90-degree rotation of a raster, for resolution-axis expectations. */
function rotated(source) {
  const { width, height, data } = source
  const out = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      out.set(data.subarray((y * width + x) * 4, (y * width + x + 1) * 4), (x * height + height - 1 - y) * 4)
  return { width: height, height: width, data: out }
}

/** ag-psd panel order is the reverse of children; children are declared bottom-up. */
function document(overrides = {}) {
  const leaf = (name, extra = {}) => ({
    name,
    left: 1,
    top: 0,
    right: 2,
    bottom: 1,
    ...extra,
  })
  const group = (name, children, extra = {}) => ({ name, children, ...extra })
  return {
    width: 16,
    height: 8,
    imageResources: { resolutionInfo: { horizontalResolution: 72, verticalResolution: 144 } },
    children: [
      // Same-name hidden duplicate outside both `within` scopes.
      group('存档', [group('辅助', [leaf('图标', { hidden: true })])]),
      group('版面', [
        group('正式', [leaf('图标', { left: 1, top: 0, right: 11, bottom: 8 })]),
        // Two hidden same-name layers: one hidden by the closed 备份 group, one self-hidden.
        group('备份', [group('旧版', [leaf('图标'), leaf('图标', { hidden: true })])], { hidden: true }),
        leaf('图标', { hidden: true }),
        // Hidden marker with its own 10x8 frame; the marker query ignores hidden state.
        group('辅助', [
          group('定位', [leaf('图标', { hidden: true, left: 2, top: 0, right: 12, bottom: 8 })]),
        ], { hidden: true }),
      ]),
    ],
    ...overrides,
  }
}

const SELECTOR = `    name: 图标
    within: { name: 版面 }
    excludeSubtrees: [{ path: 版面/辅助 }]
    effectiveVisibleOnly: true
    with: { name: "{name}", within: { path: 版面/辅助 } }`

const SOURCE = `id: joint-134
outputs:
  - id: icon
${SELECTOR}
    preservePngResolution: true
    onEmpty: error
    edit: [{ trim: { right: true, bottom: true } }]
    variants:
      - file: icon.png
      - file: rotated.png
        edit: [{ rotate: 90 }]
      - file: full.png
        edit: [{ trim: { right: true, bottom: true } }, { padding: { right: 3, bottom: 2 } }]
      - file: icon.webp
  - id: off
${SELECTOR}
    onEmpty: error
    edit: [{ trim: { right: true, bottom: true } }]
    file: off.png
`

const EXPECTED_FILES = ['icon.png', 'rotated.png', 'full.png', 'icon.webp', 'off.png']

/** Independent PNG chunk walk: CRC, ordering, pHYs count/position/unit/values. */
function readPng(bytes) {
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const crc = (from, to) => {
    let c = 0xffffffff
    for (let i = from; i < to; i++) {
      c ^= bytes[i]
      for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
    return (c ^ 0xffffffff) >>> 0
  }
  const chunks = []
  let at = 8
  while (at < bytes.length) {
    assert.ok(bytes.length - at >= 12, 'truncated chunk header')
    const length = view.getUint32(at)
    const end = at + 12 + length
    assert.ok(length <= 0x7fffffff && end <= bytes.length, 'chunk exceeds file')
    assert.equal(crc(at + 4, at + 8 + length), view.getUint32(at + 8 + length), 'chunk CRC')
    chunks.push({ type: String.fromCharCode(...bytes.subarray(at + 4, at + 8)), length, at, data: bytes.subarray(at + 8, at + 8 + length) })
    at = end
  }
  assert.equal(at, bytes.length, 'trailing bytes')
  assert.equal(chunks[0].type, 'IHDR')
  assert.equal(chunks[0].length, 13)
  assert.equal(chunks.filter(({ type }) => type === 'IHDR').length, 1)
  assert.equal(chunks.at(-1).type, 'IEND')
  assert.equal(chunks.at(-1).length, 0)
  assert.equal(chunks.filter(({ type }) => type === 'IEND').length, 1)
  const idats = chunks.filter(({ type }) => type === 'IDAT')
  assert.ok(idats.length >= 1)
  assert.equal(chunks.indexOf(idats.at(-1)) - chunks.indexOf(idats[0]), idats.length - 1, 'IDAT chunks must be consecutive')
  const phys = chunks.filter(({ type }) => type === 'pHYs')
  let resolution = null
  if (phys.length) {
    assert.equal(phys.length, 1, 'duplicate pHYs')
    assert.equal(phys[0].length, 9)
    assert.ok(phys[0].at > chunks[0].at && phys[0].at < idats[0].at, 'pHYs must be before IDAT')
    assert.equal(phys[0].data[8], 1, 'pHYs unit must be metre')
    const p = new DataView(phys[0].data.buffer, phys[0].data.byteOffset, 9)
    resolution = { x: p.getUint32(0), y: p.getUint32(4), unit: 1 }
  }
  return { chunks, resolution }
}

function countingRenderer() {
  const calls = []
  const renderer = createRenderer({
    render(request) {
      calls.push({ ...request, area: { ...request.area }, layer: { ...request.layer }, prepare: [...request.prepare] })
      const pixels = frame()
      // The renderer returns exactly the requested frame; no host or canvas is involved.
      assert.deepEqual(request.area, FRAME)
      return { width: pixels.width, height: pixels.height, data: new Uint8ClampedArray(pixels.data) }
    },
  })
  return { calls, renderer }
}

const byName = (result, name) => result.artifacts.find((artifact) => artifact.name === name)
const geometry = (result) => result.artifacts.map(({ name, width, height, mediaType }) => [name, width, height, mediaType])

/** Every test starts from a fresh document, pipeline and renderer. */
const setup = () => {
  const { calls, renderer } = countingRenderer()
  return { calls, renderer, psd: document(), engine: createPipeline(SOURCE) }
}

test('one chain: #1 selection and marker frame, #3 asymmetric trim, #4 pHYs axes and rotation', async () => {
  const { calls, renderer, psd, engine } = setup()
  const qc = await engine.validate(psd)
  assert.equal(qc.status, 'succeeded', JSON.stringify(qc.diagnostics))
  assert.deepEqual(qc.diagnostics, [])
  assert.equal(qc.targets.length, 2)
  assert.deepEqual(qc.targets.map(({ layer, marker, area, sourceResolution }) => ({ layer, marker, area, sourceResolution })), [
    { layer: TARGET, marker: MARKER, area: FRAME, sourceResolution: DENSITY },
    { layer: TARGET, marker: MARKER, area: FRAME, sourceResolution: undefined },
  ])
  assert.deepEqual(qc.artifacts, [])

  const run = await engine.run(psd, { renderer })
  assert.equal(run.status, 'succeeded', JSON.stringify(run.diagnostics))
  assert.deepEqual(run.diagnostics, [])
  assert.deepEqual(run.targets, qc.targets)
  assert.deepEqual(geometry(run), [
    ['icon.png', 7, 6, 'image/png'],
    ['rotated.png', 6, 7, 'image/png'],
    ['full.png', 10, 8, 'image/png'],
    ['icon.webp', 7, 6, 'image/webp'],
    ['off.png', 7, 6, 'image/png'],
  ])
  assert.deepEqual(run.artifacts.map(({ name }) => name), EXPECTED_FILES)

  // Two independent targets, each selected by the same scope rules, render once each.
  assert.equal(calls.length, 2)
  for (const [i, call] of calls.entries()) {
    assert.deepEqual(Object.keys(call).sort(), ['area', 'inside', 'layer', 'prepare', 'source'])
    assert.deepEqual(call.layer, TARGET, `render ${i} uses the effectively-visible material`)
    assert.deepEqual(call.inside, [])
    assert.deepEqual(call.prepare, [])
    assert.equal(call.source, 'layer')
    assert.deepEqual(call.area, FRAME, `render ${i} uses the independent marker's 10x8 frame`)
  }

  const source = frame()
  const trimmed = expectRect(source, 0, 0, 7, 6)
  const turned = rotated(trimmed)
  const icon = byName(run, 'icon.png')
  const turnedArtifact = byName(run, 'rotated.png')
  const off = byName(run, 'off.png')
  const webp = byName(run, 'icon.webp')

  // Independent geometry and RGBA expectations, including invisible RGB and alpha-1 content.
  for (const [artifact, want] of [[icon, trimmed], [off, trimmed], [turnedArtifact, turned]]) {
    const decoded = await decodeImage(artifact.data)
    assert.deepEqual([decoded.width, decoded.height], [want.width, want.height])
    assert.deepEqual([...decoded.data], [...want.data], artifact.name)
  }
  assert.deepEqual([...(await decodeImage(icon.data)).data.subarray(4, 8)], INVISIBLE_RGB[0][2], 'transparent RGB survives the trim')
  assert.deepEqual([...(await decodeImage(icon.data)).data.subarray((1 * 7 + 6) * 4, (1 * 7 + 7) * 4)], VISIBLE[1][2], 'alpha-1 pixel survives')
  assert.equal((await decodeImage(icon.data)).data[(2 * 7 + 2) * 4 + 3], 255)
  assert.equal((await decodeImage(icon.data)).data[(5 * 7 + 3) * 4 + 3], 128)
  assert.deepEqual([...webp.data.subarray(0, 4)], [82, 73, 70, 70])
  const webpPixels = await decodeImage(webp.data)
  assert.deepEqual([webpPixels.width, webpPixels.height], [7, 6])

  // #4: exactly one legal pHYs per enabled PNG, correct integer pair, swapped by 90 degrees.
  const expected = {
    'icon.png': PPM,
    'rotated.png': { x: PPM.y, y: PPM.x },
    'full.png': PPM, // trim + padding keeps the same density on all PNGs of this output
    'off.png': null, // a separate output with the same selected layer keeps the switch off
  }
  for (const [name, want] of Object.entries(expected)) {
    const { chunks, resolution } = readPng(byName(run, name).data)
    assert.deepEqual(resolution, want === null ? null : { ...want, unit: 1 }, name)
    assert.equal(chunks.filter(({ type }) => type === 'pHYs').length, want === null ? 0 : 1, name)
    assert.equal(chunks.filter(({ type }) => type === 'sRGB').length, 0, 'no inferred colour declaration')
  }
  assert.equal(readPng(icon.data).chunks[1].type, 'pHYs', 'pHYs follows IHDR before IDAT')
  assert.equal(icon.data.length - off.data.length, 21, 'a single pHYs adds exactly 21 bytes')
  // No leakage from the enabled, rotated output into the later disabled selection.
  assert.equal(run.targets[1].sourceResolution, undefined)
  const decodedWebp = await decodeImage(webp.data)
  assert.equal(decodedWebp.data[(2 * 7 + 2) * 4 + 3], 255)
})

test('an ambiguous marker and illegal preflight block the whole batch with no render or artifacts', async () => {
  // Adding a hidden same-name marker inside the marker `within` makes the
  // independent marker query ambiguous; an invalid trim edit fails at parse time.
  const extraMarker = { name: '图标', hidden: true, left: 14, top: 7, right: 15, bottom: 8 }
  const psd = document()
  // The 辅助 > 定位 group in the panel's bottom-up child array.
  const locator = psd.children[1].children[3].children[0]
  locator.children = [...locator.children, extraMarker]
  const { calls, renderer, engine } = setup()
  const qc = await engine.validate(psd)
  const run = await engine.run(psd, { renderer })
  for (const [label, result] of [['validate', qc], ['run', run]]) {
    assert.equal(result.status, 'rejected', label)
    assert.deepEqual(result.artifacts, [], label)
    assert.deepEqual(result.diagnostics.map(({ code, severity }) => [code, severity]), [
      ['AMBIGUOUS_LAYER', 'error'],
      ['AMBIGUOUS_LAYER', 'error'],
    ], label)
    assert.deepEqual(result.diagnostics.map(({ selection }) => selection.at), ['outputs[0].with', 'outputs[1].with'], label)
    assert.deepEqual(result.diagnostics[0].selection.candidates.map(({ ref }) => ref.indices), [
      [0, 0, 0, 0],
      [0, 0, 0, 1],
    ], label)
  }
  assert.equal(calls.length, 0, 'preflight failure requests no pixels')
  assert.deepEqual(qc.diagnostics, run.diagnostics, 'validate and run share the same diagnostics')

  assert.throws(
    () => createPipeline(`id: bad-edit\noutputs:\n  - id: icon\n${SELECTOR}\n    preservePngResolution: true\n    edit: [{ trim: { right: true, bottom: false } }]\n    file: icon.png\n`),
    /trim|literal|true/i,
    'illegal directional trim is rejected at parse time',
  )
  assert.equal(calls.length, 0)
})
