// #5 controlled-engine acceptance shared by Node.js, the Chromium page and a
// real module Worker. Pure ESM: no Node imports and no production colour helper.
import {
  parsePng, stripColourAndPhys, readPhys, EXPECTED_RGBA, FIXED_PPM,
  colorSamples, cICP, mDCV, cLLI, chunk, concat, sig, ihdr, idat, iend, srgb, iccp, plte,
} from '../packages/image/test/color-samples.mjs'

const COLORS = ['sRGB', 'iCCP', 'gAMA', 'cHRM', 'cICP', 'mDCV', 'cLLI']
const coloursOf = (bytes) => parsePng(bytes).map((c) => c.type).filter((t) => COLORS.includes(t))
const types = (bytes) => parsePng(bytes).map((c) => c.type)
const catcher = async (fn) => {
  try { return { value: await fn(), error: null } } catch (error) { return { value: null, error: error?.name || 'Error' } }
}
/** Five sentinels on each side of a padded, non-zero-offset PNG sample view. */
const sentinelState = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes.byteOffset < 5) return null
  const trailing = bytes.buffer.byteLength - (bytes.byteOffset + bytes.byteLength)
  if (trailing < 5) return null
  const all = new Uint8Array(bytes.buffer)
  const after = bytes.byteOffset + bytes.byteLength
  return {
    offset: bytes.byteOffset,
    before: Array.from(all.subarray(bytes.byteOffset - 5, bytes.byteOffset)),
    after: Array.from(all.subarray(after, after + 5)),
  }
}
const frame = (width = 2, height = 1) => ({
  width, height,
  data: new Uint8ClampedArray(Array.from({ length: width * height }, (_, i) => [
    (i * 37) % 256, (i * 19) % 256, 173, 255,
  ]).flat()),
})
const document = (extra = {}) => ({
  width: 4, height: 3, imageResources: {},
  children: [
    { id: 1, name: 'A', left: 0, top: 0, right: 2, bottom: 1, imageData: frame() },
    { id: 2, name: 'B', left: 0, top: 1, right: 2, bottom: 2, imageData: frame() },
  ],
  ...extra,
})
const simpleDoc = () => document({ imageResources: { iccProfile: Uint8Array.of(1, 2, 3) } })
const resolutionDoc = () => document({
  imageResources: { iccProfile: Uint8Array.of(1, 2, 3), resolutionInfo: { horizontalResolution: 72, verticalResolution: 144 } },
})

const converted = { state: 'converted', output: 'srgb' }
const unknown = { state: 'unknown', reason: 'missing-evidence' }

const rendererFor = (api, value, calls = []) => api.createRenderer({
  render: (request) => {
    calls.push({ color: request.color, layerId: request.layer.id })
    const pixels = frame(request.area.width, request.area.height)
    return value === null ? pixels : { ...pixels, colorEvidence: value }
  },
})

const pipelineCase = async (api, id, yaml, psd, options = {}) => {
  const calls = []
  const renderer = rendererFor(api, options.value === undefined ? converted : options.value, calls)
  const result = await api.createPipeline(yaml).run(psd, {
    renderer,
    ...(options.color ? { color: options.color } : {}),
  })
  const artifacts = []
  for (const a of result.artifacts) {
    const decoded = await api.decodeImage(a.data)
    artifacts.push({
      name: a.name, mediaType: a.mediaType, width: a.width, height: a.height,
      bytes: Array.from(a.data),
      colors: a.mediaType === 'image/png' ? coloursOf(a.data) : [],
      order: a.mediaType === 'image/png' ? types(a.data) : [],
      phys: a.mediaType === 'image/png' ? readPhys(a.data) : null,
      targetIndex: a.targetIndex ?? null,
      rgba: Array.from(decoded.data),
    })
  }
  return {
    id,
    status: result.status,
    codes: result.diagnostics.map((d) => [d.code, d.severity]),
    colors: result.colors ?? null,
    requests: calls,
    artifacts,
  }
}

/** Fixed expectations: checked before any cross-end equality. */
export const EXPECTATIONS = {
  old: { status: 'succeeded', codes: [], colors: null, requests: [undefined], names: ['a.png'], colorsInPng: [[]] },
  strictReject: { status: 'rejected', codes: [['COLOR_UNCONFIRMED', 'error']], decisions: ['blocked'] },
  reportWarning: { status: 'succeeded', codes: [['COLOR_UNCONFIRMED', 'warning']], decisions: ['unmarked'] },
  confirmed: { status: 'succeeded', codes: [], decisions: ['srgb'] },
  assumed: { status: 'succeeded', codes: [['COLOR_ASSUMED_SRGB', 'info']], decisions: ['assumed-srgb'] },
  failed: { status: 'failed', codes: [['COLOR_CONVERSION_FAILED', 'error']], decisions: ['srgb', 'blocked'] },
  mixed: { status: 'succeeded', codes: [], decisions: ['srgb', 'srgb'], names: ['a/1.png', 'a/2.png', 'a.jpg', 'a.webp', 'b.png'] },
}

/** Independently constructed samples for the single PNG chunk-writing entry point. */
export const writerSamples = colorSamples()

/** Browser-shaped samples: five sentinels on each side of a non-zero-offset view. */
export function paddedSamples(samples = writerSamples) {
  return samples.map(([id, bytes]) => {
    const padded = new Uint8Array(bytes.length + 10).fill(77)
    padded.set(bytes, 5)
    return [id, padded.subarray(5, 5 + bytes.length)]
  })
}
export const colorChunkBuilders = { cICP, mDCV, cLLI, chunk, concat, sig, ihdr, idat, iend, srgb, iccp, plte }

export async function runColorAcceptance(api, writer, samples = writerSamples) {
  const cases = []
  const basic = 'id: c\noutputs: [{id: a, name: A, file: a.png}]'
  cases.push(await pipelineCase(api, 'old', basic, simpleDoc()))
  cases.push(await pipelineCase(api, 'strictReject', basic, simpleDoc(), { color: { mode: 'strict' }, value: unknown }))
  cases.push(await pipelineCase(api, 'reportWarning', basic, simpleDoc(), { color: { mode: 'report' }, value: unknown }))
  cases.push(await pipelineCase(api, 'confirmed', basic, simpleDoc(), { color: { mode: 'strict' } }))
  cases.push(await pipelineCase(api, 'assumed', basic, document(), {
    color: { mode: 'strict', untagged: 'assume-srgb' }, value: { state: 'untagged', basis: 'source-bytes' },
  }))
  cases.push(await pipelineCase(api, 'resolution', `id: c
outputs: [{id: a, name: A, preservePngResolution: true, color: strict, file: a.png}]
`.replace(', color: strict', ''), resolutionDoc(), { color: { mode: 'strict' } }))
  const two = `id: c
outputs:
  - {id: a, name: A, file: a.png}
  - {id: b, name: B, file: b.png}
  - {id: c, name: A, file: c.png}
`
  {
    const calls = []
    let count = 0
    const failing = api.createRenderer({
      render: (request) => {
        calls.push(request.layer.id)
        if (++count === 2) {
          const error = new Error('engine profile bad')
          error.code = 'COLOR_CONVERSION_FAILED'
          throw error
        }
        return { ...frame(request.area.width, request.area.height), colorEvidence: converted }
      },
    })
    const result = await api.createPipeline(two).run(simpleDoc(), { renderer: failing, color: { mode: 'strict' } })
    cases.push({
      id: 'failed', status: result.status, codes: result.diagnostics.map((d) => [d.code, d.severity]),
      colors: result.colors, renders: calls.length,
      artifacts: result.artifacts.map((a) => a.name),
    })
  }
  cases.push(await pipelineCase(api, 'mixed', `id: c
outputs:
  - id: a
    name: A
    edit: [{ rotate: 90 }]
    variants:
      - file: "a/{part}.png"
        edit: [{ split: { rows: 2 } }]
      - file: a.jpg
      - file: a.webp
  - {id: b, name: B, file: b.png}
`, simpleDoc(), { color: { mode: 'strict' } }))

  // Direct public encodeImage fourth argument and the internal single-pass writer.
  const image = { width: 2, height: 1, data: Uint8ClampedArray.from([220, 12, 50, 255, 11, 60, 200, 128]) }
  const direct = []
  for (const [id, options] of [
    ['srgb', { color: 'srgb' }],
    ['unmarked', { color: 'unmarked' }],
    ['both', { color: 'srgb', resolution: { x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } } }],
    ['none', {}],
    ['bad', { color: 'other' }],
  ]) {
    const outcome = await catcher(() => api.encodeImage(image, 'png', undefined, options))
    let rgba = null
    if (outcome.value) rgba = Array.from((await api.decodeImage(outcome.value)).data)
    direct.push({
      id, error: outcome.error,
      colors: outcome.value ? coloursOf(outcome.value) : null,
      order: outcome.value ? types(outcome.value) : null,
      phys: outcome.value ? readPhys(outcome.value) : null,
      rgba,
    })
  }
  direct.push(await catcher(() => api.encodeImage(image, 'webp', 90, { color: 'srgb' }))
    .then((o) => ({ id: 'nonPng', error: o.error })))

  const writerCases = []
  for (const [id, bytes] of samples) {
    // The browser passes padded views with a non-zero byteOffset; capture their
    // sentinels before the writer runs so every end can verify they stayed put.
    const sentinels = sentinelState(bytes)
    for (const [variant, options] of [
      ['srgb', { color: 'srgb' }],
      ['unmarked', { color: 'unmarked' }],
      ['both', { color: 'srgb', ppm: FIXED_PPM }],
      ['keep', {}],
    ]) {
      const outcome = await catcher(() => Promise.resolve(writer.writePngOptions(bytes, options)))
      const current = sentinelState(bytes)
      let rgba = null
      // Samples with an invalid sRGB intent are not decodable by jSquash; the
      // empty-options fast path returns them unchanged, so only parse them.
      if (outcome.value && !id.startsWith('reject-') && !['srgb-empty','srgb-two-bytes','duplicate-srgb','srgb-intent-4','srgb-intent-255'].includes(id)) rgba = Array.from((await api.decodeImage(outcome.value)).data)
      const parsed = await catcher(() => Promise.resolve({
        colors: outcome.value ? coloursOf(outcome.value) : null,
        order: outcome.value ? types(outcome.value) : null,
        phys: outcome.value ? (() => { try { return readPhys(outcome.value) } catch { return 'invalid' } })() : null,
        stripped: outcome.value ? Array.from(stripColourAndPhys(outcome.value)) : null,
      }))
      writerCases.push({
        id: id + '/' + variant,
        error: outcome.error,
        parseError: parsed.error,
        colors: parsed.value?.colors ?? null,
        order: parsed.value?.order ?? null,
        phys: parsed.value?.phys ?? null,
        stripped: parsed.value?.stripped ?? null,
        rgba,
        sentinels: sentinels ? { ...sentinels, unchanged: JSON.stringify(current) === JSON.stringify(sentinels),
          sameView: outcome.value === bytes, outputOffset: outcome.value?.byteOffset ?? null } : null,
      })
    }
  }
  return { cases, direct, writerCases, writerIds: samples.map(([id]) => id), expectedRgba: EXPECTED_RGBA }
}
