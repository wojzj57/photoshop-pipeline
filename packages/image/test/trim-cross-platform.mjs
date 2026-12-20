// Shared cross-platform directional-trim scenario. Runs against the official
// Node packages and the official browser bundle (page + module Worker), never
// against the codec-count test build. Expectations are hand-specified source
// rectangles, independent of the trim implementation.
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

export const yaml = [
  'id: artwork',
  'outputs:',
  '  - id: title',
  '    name: A',
  '    with: document',
  '    onEmpty: error',
  '    edit:',
  '      - trim: { right: true, bottom: true }',
  '    file: title.png',
].join('\n')

export const multiYaml = [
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
  '      - file: rb.jpg',
  '      - file: rb.webp',
].join('\n')

export async function exerciseDirectionalTrim(api) {
  const { image, decodeImage, createPipeline, parsePipeline, createRenderer, encodeImage } = api
  const check = (condition, message) => {
    if (!condition) throw new Error(message)
  }
  const eq = (a, b, message) => check(JSON.stringify(a) === JSON.stringify(b), message + ': ' + JSON.stringify(a))
  const source = { width: WIDTH, height: HEIGHT, data: new Uint8ClampedArray(sourceBytes()) }
  const rb = expectRect(0, 0, 7, 6)
  const all = expectRect(2, 1, 7, 6)

  // 1. Fluent chain and .raw() on the official entry.
  const [raw] = await image(source).trim({ right: true, bottom: true }).raw()
  eq([raw.width, raw.height], [7, 6], 'fluent raw geometry')
  eq([...raw.data], rb, 'fluent raw RGBA')
  const bytes = await image(source).trim({ right: true, bottom: true }).png()
  const decodedFluent = await decodeImage(bytes)
  eq([decodedFluent.width, decodedFluent.height], [7, 6], 'fluent png geometry')
  eq([...decodedFluent.data], rb, 'fluent decoded RGBA')
  eq([...source.data], sourceBytes(), 'source raster unchanged')
  const [fourEdges] = await image(source).trim().raw()
  eq([...(fourEdges.data)], all, 'legacy four-edge raw RGBA')
  // Four-edge trim translates source (2,2) to (0,1): local coordinates shift by
  // the trimmed left/top distances rather than staying unchanged.
  eq([...fourEdges.data.subarray((1 * 5 + 0) * 4, (1 * 5 + 1) * 4)], VISIBLE[0][2], 'translated pixel')
  eq([...source.data.subarray((2 * 10 + 2) * 4, (2 * 10 + 3) * 4)], VISIBLE[0][2], 'original pixel')

  // 2. Byte input must decode exactly once (P3-8 positive counterexample).
  // The wrapper build is not involved here; encode a real PNG then pass bytes.
  const inputPng = await encodeImage(source, 'png')
  const [fromBytes] = await image(inputPng).trim({ right: true, bottom: true }).raw()
  eq([...fromBytes.data], rb, 'byte-input decode then trim')

  // 3. YAML export from the official runtime, with an in-memory renderer.
  let renders = 0
  const renderer = createRenderer({
    render(request) {
      renders++
      if (request.area.width !== WIDTH || request.area.height !== HEIGHT) throw new Error('Wrong render area')
      return { width: WIDTH, height: HEIGHT, data: new Uint8ClampedArray(source.data) }
    },
  })
  const single = await createPipeline(parsePipeline(yaml)).run(psd(), { renderer })
  eq(single.status, 'succeeded', 'YAML run status: ' + JSON.stringify(single.diagnostics))
  eq(single.artifacts.map((a) => a.name), ['title.png'], 'YAML artifact name')
  eq(single.artifacts.map((a) => [a.width, a.height]), [[7, 6]], 'YAML artifact geometry')
  eq([...(await decodeImage(single.artifacts[0].data)).data], rb, 'YAML decoded RGBA')

  const result = await createPipeline(multiYaml).run(psd(), { renderer })
  eq(result.status, 'succeeded', 'variant run status: ' + JSON.stringify(result.diagnostics))
  eq(renders, 2, 'renderer calls')
  eq(
    result.artifacts.map((a) => [a.name, a.width, a.height, a.mediaType]),
    [
      ['rb.png', 7, 6, 'image/png'],
      ['all.png', 5, 5, 'image/png'],
      ['padded.png', 8, 6, 'image/png'],
      ['rb.jpg', 7, 6, 'image/jpeg'],
      ['rb.webp', 7, 6, 'image/webp'],
    ],
    'artifact names, geometry and media types',
  )
  const decoded = []
  for (const artifact of result.artifacts) {
    const r = await decodeImage(artifact.data)
    eq([r.width, r.height], [artifact.width, artifact.height], 'decoded geometry ' + artifact.name)
    decoded.push([...r.data])
  }
  eq(decoded[0], rb, 'rb.png decoded RGBA')
  eq(decoded[1], all, 'all.png decoded RGBA')
  // padded.png = 7x6 trimmed RGBA plus a transparent column on the right.
  const padded = new Uint8ClampedArray(8 * 6 * 4)
  for (let y = 0; y < 6; y++) padded.set(new Uint8ClampedArray(rb.slice(y * 7 * 4, (y + 1) * 7 * 4)), y * 8 * 4)
  eq(decoded[2], [...padded], 'padded.png decoded RGBA')
  // JPEG lays a white matte at encode time, so only geometry/format are asserted.
  eq([...result.artifacts[3].data.subarray(0, 3)], [255, 216, 255], 'JPEG magic')
  eq([...result.artifacts[4].data.subarray(0, 4)], [82, 73, 70, 70], 'WebP magic')

  return {
    raw: [raw.width, raw.height],
    rawPixel: [...raw.data],
    yaml: single.artifacts.map((a) => [a.name, a.width, a.height]),
    geometry: result.artifacts.map((a) => [a.name, a.width, a.height, a.mediaType]),
    rb: rb,
    all: all,
    padded: [...padded],
    renders,
  }
}
