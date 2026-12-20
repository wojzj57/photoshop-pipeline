// Joint #1–#6 regression: one public createPipeline/validate/run chain through
// psdRenderer with a controlled PsdEngine, plus the #5 RFC 121/123/142 and
// #6 section 5 joint colour+text failures. No real host, WASM engine or fonts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readPsd, writePsdUint8Array } from 'ag-psd'
import { createPipeline } from '../dist/index.js'
import { psdRenderer } from '../../ag-psd/dist/index.js'
import { decodeImage } from '@photoshop-pipeline/image'
import { buildCountedSdk, snapshot, delta } from '../../image/test/codec-counts.mjs'
import { pathToFileURL } from 'node:url'

const CANVAS = { width: 600, height: 600 }
const VECTOR_BOX = { left: 176, top: 478, right: 234, bottom: 536 }
const VECTOR_AREA = { x: 176, y: 478, width: 58, height: 58 }
const SAVED = { x: 175, y: 477, width: 60, height: 60 }
const PPM = { x: 2835, y: 5669 } // 72 PPI / 144 PPI -> pixels per metre
// Independent expectations for the joint chain's pre- and post-edit geometry.
const TRIMMED = { width: 6, height: 6 }
const FONT_A = 'JointA-Regular'
const FONT_B = 'JointB-Bold'
const TARGET_REF = { indices: [2, 0, 0], id: 802 }
const MARKER_REF = { indices: [1, 0, 0], id: 801 }

const unit = (value) => ({ units: 'Pixels', value })
const solid = (width, height, color) => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(color, i)
  return { width, height, data }
}
const CONTENT = [17, 101, 213, 255]
const MARKER_COLOR = [200, 30, 40, 255]

/** Hand-constructed 8.24 shape geometry for the vector frame marker. */
function shapeBox() {
  const { left, top, right, bottom } = VECTOR_BOX
  const points = [[left, top], [right, top], [right, bottom], [left, bottom]]
  const corners = points.map(([x, y]) => ({ x, y }))
  return {
    vectorMask: {
      paths: [{
        open: false,
        fillRule: 'non-zero',
        knots: points.map(([x, y]) => ({ linked: false, points: [x, y, x, y, x, y] })),
      }],
      fillStartsWithAllPixels: false,
    },
    vectorFill: { type: 'color', color: { r: 200, g: 30, b: 40 } },
    vectorStroke: {
      strokeEnabled: true,
      lineWidth: unit(1),
      content: { type: 'color', color: { r: 0, g: 0, b: 0 } },
    },
    vectorOrigination: {
      keyDescriptorList: [{
        keyOriginType: 1,
        keyOriginShapeBoundingBox: {
          top: unit(top), left: unit(left), bottom: unit(bottom), right: unit(right),
        },
        keyOriginBoxCorners: corners,
      }],
    },
  }
}

/**
 * One PSD byte stream shared by validate and run: #1 effective visibility,
 * #2 hidden independent shape marker, #3 trim content, #4 density, #5 ICC and
 * #6 two text candidates. Panel order is the reverse of children (bottom-up).
 */
function jointDocument() {
  return {
    ...CANVAS,
    imageResources: {
      resolutionInfo: {
        horizontalResolution: 72, horizontalResolutionUnit: 'PPI', widthUnit: 'Inches',
        verticalResolution: 144, verticalResolutionUnit: 'PPI', heightUnit: 'Inches',
      },
      iccProfile: Uint8Array.of(0, 0, 2, 12, 65, 67, 83, 80),
    },
    children: [
      {
        id: 800, name: '存档', hidden: true,
        children: [{ id: 810, name: '副标题', left: 0, top: 0, right: 2, bottom: 1, text: { text: '旧副标题' }, imageData: solid(2, 1, [1, 2, 3, 255]) }],
      },
      {
        id: 803, name: '正式',
        children: [{
          name: '素材组',
          children: [
            { id: 802, name: '图标', left: 180, top: 481, right: 182, bottom: 484, imageData: solid(2, 3, CONTENT) },
          ],
        }],
      },
      {
        id: 804, name: '辅助', hidden: true,
        children: [{
          name: '标记', hidden: true,
          children: [{
            id: 801, name: '框_图标', hidden: true,
            left: SAVED.x, top: SAVED.y, right: SAVED.x + SAVED.width, bottom: SAVED.y + SAVED.height,
            imageData: solid(SAVED.width, SAVED.height, MARKER_COLOR),
            ...shapeBox(),
          }],
        }],
      },
      {
        id: 805, name: '文字',
        children: [
          { id: 806, name: '标题', left: 0, top: 0, right: 2, bottom: 1, text: { text: '标题' }, imageData: solid(2, 1, [9, 9, 9, 255]) },
          { id: 807, name: '副标题', text: { text: '副标题' } },
        ],
      },
    ],
  }
}

/** Reuse #2's writePsdUint8Array -> readPsd round trip. */
function roundTrip() {
  const bytes = writePsdUint8Array(jointDocument())
  return readPsd(bytes, { useRawData: true, skipCompositeImageData: true, skipThumbnail: true })
}

// #1 effective visibility + hidden independent marker; #2 explicit vectorRect;
// #3 directional trim; #4 pHYs and rotation; #5 strict sRGB opt-in; #6 candidates.
const JOINT_YAML = `id: joint-123456
outputs:
  - id: icon
    name: 图标
    within: { name: 正式 }
    effectiveVisibleOnly: true
    with:
      vectorRect: { name: 框_图标, within: { path: 辅助 } }
    preservePngResolution: true
    onEmpty: error
    edit: [{ trim: { right: true, bottom: true } }]
    variants:
      - file: icon.png
      - file: rotated.png
        edit: [{ rotate: 90 }]
      - file: icon.webp
  - id: title
    name: 文字
    with: document
    file: title.png
`

const FAIL_YAML = `id: joint-color-text-fail
outputs:
  - id: first
    path: 文字/标题
    with: document
    file: first.png
  - id: second
    name: 文字
    with: document
    file: second.png
  - id: third
    path: 正式/素材组/图标
    with: bounds
    file: third.png
`

const POLICY = { mode: 'strict' }

/** Independent PNG chunk walk: signature, CRC, order, pHYs and colour declarations. */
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
  const idats = chunks.filter(({ type }) => type === 'IDAT')
  assert.ok(idats.length >= 1)
  assert.equal(chunks.indexOf(idats.at(-1)) - chunks.indexOf(idats[0]), idats.length - 1, 'IDAT chunks must be consecutive')
  const phys = chunks.filter(({ type }) => type === 'pHYs')
  let resolution = null
  if (phys.length) {
    assert.equal(phys.length, 1, 'duplicate pHYs')
    assert.equal(phys[0].length, 9)
    assert.ok(phys[0].at > chunks[0].at && phys[0].at < idats[0].at, 'pHYs must be before IDAT')
    const p = new DataView(phys[0].data.buffer, phys[0].data.byteOffset, 9)
    assert.equal(phys[0].data[8], 1, 'pHYs unit must be metre')
    resolution = { x: p.getUint32(0), y: p.getUint32(4), unit: 1 }
  }
  return { chunks, resolution, types: chunks.map(({ type }) => type) }
}

/**
 * Independent expected frame for the first target: the adapter places the
 * 2x3 source at document (180,481) inside the 58x58 vector frame, so a 2x3
 * opaque block appears at (4,3). Directional trim keeps [0,6)x[0,6).
 */
function expectedFrame() {
  const { width, height } = VECTOR_AREA
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 3; y < 6; y++)
    for (let x = 4; x < 6; x++)
      data.set(CONTENT, (y * width + x) * 4)
  return { width, height, data }
}

/** Independent rectangle copy (not the production trim/crop routine). */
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

/** Independent clockwise 90-degree rotation. */
function rotated(source) {
  const { width, height, data } = source
  const out = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      out.set(data.subarray((y * width + x) * 4, (y * width + x + 1) * 4), (x * height + height - 1 - y) * 4)
  return { width: height, height: width, data: out }
}

/** A controllable EngineRaster: window-sized pixels plus optional receipts. */
function pixelsFor(options, target, extra = {}) {
  const width = options.text?.window?.width ?? Math.max(1, (target.right ?? 0) - (target.left ?? 0))
  const height = options.text?.window?.height ?? Math.max(1, (target.bottom ?? 0) - (target.top ?? 0))
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(CONTENT, i)
  return { width, height, data, ...extra }
}

/** Controlled PsdEngine: records the single call per target, never a warm-up. */
function controlledEngine(handler) {
  const calls = []
  const engine = {
    render(target, options) {
      calls.push({ target, options })
      assert.equal(options.crop, 'bounds')
      assert.equal(options.format, 'raw')
      assert.ok(options.document?.children?.length >= 1, 'isolated document')
      return handler({ target, options, calls })
    },
  }
  return { calls, engine, renderer: (psd) => psdRenderer(psd, engine) }
}

const byName = (result, name) => result.artifacts.find((artifact) => artifact.name === name)
const textDiag = (result) => result.diagnostics.filter((d) => d.code.startsWith('TEXT_'))

/** The first target in FAIL_YAML succeeds; the second is the joint failure. */
function failScenario(deliver) {
  return ({ options, target, calls }) => {
    if (calls.length === 1) return pixelsFor(options, target, {
      colorEvidence: { state: 'converted', output: 'srgb' },
      text: (options.text?.candidates ?? []).map(({ key }) => ({ key, state: 'cached' })),
    })
    return deliver({ options, target })
  }
}

test('#1-#6: one validate/run chain through public psdRenderer and a controlled PsdEngine', async () => {
  const psd = roundTrip()
  const engine = controlledEngine(({ options, target, calls }) => {
    const candidates = options.text?.candidates ?? []
    if (calls.length === 1) {
      assert.equal(candidates.length, 0, 'a layer-only target has no text candidates')
      return pixelsFor(options, target, { colorEvidence: { state: 'converted', output: 'srgb' } })
    }
    // #6: full font verification for the controlled candidates of the same call.
    assert.ok(candidates.length >= 2, 'two text candidates in the same call')
    const keys = candidates.map(({ key }) => key)
    assert.equal(new Set(keys).size, keys.length, 'per-call unique keys')
    for (const candidate of candidates) {
      assert.ok(candidate.source && candidate.input)
      assert.deepEqual(candidate.via, [])
    }
    return pixelsFor(options, target, {
      colorEvidence: { state: 'already-srgb', output: 'srgb' },
      text: candidates.map(({ key }, index) => ({
        key,
        ...(index === 0
          ? { state: 'cached' }
          : { state: 'redrawn', complete: true, fonts: [{ state: 'exact', requested: FONT_B, actual: FONT_B }] }),
      })),
    })
  })

  const pipeline = createPipeline(JOINT_YAML)
  const qc = await pipeline.validate(psd)
  assert.equal(qc.status, 'succeeded', JSON.stringify(qc.diagnostics))
  assert.deepEqual(qc.diagnostics, [])
  assert.equal(qc.targets.length, 2)
  assert.deepEqual(qc.targets[0].area, VECTOR_AREA, '#2 vector geometry, not the 60x60 saved pixels')
  assert.deepEqual(qc.targets[0].layer, TARGET_REF, '#1 effective visibility')
  assert.deepEqual(qc.targets[0].marker, MARKER_REF, '#1 hidden independent marker')
  assert.deepEqual(qc.targets[0].sourceResolution?.x, { value: 72, unit: 'PPI' })
  assert.deepEqual(qc.targets[0].sourceResolution?.y, { value: 144, unit: 'PPI' })
  assert.equal(qc.targets[0].colorSource, undefined, 'validate alone never classifies the colour source')
  assert.deepEqual(qc.artifacts, [])
  assert.equal(engine.calls.length, 0, 'validate requests no pixels')

  const run = await pipeline.run(psd, { renderer: engine.renderer(psd), color: POLICY })
  assert.equal(run.status, 'succeeded', JSON.stringify(run.diagnostics))
  assert.deepEqual(run.diagnostics.filter(({ severity }) => severity === 'error'), [])
  assert.equal(run.targets[0].colorSource, 'icc', '#5 explicit source colour state')
  assert.deepEqual(run.colors?.map(({ targetIndex, decision, evidence }) => [targetIndex, decision, evidence.state]), [
    [0, 'srgb', 'converted'],
    [1, 'srgb', 'already-srgb'],
  ])
  assert.deepEqual(run.artifacts.map(({ name, width, height, targetIndex }) => [name, width, height, targetIndex]), [
    ['icon.png', TRIMMED.width, TRIMMED.height, 0],
    ['rotated.png', TRIMMED.height, TRIMMED.width, 0],
    ['icon.webp', TRIMMED.width, TRIMMED.height, 0],
    ['title.png', CANVAS.width, CANVAS.height, 1],
  ])
  // #1-#6 share one actual render per target: no warm-up, no second evidence call.
  assert.equal(engine.calls.length, 2, 'one engine call per target')
  assert.deepEqual(engine.calls[0].options.color, { target: 'srgb' })
  assert.equal(engine.calls[0].options.text, undefined, 'no candidates -> no text request')
  assert.ok(engine.calls[1].options.text, 'text request travels with the same call')
  assert.deepEqual(engine.calls[1].options.color, { target: 'srgb' })
  assert.deepEqual(engine.calls[1].options.text.area, { x: 0, y: 0, width: 600, height: 600 })
  assert.deepEqual(engine.calls[1].options.text.candidates.map((c) => c.input.name), ['标题', '副标题'])

  const source = expectedFrame()
  const trimmed = expectRect(source, 0, 0, TRIMMED.width, TRIMMED.height)
  const turned = rotated(trimmed)
  const icon = byName(run, 'icon.png')
  for (const [artifact, want] of [[icon, trimmed], [byName(run, 'rotated.png'), turned]]) {
    const decoded = await decodeImage(artifact.data)
    assert.deepEqual([decoded.width, decoded.height], [want.width, want.height])
    assert.deepEqual([...decoded.data], [...want.data], artifact.name)
  }
  assert.deepEqual([...(await decodeImage(icon.data)).data.subarray((3 * 6 + 4) * 4, (3 * 6 + 5) * 4)], CONTENT, 'source block at (4,3)')

  // #4/#5: exactly one pHYs and one sRGB per enabled PNG, density swapped by rotation.
  for (const [name, density] of [
    ['icon.png', PPM],
    ['rotated.png', { x: PPM.y, y: PPM.x }],
    ['title.png', null],
  ]) {
    const { chunks, resolution, types } = readPng(byName(run, name).data)
    assert.deepEqual(resolution, density ? { ...density, unit: 1 } : null, name)
    assert.equal(chunks.filter(({ type }) => type === 'pHYs').length, density ? 1 : 0, name)
    assert.deepEqual(types.filter((t) => t === 'sRGB'), ['sRGB'], name)
    const srgb = chunks.find(({ type }) => type === 'sRGB')
    assert.ok(srgb)
    assert.equal(srgb.length, 1)
    assert.deepEqual([...srgb.data], [0], 'perceptual intent')
    assert.ok(types.indexOf('sRGB') < types.indexOf('IDAT'))
    assert.ok(types.indexOf('sRGB') < types.indexOf('pHYs') || density === null)
    assert.deepEqual(types.filter((t) => ['iCCP', 'gAMA', 'cHRM', 'cICP', 'mDCV', 'cLLI'].includes(t)), [])
  }
  assert.deepEqual([...byName(run, 'icon.webp').data.subarray(0, 4)], [82, 73, 70, 70])
})

/** #5 RFC 121/123/142: three shapes of a same-call colour+text double failure. */
const FAILURES = [
  {
    id: 'returned EngineRaster carries both failed receipts',
    textCode: 'TEXT_FONT_UNVERIFIED',
    // Line 121: an EngineRaster with colorEvidence.failed and a complete text report.
    deliver: ({ options, target }) => pixelsFor(options, target, {
      colorEvidence: { state: 'failed', reason: 'icc transform rejected', engineCode: 'ICC_X' },
      text: (options.text?.candidates ?? []).map(({ key }) => ({
        key, state: 'redrawn', complete: true,
        fonts: [{ state: 'unknown' }],
      })),
    }),
  },
  {
    id: 'TEXT_BLOCKED carries the failed colour receipt',
    textCode: 'TEXT_FONT_SUBSTITUTED',
    deliver: ({ options }) => {
      const error = new Error('text blocked')
      error.code = 'TEXT_BLOCKED'
      error.text = (options.text?.candidates ?? []).map(({ key }) => ({
        key, state: 'redrawn', complete: true,
        fonts: [{ state: 'substituted', requested: FONT_B, actual: 'JointC-Regular' }],
      }))
      error.colorEvidence = { state: 'failed', reason: 'icc transform rejected', engineCode: 'ICC_X' }
      throw error
    },
  },
  {
    id: 'COLOR_CONVERSION_FAILED carries a complete text report',
    textCode: 'TEXT_FONT_MISSING',
    deliver: ({ options }) => {
      const error = new Error('icc transform rejected')
      error.code = 'COLOR_CONVERSION_FAILED'
      error.text = (options.text?.candidates ?? []).map(({ key }) => ({
        key, state: 'redrawn', complete: true,
        fonts: [{ state: 'missing', requested: FONT_B }],
      }))
      throw error
    },
  },
]

/**
 * One counted SDK bundle exposes the real encoder calls of one joint-failure
 * batch. The same createPipeline/run chain through psdRenderer, the controlled
 * PsdEngine and the diagnostic classes is bundled together, with only the
 * @jsquash PNG/JPEG codecs wrapped so their calls stay in the original batch.
 */
async function jointFailureBatch(deliver) {
  const build = await buildCountedSdk({ fullChain: true })
  try {
    const api = await import(pathToFileURL(build.outfile).href)
    api.configureImageCodecs({ wasmBaseUrl: new URL('../../image/dist/wasm/', import.meta.url).href })
    const psd = roundTrip()
    // Observe the real encoder counters at the very entrance of the second
    // engine call. The first target has already been rendered and encoded by
    // then; no codec call may happen from here until the batch ends.
    let secondCallEntry = null
    const engine = controlledEngine((call) => {
      if (call.calls.length === 2) secondCallEntry = snapshot()
      return failScenario(deliver)(call)
    })
    const before = snapshot()
    // One bundle graph holds the SDK, the adapter and the runtime, so
    // createPipeline, psdRenderer and every diagnostic class keep one identity.
    // Its only difference is the wrapped, real @jsquash PNG/JPEG codecs.
    const result = await api.createPipeline(FAIL_YAML).run(psd, {
      renderer: api.psdRenderer(psd, engine.engine),
      color: POLICY,
    })
    return { result, engine, secondCallEntry, before, after: snapshot(), calls: delta(before, snapshot()) }
  } finally {
    await build.cleanup()
  }
}

for (const scenario of FAILURES) {
  test(`#5 l.121/123/142 joint failure: ${scenario.id}`, async () => {
    const { result, engine, secondCallEntry, before, after, calls } = await jointFailureBatch(scenario.deliver)
    assert.equal(result.status, 'failed', JSON.stringify(result.diagnostics))
    assert.deepEqual(result.artifacts, [], 'all prior artifacts are cleared')

    // #6: multiple locatable text diagnostics keep their state priority;
    // colour failure overrides a text-only unsupported verdict.
    const diag = result.diagnostics
    const textCodes = diag.filter(({ code }) => code.startsWith('TEXT_')).map(({ code }) => code)
    assert.equal(textCodes.length, 2, 'one locatable conclusion per text candidate')
    // Each of the three failure shapes has its own exact font verdict: the
    // returned-receipt shape is unverified, TEXT_BLOCKED is substituted and
    // COLOR_CONVERSION_FAILED is missing. Both candidates share that state.
    assert.deepEqual(textCodes, [scenario.textCode, scenario.textCode], scenario.id + ' exact text state for both candidates')
    assert.equal(diag.filter(({ code }) => code === 'COLOR_CONVERSION_FAILED').length, 1, 'exactly one colour failure')
    assert.equal(diag.filter(({ code }) => code === 'EXPORT_FAILED').length, 0, 'no generic error appended')
    assert.equal(diag.filter(({ code }) => code === 'UNSUPPORTED').length, 0)
    for (const item of textDiag(result)) {
      assert.equal(item.severity, 'error')
      assert.equal(item.outputId, 'second')
      assert.equal(item.layerId, '805', 'layerId still points at the export target')
      assert.ok(item.text?.layer?.indices?.length, 'text.layer locates the real text layer')
      assert.deepEqual(item.text.inside, [], 'location stays in the root document')
    }
    const locations = textDiag(result).map((d) => JSON.stringify(d.text.layer))
    assert.equal(new Set(locations).size, 2, 'distinct text locations are preserved')

    assert.deepEqual(result.colors?.map(({ targetIndex, decision }) => [targetIndex, decision]), [
      [0, 'srgb'],
      [1, 'blocked'],
    ], 'exactly one failed / blocked record for the failing target')
    assert.equal(result.colors[1].evidence.state, 'failed')
    assert.equal(engine.calls.length, 2, 'one render for first, one for the double failure')
    assert.equal(byName(result, 'second.png'), undefined, 'the blocked target is never encoded')
    assert.equal(byName(result, 'third.png'), undefined, 'third target never reached')
    // Real encoder observations in the original batch: the first target did
    // complete one PNG encode before the joint failure; the blocked target and
    // every later target produced no encode and no decode at all.
    assert.deepEqual(calls.encoded, ['png'], scenario.id + ' exact completed encoder calls')
    assert.equal(calls.encode, 1, scenario.id + ' one PNG encode in the batch')
    assert.equal(calls.jpegEncode, 0, scenario.id + ' no JPEG encode')
    assert.equal(calls.decode, 0, scenario.id + ' no decode in the batch')
    assert.deepEqual(calls.inputs, [[CANVAS.width, CANVAS.height]], scenario.id + ' the encoded input is the first document-wide target')
    assert.deepEqual(calls.outputs, [], scenario.id + ' no decoded output')
    // Snapshot at the entrance of the second engine call: the first 600x600
    // target is already encoded, and the failing target plus every later
    // target add zero codec calls before the batch ends.
    assert.ok(secondCallEntry, 'the second engine call was observed')
    assert.equal(delta(before, secondCallEntry).encode, 1, scenario.id + ' first item encoded before the second render')
    assert.deepEqual(delta(before, secondCallEntry).inputs, [[CANVAS.width, CANVAS.height]], scenario.id + ' first item was document-wide')
    assert.deepEqual(delta(secondCallEntry, after), {
      encode: 0, decode: 0, jpegEncode: 0, inputs: [], outputs: [], encoded: [],
    }, scenario.id + ' no codec call after the second engine call')
  })
}

/** Joint single-sided blocks and opt-in backwards compatibility; no matrix duplication. */
test('#5/#6: colour-only, text-only and no-opt-in compatibility in the joint chain', async () => {
  const psd = roundTrip()
  // Colour blocks on the second target while text evidence is fully acceptable.
  const colourOnly = controlledEngine(failScenario(({ options, target }) => pixelsFor(options, target, {
    colorEvidence: { state: 'failed', reason: 'icc transform rejected' },
    text: (options.text?.candidates ?? []).map(({ key }) => ({
      key, state: 'redrawn', complete: true,
      fonts: [{ state: 'exact', requested: FONT_A, actual: FONT_A }],
    })),
  })))
  const blocked = await createPipeline(FAIL_YAML).run(psd, {
    renderer: colourOnly.renderer(psd), color: POLICY,
  })
  assert.equal(blocked.status, 'failed')
  assert.deepEqual(blocked.artifacts, [])
  assert.equal(blocked.diagnostics.filter(({ code }) => code.startsWith('TEXT_')).length, 0, 'acceptable text report emits no diagnostics')
  assert.equal(blocked.diagnostics.filter(({ code }) => code === 'COLOR_CONVERSION_FAILED').length, 1)
  assert.deepEqual(blocked.colors?.map(({ targetIndex, decision }) => [targetIndex, decision]), [[0, 'srgb'], [1, 'blocked']])
  assert.equal(colourOnly.calls.length, 2, 'no third target')

  // Text blocks on the second target while the colour receipt is acceptable.
  const textOnly = controlledEngine(failScenario(({ options }) => {
    const error = new Error('text blocked')
    error.code = 'TEXT_BLOCKED'
    error.text = (options.text?.candidates ?? []).map(({ key }) => ({
      key, state: 'redrawn', complete: true,
      fonts: [{ state: 'substituted', requested: FONT_B, actual: 'JointC-Regular' }],
    }))
    throw error
  }))
  const textBlocked = await createPipeline(FAIL_YAML).run(psd, {
    renderer: textOnly.renderer(psd), color: POLICY,
  })
  assert.equal(textBlocked.status, 'failed')
  assert.deepEqual(textBlocked.artifacts, [])
  assert.equal(textBlocked.diagnostics.filter(({ code }) => code === 'COLOR_CONVERSION_FAILED').length, 0)
  assert.ok(textBlocked.diagnostics.some(({ code }) => code === 'TEXT_FONT_SUBSTITUTED'))
  assert.equal(textBlocked.colors?.length, 1, 'only the first target has a colour record')
  assert.equal(textOnly.calls.length, 2)

  // Without opt-in, an old plain-RGBA engine keeps the old behaviour: no colour
  // request, no colour records, no inferred sRGB block, no text diagnostics.
  const legacy = controlledEngine(({ options, target }) => pixelsFor(options, target, {
    text: (options.text?.candidates ?? []).map(({ key }) => ({ key, state: 'cached' })),
  }))
  const old = await createPipeline(FAIL_YAML).run(psd, { renderer: legacy.renderer(psd) })
  assert.equal(old.status, 'succeeded', JSON.stringify(old.diagnostics))
  assert.equal(old.colors, undefined)
  assert.equal(old.diagnostics.filter(({ code }) => code.startsWith('TEXT_') || code.startsWith('COLOR_')).length, 0)
  assert.equal(legacy.calls[0].options.color, undefined)
  assert.equal(readPng(byName(old, 'first.png').data).types.filter((t) => t === 'sRGB').length, 0)
  assert.deepEqual(old.artifacts.map(({ name }) => name), ['first.png', 'second.png', 'third.png'])
})
