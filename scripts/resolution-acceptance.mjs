// Shared #4 acceptance cases for Node.js and a real browser module Worker.
// Pure ESM: no Node imports, no production chunk writer/conversion/CRC reuse.
import {
  chunk, concat, sig, ihdr, idat, iend, phys, readPhys, stripPhys,
  parsePng, EXPECTED_RGBA, ICC_ZLIB, gama, chrm, srgb, iccp, plte, splitIdats,
} from './resolution-samples.mjs'

export { chunk, concat, sig, ihdr, idat, iend, phys, readPhys, stripPhys, parsePng, EXPECTED_RGBA, ICC_ZLIB, gama, chrm, srgb, iccp, plte, splitIdats }

/** Fixed resource 1005 raw bytes: 16.16 fixed point in PPI plus display flags. */
export function resolutionResource(x, y, xUnit = 1, yUnit = 2, widthUnit = 1, heightUnit = 1) {
  const bytes = new Uint8Array(16)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, Math.round(x * 65536))
  view.setUint16(4, xUnit)
  view.setUint16(6, widthUnit)
  view.setUint32(8, Math.round(y * 65536))
  view.setUint16(12, yUnit)
  view.setUint16(14, heightUnit)
  return bytes
}

import { psdWithResolution, resourceBytesFromPsd, solid } from '../packages/core/test/helpers/resolution.mjs'
export { psdWithResolution, resourceBytesFromPsd }

export function acceptanceFrame({ width, height }) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4
      data[at] = (x * 37 + y * 11) % 256
      data[at + 1] = (x * 19 + y * 53) % 256
      data[at + 2] = 173
      data[at + 3] = x === 0 ? 0 : (x * 29 + y * 7) % 256
    }
  return { width, height, data }
}

const info = (x, y) => ({ horizontalResolution: x, verticalResolution: y })
export const doc = (x, y, extra = {}) => ({
  width: 16,
  height: 16,
  imageResources: { resolutionInfo: info(x, y) },
  children: [{ id: 1, name: 'A', left: 1, top: 2, right: 9, bottom: 10 }],
  ...extra,
})
export const deterministicRenderer = (api) =>
  api.createRenderer({ render: ({ area }) => acceptanceFrame(area) })

export const ACCEPTANCE_YAML = `id: png-resolution-acceptance
outputs:
  - id: cover
    name: A
    preservePngResolution: true
    variants:
      - file: cover.png
      - file: preview.png
        edit: [{ resize: { scale: 0.5 } }]
      - file: preview.webp
  - id: plain
    name: A
    file: plain.png
`

const catcher = async (fn) => {
  try {
    return { value: await fn(), error: null }
  } catch (error) {
    return { value: null, error: error?.name || 'Error' }
  }
}

async function entriesFrom(api, result) {
  const artifacts = []
  for (const artifact of result.artifacts) {
    const bytes = artifact.data
    const decoded = artifact.mediaType === 'image/png' || artifact.mediaType === 'image/webp' || artifact.mediaType === 'image/jpeg'
      ? await api.decodeImage(bytes)
      : null
    artifacts.push({
      name: artifact.name,
      mediaType: artifact.mediaType,
      width: artifact.width,
      height: artifact.height,
      bytes: Array.from(bytes),
      phys: artifact.mediaType === 'image/png' ? readPhys(bytes) : null,
      rgba: decoded ? Array.from(decoded.data) : null,
      decodedSize: decoded ? [decoded.width, decoded.height] : null,
    })
  }
  return artifacts
}

/** Wrap any renderer so the render count is always real, never hard-coded. */
function counted(api, renderer) {
  const counter = { renders: 0 }
  const wrapped = api.createRenderer({ render: (request) => {
    counter.renders++
    return renderer.render(request)
  } })
  return { counter, wrapped }
}

async function pipelineCase(api, id, yaml, document, options = {}) {
  const { counter, wrapped } = counted(api, options.renderer ?? deterministicRenderer(api))
  const result = await api.createPipeline(yaml).run(document, { renderer: wrapped, ...(options.variables ? { variables: options.variables } : {}) })
  const renders = counter.renders
  return {
    id,
    status: result.status,
    codes: result.diagnostics.map((d) => [d.code, d.severity]),
    renders,
    artifacts: await entriesFrom(api, result),
  }
}

/** Fixed, independent expectations: checked before any cross-end equality. */
export const EXPECTATIONS = {
  typical: { status: 'succeeded', codes: [], renders: 2, names: ['cover.png', 'preview.png', 'preview.webp', 'plain.png'], phys: [['cover.png', 2835, 5669], ['preview.png', 2835, 5669], ['plain.png', null]] },
  symmetric: { status: 'succeeded', codes: [], renders: 1, names: ['a.png'], phys: [['a.png', 11811, 11811]] },
  asymmetric: { status: 'succeeded', codes: [], renders: 1, names: ['a.png'], phys: [['a.png', 2835, 5669]] },
  off: { status: 'succeeded', codes: [], renders: 1, names: ['a.png'], phys: [['a.png', null]] },
  false: { status: 'succeeded', codes: [], renders: 1, names: ['a.png'], phys: [['a.png', null]] },
  nonPng: { status: 'succeeded', codes: [], renders: 1, names: ['a.webp'], phys: [] },
  missing: { status: 'succeeded', codes: [['PNG_RESOLUTION_MISSING', 'warning']], renders: 2, names: ['cover.png', 'preview.png', 'preview.webp', 'plain.png'], phys: [['cover.png', null], ['preview.png', null], ['plain.png', null]] },
  invalid: { status: 'rejected', codes: [['PNG_RESOLUTION_INVALID', 'error']], renders: 0, names: [], phys: [] },
  dual: { status: 'unsupported', codes: [['PNG_RESOLUTION_INVALID', 'error'], ['UNSUPPORTED', 'error']], renders: 0, names: [], phys: [] },
  rotations: { status: 'succeeded', codes: [], renders: 1, names: ['a/1.png', 'a/2.png', 'b/1.png', 'b/2.png'], phys: [['a/1.png', 5669, 2835], ['a/2.png', 5669, 2835], ['b/1.png', 2835, 5669], ['b/2.png', 2835, 5669]] },
  encodeFailure: { status: 'failed', codes: [['EXPORT_FAILED', 'error']], renders: 2, names: [], phys: [] },
  fixed: { status: 'succeeded', codes: [], renders: 1, names: ['a.png'], phys: [['a.png', 11811, 11811]] },
  isolationPlaced: { status: 'succeeded', codes: [], renders: 1, names: ['a.png'], phys: [['a.png', 2835, 2835]] },
  isolationInside: { status: 'succeeded', codes: [], renders: 1, names: ['a.png'], phys: [['a.png', 11811, 11811]] },
  isolationCanvas: { status: 'succeeded', codes: [], renders: 1, names: ['a.png'], phys: [['a.png', 11811, 11811]] },
  isolationNoFallback: { status: 'succeeded', codes: [['PNG_RESOLUTION_MISSING', 'warning']], renders: 1, names: ['a.png'], phys: [['a.png', null]] },
  isolationDeep: { status: 'succeeded', codes: [], renders: 1, names: ['a.png'], phys: [['a.png', 2835, 5669]] },
  isolationBitmap: { status: 'succeeded', codes: [['PNG_RESOLUTION_MISSING', 'warning']], renders: 1, names: ['a.png'], phys: [['a.png', null]] },
  isolationUnavailable: { status: 'unsupported', codes: [['UNSUPPORTED', 'error']], renders: 0, names: [], phys: [] },
  mixedSpecs: { status: 'succeeded', codes: [], renders: 1,
    names: ['a/1.png','a/2.png','b/1.png','b/2.png','c/1.jpg','c/2.jpg','d/1.webp','d/2.webp'],
    phys: [['a/1.png',5669,2835],['a/2.png',5669,2835],['b/1.png',2835,5669],['b/2.png',2835,5669]],
    sizes: { 'a/1.png': [2,4], 'a/2.png': [2,4], 'b/1.png': [4,2], 'b/2.png': [4,2] } },
  mixedOff: { status: 'succeeded', codes: [], renders: 1,
    names: ['a/1.png','a/2.png','b/1.png','b/2.png','c/1.jpg','c/2.jpg','d/1.webp','d/2.webp'],
    phys: [['a/1.png',null],['a/2.png',null],['b/1.png',null],['b/2.png',null]] },
  isolationJpeg: { status: 'succeeded', codes: [['PNG_RESOLUTION_MISSING','warning']], renders: 1, names: ['a.png'], phys: [['a.png', null]] },
  rerun: { status: 'succeeded', codes: [], renders: 2, names: ['first.png', 'second.png'], phys: [['first.png', 2835, 5669], ['second.png', 11811, 11811]] },
}

/** The in-memory chunk-writer bundle is injected by the browser harness. */
export async function runAcceptance(api, writer, samples) {
  const cases = []
  // Public pipeline paths: Node package entries or browser pipeline.mjs.
  cases.push(await pipelineCase(api, 'typical', ACCEPTANCE_YAML, doc(72, 144)))
  cases.push(await pipelineCase(api, 'symmetric', 'id: s\noutputs: [{id: a, name: A, preservePngResolution: true, file: a.png}]', doc(300, 300)))
  cases.push(await pipelineCase(api, 'asymmetric', 'id: s\noutputs: [{id: a, name: A, preservePngResolution: true, file: a.png}]', doc(72, 144)))
  cases.push(await pipelineCase(api, 'off', 'id: s\noutputs: [{id: a, name: A, file: a.png}]', doc(72, 144)))
  cases.push(await pipelineCase(api, 'false', 'id: s\noutputs: [{id: a, name: A, preservePngResolution: false, file: a.png}]', doc(72, 144)))
  cases.push(await pipelineCase(api, 'nonPng', 'id: s\noutputs: [{id: a, name: A, preservePngResolution: true, file: a.webp}]', doc(72, 144)))
  cases.push(await pipelineCase(api, 'missing', ACCEPTANCE_YAML, doc(72, 144, { imageResources: {} })))
  cases.push(await pipelineCase(api, 'invalid', ACCEPTANCE_YAML, doc(0, 144)))
  cases.push(await pipelineCase(api, 'dual', 'id: s\noutputs: [{id: a, name: A, preservePngResolution: true, file: a.png}]', {
    ...doc(0, 144),
    children: [{ id: 1, name: 'A', left: 0, top: 0, right: 32769, bottom: 1 }],
  }))
  const rotations = `id: r
presets: { turn: [{ rotate: 90 }] }
outputs:
  - id: tiles
    name: A
    preservePngResolution: true
    edit: [{ rotate: 90 }, { split: { columns: 2 } }]
    variants:
      - file: "a/{part}.png"
      - file: "b/{part}.png"
        edit: [{ preset: turn }]
`
  cases.push(await pipelineCase(api, 'rotations', rotations, doc(72, 144)))
  // A runtime encoder/option failure after a successful target clears the batch.
  cases.push(await pipelineCase(api, 'encodeFailure', `id: f
outputs:
  - id: first
    name: A
    preservePngResolution: true
    file: first.png
  - id: second
    name: A
    file: second.png
    edit: [{ crop: { x: 999, y: 0, width: 1, height: 1 } }]
`, doc(72, 144)))
  const fixed = api.readPsd(psdWithResolution(300, 300, { xUnit: 1, yUnit: 2 }), {
    useRawData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  })
  cases.push(await pipelineCase(api, 'fixed', 'id: f\noutputs: [{id: a, name: A, preservePngResolution: true, with: bounds, file: a.png}]', {
    ...fixed,
    children: [{ name: 'A', left: 0, top: 0, right: 2, bottom: 2 }],
  }, { renderer: api.createRenderer({ render: ({ area }) => {
    const frame = acceptanceFrame(area)
    frame.data[3] = 255
    frame.data[7] = 255
    return frame
  } }) }))

  // P3-9: source isolation with no outer fallback, shared by Node and Worker.
  const innerId = '20953ddb-9391-11ec-b4f1-c15674f50bc4'
  const deepId = '872ba370-befe-4d8f-8b14-4d62a798eaf9'
  const bitmapId = '872ba370-befe-4d8f-8b14-4d62a798eaf8'
  const placed = { name: 'Outer', left: 0, top: 0, right: 4, bottom: 3, placedLayer: { id: innerId, type: 'raster', width: 6, height: 5, transform: [0,0,4,0,4,3,0,3] }, imageData: solid(4, 3, [1, 2, 3, 255]) }
  const makeInner = (info, children) => ({ width: 6, height: 5, ...(info ? { imageResources: { resolutionInfo: info } } : {}), children })
  const innerChildren = [
    { name: 'Mid', left: 0, top: 0, right: 2, bottom: 2, placedLayer: { id: deepId, type: 'raster', width: 4, height: 3, transform: [0,0,2,0,2,2,0,2] }, imageData: solid(2, 2, [4, 5, 6, 255]) },
    { name: 'Inner', left: 0, top: 0, right: 2, bottom: 2, imageData: solid(2, 2, [4, 5, 6, 255]) },
  ]
  const deep = { width: 4, height: 3, imageResources: { resolutionInfo: info(72, 144) }, children: [{ name: 'Deep', left: 0, top: 0, right: 1, bottom: 1, imageData: solid(1, 1, [7, 8, 9, 255]) }] }
  const outer = (inner) => ({
    width: 12, height: 10, imageResources: { resolutionInfo: info(72, 72) },
    linkedFiles: [{ id: innerId, name: 'inner.psb', data: api.writePsdUint8Array(inner) }],
    children: [placed],
  })
  const fullInner = api.writePsdUint8Array({
    ...makeInner(info(300, 300), innerChildren),
    linkedFiles: [{ id: deepId, name: 'deep.psb', data: api.writePsdUint8Array(deep) }],
  })
  const isolationRoot = api.readPsd(api.writePsdUint8Array({
    ...outer(makeInner(info(300, 300), innerChildren)),
    linkedFiles: [{ id: innerId, name: 'inner.psb', data: fullInner }],
  }), { useRawData: true, skipCompositeImageData: true, skipThumbnail: true })
  const enabled = (id, extra) => `id: ${id}
outputs: [{id: a, name: A, preservePngResolution: true, file: a.png${extra ?? ''}}]`
  const name = (n, rest = '') => `id: a
outputs: [{id: a, name: ${n}, preservePngResolution: true, file: a.png${rest}}]`
  cases.push(await pipelineCase(api, 'isolationPlaced', name('Outer'), {
    ...isolationRoot, children: [placed],
  }))
  cases.push(await pipelineCase(api, 'isolationInside', name('Inner', ', inside: { name: Outer }'), isolationRoot))
  cases.push(await pipelineCase(api, 'isolationCanvas', name('Outer', ', type: smartObject, with: smartObjectCanvas'), isolationRoot))
  cases.push(await pipelineCase(api, 'isolationDeep', name('Deep', ', inside: [{ name: Outer }, { name: Mid }], onEmpty: export'), isolationRoot))
  cases.push(await pipelineCase(api, 'isolationNoFallback', name('Inner', ', inside: { name: Outer }'), api.readPsd(api.writePsdUint8Array({
    ...outer(makeInner(undefined, innerChildren)),
    linkedFiles: [{ id: innerId, name: 'inner.psb', data: api.writePsdUint8Array(makeInner(undefined, innerChildren)) }],
  }), { useRawData: true, skipCompositeImageData: true, skipThumbnail: true })))
  cases.push(await pipelineCase(api, 'isolationBitmap', name('Bmp', ', type: smartObject, with: smartObjectCanvas'), {
    width: 8, height: 8, imageResources: { resolutionInfo: info(72, 72) },
    linkedFiles: [{ id: bitmapId, name: 'a.png', data: samples.find(([id]) => id === 'no-colour')[1] }],
    children: [{ name: 'Bmp', left: 0, top: 0, right: 3, bottom: 2, placedLayer: { id: bitmapId, type: 'raster', width: 3, height: 2, transform: [0,0,3,0,3,2,0,2] }, imageData: solid(3, 2, [1, 2, 3, 255]) }],
  }))
  cases.push(await pipelineCase(api, 'isolationUnavailable', name('A', ', inside: { name: Outer }'), {
    width: 8, height: 7,
    children: [{ name: 'Outer', left: 0, top: 0, right: 2, bottom: 2, placedLayer: { id: innerId } }],
  }))

  // P3-9: public scaling, rotation, split, preset rotation and mixed JPEG/WebP specifications.
  const mixedSpecs = `id: mixed
presets: { turn: [{ rotate: 90 }] }
outputs:
  - id: tiles
    name: A
    preservePngResolution: true
    edit: [{ resize: { scale: 0.5 } }, { rotate: 90 }, { split: { columns: 2 } }]
    variants:
      - file: "a/{part}.png"
      - file: "b/{part}.png"
        edit: [{ preset: turn }]
      - file: "c/{part}.jpg"
      - file: "d/{part}.webp"
`
  cases.push(await pipelineCase(api, 'mixedSpecs', mixedSpecs, doc(72, 144)))
  cases.push(await pipelineCase(api, 'mixedOff', mixedSpecs.replace('preservePngResolution: true', 'preservePngResolution: false'), doc(72, 144)))
  // P3-9: an embedded JPEG bitmap provides no PSD resolution and must not fall back.
  cases.push(await pipelineCase(api, 'isolationJpeg', name('Jpg', ', type: smartObject, with: smartObjectCanvas'), {
    width: 8, height: 8, imageResources: { resolutionInfo: info(72, 72) },
    linkedFiles: [{ id: '872ba370-befe-4d8f-8b14-4d62a798eaf7', name: 'a.jpg', data: Uint8Array.of(255,216, 255,194,0,11,8,0,2,0,2,1,1,17,0, 255,218,0,8,1,1,0,0,63,0, 1,2, 255,217) }],
    children: [{ name: 'Jpg', left: 0, top: 0, right: 2, bottom: 2, placedLayer: { id: '872ba370-befe-4d8f-8b14-4d62a798eaf7', type: 'raster', width: 2, height: 2, transform: [0,0,2,0,2,2,0,2] }, imageData: solid(2, 2, [1, 2, 3, 255]) }],
  }))
  // P3-9: a later run with a changed density must not reuse the earlier plan.
  const rerunYaml = 'id: again\noutputs: [{id: a, name: A, preservePngResolution: true, file: "{run}.png"}]'
  const engine = api.createPipeline(rerunYaml)
  const results = []
  const rerunRuns = []
  let totalRenders = 0
  for (const [variable, document] of [['first', doc(72, 144)], ['second', doc(300, 300)]]) {
    const { counter, wrapped } = counted(api, deterministicRenderer(api))
    const result = await engine.run(document, { renderer: wrapped, variables: { run: variable } })
    totalRenders += counter.renders
    rerunRuns.push({ run: variable, status: result.status, codes: result.diagnostics.map((d) => [d.code, d.severity]), renders: counter.renders })
    results.push(...result.artifacts.map((a) => ({ name: a.name, data: a.data, mediaType: a.mediaType, width: a.width, height: a.height })))
  }
  const rerunArtifacts = []
  for (const a of results) {
    const decoded = await api.decodeImage(a.data)
    rerunArtifacts.push({ name: a.name, mediaType: a.mediaType, width: a.width, height: a.height, bytes: Array.from(a.data), phys: a.mediaType === 'image/png' ? readPhys(a.data) : null, rgba: Array.from(decoded.data), decodedSize: [decoded.width, decoded.height] })
  }
  cases.push({
    id: 'rerun',
    status: rerunRuns.every((r) => r.status === 'succeeded') ? 'succeeded' : rerunRuns.find((r) => r.status !== 'succeeded').status,
    codes: rerunRuns.flatMap((r) => r.codes),
    renders: totalRenders,
    runs: rerunRuns,
    artifacts: rerunArtifacts,
  })

  // Independent encodeImage / writer calls, catching exception classes by case.
  const image = { width: 2, height: 1, data: Uint8ClampedArray.from([220, 12, 50, 255, 11, 60, 200, 100]) }
  const direct = []
  for (const [id, resolution, expected] of [
    ['ppi72', { x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } }, [2835, 5669]],
    ['ppcm', { x: { value: 30, unit: 'PPCM' }, y: { value: 60, unit: 'PPCM' } }, [3000, 6000]],
    ['mixed', { x: { value: 72, unit: 'PPI' }, y: { value: 30, unit: 'PPCM' } }, [2835, 3000]],
    ['boundary', { x: { value: 21474836.47, unit: 'PPCM' }, y: { value: 1.125, unit: 'PPCM' } }, [2147483647, 113]],
    ['reject-small', { x: { value: 0.004, unit: 'PPCM' }, y: { value: 30, unit: 'PPCM' } }, null],
    ['reject-large', { x: { value: 21474836.48, unit: 'PPCM' }, y: { value: 30, unit: 'PPCM' } }, null],
    ['reject-zero', { x: { value: 0, unit: 'PPI' }, y: { value: 72, unit: 'PPI' } }, null],
    ['reject-unit', { x: { value: 72, unit: 'bad' }, y: { value: 72, unit: 'PPI' } }, null],
    ['reject-axis', { x: { value: 72, unit: 'PPI' } }, null],
  ]) {
    const outcome = await catcher(() => api.encodeImage(image, 'png', undefined, { resolution }))
    direct.push({
      id,
      error: outcome.error,
      expected,
      phys: outcome.value ? readPhys(outcome.value) : null,
      rgba: outcome.value ? Array.from((await api.decodeImage(outcome.value)).data) : null,
      bytes: outcome.value ? Array.from(outcome.value) : null,
    })
  }
  {
    // Non-zero byteOffset RGBA view with front/back sentinels as encoder input.
    const backing = new Uint8ClampedArray(image.data.length + 10).fill(77)
    backing.set(image.data, 5)
    const view = backing.subarray(5, 5 + image.data.length)
    const outcome = await catcher(() => api.encodeImage({ width: 2, height: 1, data: view }, 'png', undefined, {
      resolution: { x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } },
    }))
    direct.push({
      id: 'offset-view', error: outcome.error, expected: [2835, 5669],
      phys: outcome.value ? readPhys(outcome.value) : null,
      rgba: outcome.value ? Array.from((await api.decodeImage(outcome.value)).data) : null,
      bytes: outcome.value ? Array.from(outcome.value) : null,
      sentinels: [backing[0], backing[4], backing[5 + image.data.length], backing.at(-1)],
      input: Array.from(view),
    })
  }
  direct.push(await catcher(() => api.encodeImage(image, 'webp', 90, {})).then((o) => ({ id: 'nonPng-option', error: o.error })))
  const ppm = []
  for (const [id, resolution] of [
    ['ppi72', { x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } }],
    ['ppcm', { x: { value: 30, unit: 'PPCM' }, y: { value: 60, unit: 'PPCM' } }],
    ['mixed', { x: { value: 72, unit: 'PPI' }, y: { value: 30, unit: 'PPCM' } }],
  ]) {
    const outcome = await catcher(() => Promise.resolve(writer.pixelsPerMetre(resolution)))
    ppm.push({ id, value: outcome.value, error: outcome.error })
  }

  // Fixed PNG samples exercise the single internal chunk-writing entry point.
  // The integer pair is an independent constant; no production conversion is reused.
  const fixedPpm = { x: 2835, y: 5669 }
  const writerCases = []
  for (const [id, sample, mode, request = true] of samples) {
    const outcome = await catcher(() =>
      Promise.resolve(writer.writePngOptions(sample, request ? { ppm: fixedPpm } : {})),
    )
    const kept = await catcher(() => Promise.resolve(writer.writePngOptions(sample, {})))
    writerCases.push({
      id,
      mode,
      request,
      error: outcome.error,
      phys: outcome.value ? readPhys(outcome.value) : null,
      bytes: outcome.value ? Array.from(outcome.value) : null,
      stripped: outcome.value ? Array.from(stripPhys(outcome.value)) : null,
      keptError: kept.error,
      keptBytes: kept.value ? Array.from(kept.value) : null,
      keptPhys: (() => { if (!kept.value) return null; try { return readPhys(kept.value) } catch { return 'invalid' } })(),
    })
  }
  // P3-2: extra cross-end checks with fixed expectations (no pipelineCase rewrites).
  const checks = []
  const check = (id, fn) => catcher(fn).then((o) => checks.push({ id, ...o }))
  const dualYaml = 'id: d\noutputs: [{id: a, name: A, preservePngResolution: true, file: a.png}]'
  const dualDoc = { ...doc(0, 144), children: [{ id: 1, name: 'A', left: 0, top: 0, right: 32769, bottom: 1 }] }
  await check('dualValidate', async () => {
    const result = await api.createPipeline(dualYaml).validate(dualDoc)
    return { status: result.status, codes: result.diagnostics.map((d) => [d.code, d.severity]) }
  })
  const insideRoot = {
    width: 8, height: 7,
    children: [
      { name: 'Plain', left: 0, top: 0, right: 2, bottom: 2, imageData: solid(2, 2, [1, 2, 3, 255]) },
      { name: 'Unavailable', left: 0, top: 0, right: 2, bottom: 2, placedLayer: { id: '20953ddb-9391-11ec-b4f1-c15674f50bc4' } },
    ],
  }
  for (const [id, inside, expected] of [
    ['insideOptionalMiss', '{ name: Absent, required: false }', []],
    ['insideRequiredMiss', '{ name: Absent }', ['LAYER_NOT_FOUND']],
    ['insidePlainLayer', '{ name: Plain }', ['INVALID_INSIDE']],
    ['insideUnavailable', '{ name: Unavailable }', ['UNSUPPORTED']],
  ]) {
    await check(id, async () => {
      const yaml = `id: i
outputs: [{id: a, name: A, preservePngResolution: true, inside: ${inside}, file: a.png}]`
      const result = await api.createPipeline(yaml).run(insideRoot, { renderer: deterministicRenderer(api) })
      return { status: result.status, codes: result.diagnostics.map((d) => [d.code, d.severity]), targets: result.targets.length }
    })
    void expected
  }
  await check('invalidVariantField', async () => {
    api.parsePipeline('id: x\noutputs: [{id: a, name: A, variants: [{file: a.png, preservePngResolution: true}]}]')
    return { status: 'parsed' }
  })
  for (const [id, value] of [['negative', -1], ['nonFinite', Infinity], ['string', '300']]) {
    await check('direct' + id, async () => {
      await api.encodeImage({ width: 1, height: 1, data: new Uint8ClampedArray([1, 2, 3, 255]) }, 'png', undefined, {
        resolution: { x: { value, unit: 'PPI' }, y: { value: 72, unit: 'PPI' } },
      })
      return { status: 'encoded' }
    })
  }
  return { cases, direct, ppm, writerCases, checks }
}
