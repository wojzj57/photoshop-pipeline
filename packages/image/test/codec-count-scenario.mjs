// Shared scenario for the Node and browser-Worker codec-count checks.
// Every expected rectangle is copied from the source by hand, independent of
// the trim implementation under test.
export const WIDTH = 10
export const HEIGHT = 8
export const VISIBLE = [
  [2, 2, [211, 17, 33, 255]],
  [6, 1, [19, 97, 233, 1]],
  [3, 5, [71, 149, 13, 128]],
]
export const TRANSPARENT_RGB = [
  [1, 0, [123, 45, 67, 0]],
  [9, 7, [200, 100, 50, 0]],
]

export function sample() {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4)
  for (const [x, y, rgba] of [...VISIBLE, ...TRANSPARENT_RGB]) data.set(rgba, (y * WIDTH + x) * 4)
  return { width: WIDTH, height: HEIGHT, data }
}

export function sourceBytes() {
  return [...sample().data]
}

export function expectRect(left, top, right, bottom) {
  const source = sample()
  const width = right - left
  const height = bottom - top
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++)
    data.set(
      source.data.subarray(((top + y) * WIDTH + left) * 4, ((top + y) * WIDTH + right) * 4),
      y * width * 4,
    )
  return [...data]
}

export const psd = () => ({ width: WIDTH, height: HEIGHT, children: [{ id: 1, name: 'A', left: 2, top: 2, right: 7, bottom: 6 }] })

/**
 * @param {object} api the exact module under test (same instance for encode/decode)
 * @param {object} host host-only setup: { configure, bytes }
 */
export async function runCodecCountScenario(api, host) {
  const { configureImageCodecs, decodeImage, image, createPipeline, createRenderer } = api
  const source = { width: WIDTH, height: HEIGHT, data: new Uint8ClampedArray(host.bytes()) }
  const before = sourceBytes()
  if (host.configure) configureImageCodecs({ wasmBaseUrl: host.configure })
  const counts = () => globalThis.__pngCodecCounts ?? { encode: 0, decode: 0, inputs: [], outputs: [] }
  const snap = () => {
    const c = counts()
    return { encode: c.encode, decode: c.decode, inputs: [...c.inputs], outputs: [...c.outputs] }
  }
  const diff = (a, b) => ({
    encode: b.encode - a.encode,
    decode: b.decode - a.decode,
    inputs: b.inputs.slice(a.inputs.length),
    outputs: b.outputs.slice(a.outputs.length),
  })
  const check = (condition, message) => {
    if (!condition) throw new Error(message)
  }
  const eq = (a, b, message) => check(JSON.stringify(a) === JSON.stringify(b), message + ': ' + JSON.stringify(a))

  // 1. One fluent .png() from a Raster: zero decodes, one encode of 7x6.
  let start = snap()
  const bytes = await image(source).trim({ right: true, bottom: true }).png()
  let d = diff(start, snap())
  eq(d, { encode: 1, decode: 0, inputs: [[7, 6]], outputs: [] }, 'fluent export codec calls')
  const expectRB = expectRect(0, 0, 7, 6)
  const decodedRB = await decodeImage(bytes)
  eq([decodedRB.width, decodedRB.height], [7, 6], 'fluent artifact geometry')
  eq([...decodedRB.data], expectRB, 'fluent artifact pixels')
  eq([...source.data], before, 'source raster unchanged')

  // 2. One run of the YAML export with N=3 PNG artifacts: zero decodes, N encodes.
  const multiYaml = [
    'id: artwork',
    'outputs:',
    '  - id: title',
  '    name: A',
  '    with: document',
  '    onEmpty: error',
  '    edit:',
    '      - trim: { right: true, bottom: true }',
  '    variants:',
  '      - file: rb.png',
  '      - file: all.png',
  '        edit: [{ trim: { left: true, top: true } }]',
  '      - file: padded.png',
  '        edit: [{ padding: { right: 1 } }]',
  ].join('\n')
  const multi = createPipeline(multiYaml)
  let renders = 0
  const renderer = createRenderer({
    render(request) {
      renders++
      if (request.area.width !== WIDTH || request.area.height !== HEIGHT) throw new Error('Wrong render area')
      return { width: WIDTH, height: HEIGHT, data: new Uint8ClampedArray(source.data) }
    },
  })
  start = snap()
  const result = await multi.run(psd(), { renderer })
  d = diff(start, snap())
  eq(result.status, 'succeeded', 'run status: ' + JSON.stringify(result.diagnostics))
  eq(renders, 1, 'renderer calls')
  eq(d, {
    encode: 3,
    decode: 0,
    inputs: [[7, 6], [5, 5], [8, 6]],
    outputs: [],
  }, 'run codec calls')
  eq(
    result.artifacts.map((a) => [a.name, a.width, a.height]),
    [['rb.png', 7, 6], ['all.png', 5, 5], ['padded.png', 8, 6]],
    'run artifact geometry',
  )
  const wants = [expectRect(0, 0, 7, 6), expectRect(2, 1, 7, 6)]
  for (const [i, artifact] of result.artifacts.entries()) {
    const r = await decodeImage(artifact.data)
    eq([r.width, r.height], [artifact.width, artifact.height], 'decoded geometry ' + artifact.name)
    if (i < 2) eq([...r.data], wants[i], 'decoded pixels ' + artifact.name)
  }

  // 3. Positive control: decodeImage from the SAME module must move the counter.
  // Snapshot after the export interval, then read one artifact back.
  const exported = snap()
  const control = await decodeImage(result.artifacts[0].data)
  const controlDelta = diff(exported, snap())
  eq(controlDelta, { encode: 0, decode: 1, inputs: [], outputs: [[7, 6]] }, 'positive decode control')
  eq([...control.data], expectRB, 'positive control pixels')
  // The export interval itself is already saved; verify it did not decode.
  eq(d.decode, 0, 'no PNG decode during export')

  return {
    fluent: { encode: 1, decode: 0, width: 7, height: 6 },
    run: { encode: d.encode, decode: d.decode, renders, artifacts: result.artifacts.length },
    control: { encode: controlDelta.encode, decode: controlDelta.decode },
    sourceUnchanged: true,
    geometry: result.artifacts.map((a) => [a.name, a.width, a.height]),
  }
}
