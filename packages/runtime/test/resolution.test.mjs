import test from 'node:test'
import assert from 'node:assert/strict'
import { readPsd } from 'ag-psd'
import { createPipeline, createRenderer } from '../dist/index.js'
import { decodeImage, encodeImage } from '@photoshop-pipeline/image'
import { psdWithResolution, acceptanceFrame, readPhys, ACCEPTANCE_YAML } from '../../core/test/helpers/resolution.mjs'
import { buildCountedSdk, snapshot, delta } from '../../image/test/codec-counts.mjs'
import {
  LATE_FAILURE_YAML, lateFailureDocument, lateFailureRenderer, withoutPngWasm, countEncodes,
} from '../../image/test/late-encoder-failure.mjs'

const info = (x, y) => ({ horizontalResolution: x, verticalResolution: y })
const psd = (x = 72, y = 144, extra = {}) => ({
  width: 16,
  height: 16,
  imageResources: { resolutionInfo: info(x, y) },
  children: [{ id: 1, name: 'A', left: 1, top: 2, right: 9, bottom: 10 }],
  ...extra,
})
const renderer = () => createRenderer({ render: ({ area }) => acceptanceFrame(area) })
const physOf = (result, name) => readPhys(result.artifacts.find((a) => a.name === name).data)
const codes = (result) => result.diagnostics.map((d) => [d.code, d.severity])

test('the acceptance YAML writes density only to PNG outputs of the enabled target', async () => {
  const engine = createPipeline(ACCEPTANCE_YAML)
  const result = await engine.run(psd(), { renderer: renderer() })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.deepEqual(result.artifacts.map((a) => a.name), ['cover.png', 'preview.png', 'preview.webp', 'plain.png'])
  assert.deepEqual(physOf(result, 'cover.png'), { x: 2835, y: 5669, unit: 1, bytes: physOf(result, 'cover.png').bytes })
  assert.deepEqual([physOf(result, 'cover.png').x, physOf(result, 'cover.png').y], [2835, 5669])
  assert.deepEqual([physOf(result, 'preview.png').x, physOf(result, 'preview.png').y], [2835, 5669])
  assert.equal(readPhys(result.artifacts.find((a) => a.name === 'plain.png').data), null)
  assert.equal(result.artifacts.find((a) => a.name === 'preview.webp').mediaType, 'image/webp')
  assert.deepEqual([result.artifacts[0].width, result.artifacts[0].height], [8, 8])
  assert.deepEqual([result.artifacts[1].width, result.artifacts[1].height], [4, 4])
})

test('preflight errors stop all rendering and unsupported keeps priority', async () => {
  let calls = 0
  const counting = createRenderer({
    render({ area }) {
      calls++
      return acceptanceFrame(area)
    },
  })
  for (const [doc, expected] of [
    [psd(0, 144), 'rejected'],
    [psd(72, NaN), 'rejected'],
    [{ width: 16, height: 16, children: [{ id: 1, name: 'A', left: 1, top: 2, right: 9, bottom: 10 }] }, 'succeeded'],
  ]) {
    const result = await createPipeline(ACCEPTANCE_YAML).run(doc, { renderer: counting })
    assert.equal(result.status, expected, JSON.stringify(result.diagnostics))
    if (expected === 'rejected') {
      assert.deepEqual(codes(result), [['PNG_RESOLUTION_INVALID', 'error']])
      assert.deepEqual(result.targets[0].sourceResolution, undefined)
    } else {
      assert.deepEqual(codes(result), [['PNG_RESOLUTION_MISSING', 'warning']])
    }
  }
  assert.equal(calls, 2, 'two targets of the successful case each render once')
  // A missing resource warns once per target but continues exporting without density.
  const warned = await createPipeline(ACCEPTANCE_YAML).run(psd(72, 144, { imageResources: {} }), { renderer: counting })
  assert.equal(warned.status, 'succeeded')
  assert.deepEqual(codes(warned), [['PNG_RESOLUTION_MISSING', 'warning']])
  assert.equal(readPhys(warned.artifacts[0].data), null)
  assert.equal(calls, 4, 'two more renders for the warned case')

  const oversized = {
    ...psd(0, 144),
    children: [{ id: 1, name: 'A', left: 0, top: 0, right: 32769, bottom: 1 }],
  }
  for (const [method, status] of [['validate', 'unsupported'], ['run', 'unsupported']]) {
    const result = await createPipeline('id: x\noutputs: [{id: a, name: A, preservePngResolution: true, file: a.png}]')[method](oversized, { renderer: counting })
    assert.equal(result.status, status)
    assert.deepEqual(new Set(result.diagnostics.map((d) => d.code)), new Set(['UNSUPPORTED', 'PNG_RESOLUTION_INVALID']))
    assert.deepEqual(result.artifacts, [])
  }
  assert.equal(calls, 4, 'no render for the unsupported preflight')
})

test('a later specification failure clears the whole batch of artifacts', async () => {
  const source = `id: later-failure
outputs:
  - id: first
    name: A
    preservePngResolution: true
    file: first.png
  - id: second
    name: A
    file: second.png
    edit: [{ crop: { x: 999, y: 0, width: 1, height: 1 } }]
`
  const result = await createPipeline(source).run(psd(), { renderer: renderer() })
  assert.equal(result.status, 'failed')
  assert.equal(result.diagnostics.at(-1).code, 'EXPORT_FAILED')
  assert.deepEqual(result.artifacts, [])
  assert.equal(result.diagnostics.find((d) => d.code === 'EXPORT_FAILED').outputId, 'second')
})

test('common and branch rotations exchange density axes independently per branch', async () => {
  const source = `id: rotations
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
      - file: "c/{part}.webp"
      - file: "d/{part}.png"
        edit: [{ rotate: 180 }]
`
  let calls = 0
  const result = await createPipeline(source).run(psd(), {
    renderer: createRenderer({
      render({ area }) {
        calls++
        return acceptanceFrame(area)
      },
    }),
  })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.equal(calls, 1)
  assert.equal(result.artifacts.length, 8)
  const pairs = (prefix) =>
    result.artifacts.filter((a) => a.name.startsWith(prefix)).map((a) => [readPhys(a.data).x, readPhys(a.data).y])
  assert.deepEqual(pairs('a/'), [[5669, 2835], [5669, 2835]])
  assert.deepEqual(pairs('b/'), [[2835, 5669], [2835, 5669]])
  assert.deepEqual(pairs('d/'), [[5669, 2835], [5669, 2835]])
  for (const artifact of result.artifacts.filter((a) => a.name.endsWith('.webp')))
    assert.equal(artifact.mediaType, 'image/webp')
})

test('RGBA and colour chunks are preserved when resolution is enabled', async () => {
  const baseline = await createPipeline('id: plain\noutputs: [{id: a, name: A, file: a.png}]').run(psd(), {
    renderer: renderer(),
  })
  const enabled = await createPipeline('id: on\noutputs: [{id: a, name: A, preservePngResolution: true, file: a.png}]').run(psd(), {
    renderer: renderer(),
  })
  assert.equal(baseline.status, 'succeeded')
  assert.equal(enabled.status, 'succeeded')
  const plain = baseline.artifacts[0].data
  const withPhys = enabled.artifacts[0].data
  // Removing pHYs leaves every other byte (including IDAT) unchanged.
  const strip = (bytes) => {
    const at = 8
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let p = at
    while (p < bytes.length) {
      const length = view.getUint32(p)
      const end = p + 12 + length
      const type = String.fromCharCode(...bytes.subarray(p + 4, p + 8))
      if (type === 'pHYs') return Uint8Array.from([...bytes.subarray(0, p), ...bytes.subarray(end)])
      p = end
    }
    throw new Error('no pHYs')
  }
  assert.deepEqual([...strip(withPhys)], [...plain])
  assert.equal(withPhys.length - plain.length, 21)
  assert.deepEqual([...(await decodeImage(withPhys)).data], [...(await decodeImage(plain)).data])
  assert.equal(readPhys(plain), null)
  // No colour declaration is inferred from the absence of ICC.
  for (const bytes of [plain, withPhys]) {
    const names = []
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let p = 8
    while (p < bytes.length) {
      names.push(String.fromCharCode(...bytes.subarray(p + 4, p + 8)))
      p += 12 + view.getUint32(p)
    }
    assert.equal(names.includes('sRGB'), false)
    assert.equal(names.filter((n) => n === 'pHYs').length, bytes === withPhys ? 1 : 0)
  }
})

test('the fixed PSD sample enters the runtime through the locked reader', async () => {
  const fixed = readPsd(psdWithResolution(300, 300, { xUnit: 1, yUnit: 2 }), {
    useRawData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  })
  const document = { ...fixed, children: [{ name: 'A', left: 0, top: 0, right: 1, bottom: 1 }] }
  const result = await createPipeline('id: fixed\noutputs: [{id: a, name: A, preservePngResolution: true, file: a.png}]').run(
    { ...document, children: [{ name: 'A', left: 0, top: 0, right: 2, bottom: 2 }] },
    { renderer: createRenderer({ render: ({ area }) => {
      const frame = acceptanceFrame(area)
      frame.data.fill(255, 3, 4)
      return frame
    } }) },
  )
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.deepEqual(readPhys(result.artifacts[0].data), {
    x: 11811,
    y: 11811,
    unit: 1,
    bytes: readPhys(result.artifacts[0].data).bytes,
  })
})

test('an edit failure reports EXPORT_FAILED with output and layer location', async () => {
  const source = `id: edit-failure
outputs:
  - id: first
    name: A
    preservePngResolution: true
    file: first.png
  - id: second
    name: A
    file: second.png
    edit: [{ crop: { x: 999, y: 0, width: 1, height: 1 } }]
`
  const result = await createPipeline(source).run(psd(), { renderer: renderer() })
  assert.equal(result.status, 'failed')
  const failure = result.diagnostics.find((d) => d.code === 'EXPORT_FAILED')
  assert.equal(failure.outputId, 'second')
  assert.equal(failure.layerId, '1')
  assert.deepEqual(result.artifacts, [])
  // Direct encoding with an invalid resolution rejects before publishing bytes.
  await assert.rejects(
    encodeImage({ width: 1, height: 1, data: new Uint8ClampedArray([1, 2, 3, 255]) }, 'png', undefined, {
      resolution: { x: { value: 0, unit: 'PPI' }, y: { value: 72, unit: 'PPI' } },
    }),
    RangeError,
  )
})

test('a real PNG encoder failure reaches the encoder, reports location and clears the batch', async () => {
  // A child process configures a missing WASM directory before the first codec
  // call, so encodePng initialization itself fails (not an edit or a chunk check).
  const program = `
    import { configureImageCodecs } from '@photoshop-pipeline/image'
    import { createPipeline, createRenderer } from '@photoshop-pipeline/runtime'
    configureImageCodecs({ wasmBaseUrl: 'file:///D:/photoshop-pipeline-missing-png-wasm/' })
    const document = {
      width: 16, height: 16,
      imageResources: { resolutionInfo: { horizontalResolution: 72, verticalResolution: 144 } },
      children: [{ id: 1, name: 'A', left: 1, top: 2, right: 9, bottom: 10 }],
    }
    let renders = 0
    const renderer = createRenderer({ render: ({ area }) => {
      renders++
      return { width: area.width, height: area.height, data: new Uint8ClampedArray(area.width * area.height * 4).fill(200) }
    } })
    const yaml = \`id: real-encoder-failure
outputs:
  - id: first
    name: A
    preservePngResolution: true
    file: first.png
  - id: second
    name: A
    preservePngResolution: true
    file: second.png
\`
    const result = await createPipeline(yaml).run(document, { renderer })
    console.log(JSON.stringify({
      status: result.status,
      failure: result.diagnostics.filter((d) => d.code === 'EXPORT_FAILED').map((d) => [d.code, d.outputId, d.layerId, d.message]),
      artifacts: result.artifacts.length,
      renders,
      phys: result.targets.map((t) => t.sourceResolution?.x.value),
    }))
  `
  const { spawnSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  const report = JSON.parse(child.stdout.trim())
  assert.equal(report.status, 'failed')
  assert.equal(report.failure.length, 1)
  assert.equal(report.failure[0][0], 'EXPORT_FAILED')
  assert.equal(report.failure[0][1], 'first')
  assert.equal(report.failure[0][2], '1')
  assert.match(report.failure[0][3], /squoosh_png_bg\.wasm/, 'the PNG encoder initialization is the failing step')
  assert.equal(report.artifacts, 0, 'a failed batch publishes nothing')
  assert.equal(report.renders, 1, 'the first target rendered before encoding failed')
  assert.deepEqual(report.phys, [72, 72], 'both targets still carry their planned density')
})

test('a later PNG encoder failure discards the earlier successful specification artifact', async () => {
  const build = await buildCountedSdk()
  try {
    const { pathToFileURL, fileURLToPath } = await import('node:url')
    const api = await import(pathToFileURL(build.outfile).href)
    const wasmDir = fileURLToPath(new URL('../../image/dist/wasm/', import.meta.url))
    const cleanup = await withoutPngWasm(wasmDir, (url) => api.configureImageCodecs({ wasmBaseUrl: url }))
    try {
      const { result, calls } = await countEncodes(snapshot, delta, async () => ({
        result: await api.createPipeline(LATE_FAILURE_YAML).run(lateFailureDocument(), {
          renderer: lateFailureRenderer(api),
        }),
      }))
      const failure = result.diagnostics.filter((d) => d.code === 'EXPORT_FAILED')
      assert.equal(result.status, 'failed')
      assert.equal(failure.length, 1)
      assert.equal(failure[0].outputId, 'second', 'the later PNG specification failed')
      assert.equal(failure[0].layerId, '1')
      assert.match(failure[0].message, /squoosh_png_bg\.wasm/, 'failure came from the PNG encoder')
      // The first batch item's JPEG really completed encoding in the same call
      // chain: the counted wrapper records each completed codec call in order.
      assert.equal(calls.jpegEncode, 1, 'the first JPEG specification completed one encode')
      assert.deepEqual(calls.encoded, ['jpeg'], 'no PNG encode completed before the failure')
      assert.deepEqual(calls.inputs, [[8, 8]], 'the encoded JPEG used the requested 8x8 area')
      assert.equal(calls.encode, 0, 'the failing PNG encoder never encoded')
      assert.equal(calls.decode, 0, 'no decode in the batch')
      assert.equal(result.artifacts.length, 0, 'a failed batch publishes nothing')
    } finally {
      await cleanup()
    }
  } finally {
    await build.cleanup()
  }
})
