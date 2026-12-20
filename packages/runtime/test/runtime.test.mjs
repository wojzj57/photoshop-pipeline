import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parsePipeline } from '@photoshop-pipeline/core'
import { decodeImage } from '@photoshop-pipeline/image'
import {
  createPipeline,
  createRenderer,
  placeRaster,
  planFiles,
  UnsupportedRenderError,
} from '../dist/index.js'
import { loadTrustedPipeline } from '../dist/node.js'
import { createDocument } from '../../../examples/ui/document.mjs'

const bounds = { x: 1, y: 2, width: 4, height: 2 }
const layer = { id: 1, name: 'A', left: 1, top: 2, right: 5, bottom: 4 }
const psd = () => ({ width: 16, height: 16, children: [layer] })
const output = { id: 'btn', name: 'A', file: '{name}.png' }
const simple = (extra = {}) => ({ id: 'simple', outputs: [{ ...output, ...extra }] })
const raster = ({ width, height }, byte = 255) => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * 4).fill(byte),
})
const pixels = (img) => Array.from(img.data.filter((_, i) => i % 4 === 3))
const renderFrame = (byte = 255) => createRenderer({ render: ({ area }) => raster(area, byte) })

test('demo YAML runs on a public Psd, resolves markers and visits an embedded document', async () => {
  const url = new URL('../../../examples/ui/pipeline.yaml', import.meta.url)
  const { pipeline, scripts } = await loadTrustedPipeline(fileURLToPath(url))
  const seen = []
  const frames = new Map([
    [11, { x: 110, y: 210, width: 80, height: 40 }],
    [21, { x: 80, y: 80, width: 40, height: 40 }],
    [22, { x: 180, y: 80, width: 30, height: 40 }],
    [61, { x: 10, y: 20, width: 40, height: 40 }],
  ])
  const renderer = createRenderer({
    render(request) {
      seen.push([request.inside.map((r) => r.id), request.layer.id, request.area])
      const source = frames.get(request.layer.id)
      assert.ok(source)
      return placeRaster(raster(source), source, request.area)
    },
  })
  const engine = createPipeline(pipeline, { scripts })
  const result = await engine.run(createDocument(), { renderer, documentName: '活动_春日.psd' })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.deepEqual(
    seen.map(([, id]) => id),
    [11, 21, 22, 61],
  )
  assert.deepEqual(seen[3][0], [30])
  assert.deepEqual(
    result.artifacts.map((a) => [a.name, a.width, a.height]),
    [
      ['春日/Btn_R.png', 120, 60],
      ['春日/Btn_R_large.webp', 1024, 1024],
      ['icons/Icon_Sun.png', 64, 64],
      ['icons/Icon_Moon.png', 64, 64],
      ['title/标题Icon.png', 160, 80],
    ],
  )
  const alpha = pixels(await decodeImage(result.artifacts[0].data))
  assert.equal(alpha[10 * 120 + 9], 0)
  assert.equal(alpha[10 * 120 + 10], 255)
  assert.equal(alpha.filter(Boolean).length, 80 * 40)
  const rejected = await engine.run(createDocument(), { renderer, documentName: 'wrong.psd' })
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.diagnostics[0].code, 'DOCUMENT_NAME')
  assert.equal(seen.length, 4)
})

test('validation needs no renderer or output variables', async () => {
  const source = simple({ file: '{theme}/{name}.png' })
  const engine = createPipeline(source)
  const qc = await engine.validate(psd())
  assert.equal(qc.status, 'succeeded')
  assert.equal(qc.targets.length, 1)
  assert.throws(
    () =>
      planFiles(
        parsePipeline('id: x\noutputs: [{id: btn, name: A, file: "{theme}/{name}.png"}]'),
        qc.targets,
      ),
    /Missing variable/,
  )
  const missing = await engine.run(psd())
  assert.equal(missing.status, 'rejected')
  assert.equal(missing.diagnostics[0].code, 'OUTPUT_NAME')
  assert.equal((await engine.run(psd(), { variables: { theme: 'summer' } })).status, 'unsupported')
  assert.equal(
    (await createPipeline('id: qc\nrules: {layers: [{name: A, type: image}]}').run(psd())).status,
    'succeeded',
  )
  assert.equal(
    (await createPipeline(simple({ name: 'missing', required: false })).run(psd())).status,
    'succeeded',
  )
})

test('preflights output paths and frames before requesting pixels', async () => {
  let calls = 0
  const renderer = createRenderer({
    render({ area }) {
      calls++
      return raster(area)
    },
  })
  for (const files of [
    ['../a.png'],
    ['x//a.png'],
    ['CON.jpeg'],
    ['{theme}.jpg'],
    ['a:bad.png'],
    ['/a.png'],
    ['a\\b.webp'],
    ['ICON.png', 'icon.PNG'],
    ['x.png', 'x.png/a.png'],
    ['X.png/a.png', 'x.png'],
    ['e\u0301.png', 'é.png'],
  ]) {
    const source = simple({ file: undefined, variants: files.map((file) => ({ file })) })
    const result = await createPipeline(source).run(psd(), { renderer, variables: { theme: 'a/b' } })
    assert.equal(result.status, 'rejected', JSON.stringify(files))
    assert.equal(result.diagnostics[0].code, 'OUTPUT_NAME')
    assert.deepEqual(result.artifacts, [])
  }
  for (const frame of [
    { x: 0, y: 0, width: 10001, height: 10000 },
    { x: Number.MAX_SAFE_INTEGER, y: 0, width: 1, height: 1 },
  ]) {
    const source = {
      id: 'limits',
      outputs: [output, { id: 'second', name: 'A', with: frame, file: 'second.png' }],
    }
    const engine = createPipeline(source)
    for (const result of [await engine.validate(psd()), await engine.run(psd(), { renderer })]) {
      assert.equal(result.status, 'unsupported')
      assert.deepEqual(result.artifacts, [])
    }
  }
  assert.equal(calls, 0)
})

test('one render serves all variants and split edits', async () => {
  let calls = 0
  const source = parsePipeline(
    [
      'id: tiles',
      'presets: {tiles: [{split: {columns: 2}}]}',
      'outputs:',
      '  - id: slice',
      '    name: A',
      '    edit: [{preset: tiles}]',
      '    variants:',
      '      - file: "{id}/{index}_{part}.png"',
      '        edit: [{opacity: 0.5}, {split: {rows: 2}}]',
      '      - file: "original/{part}.png"',
    ].join('\n'),
  )
  const result = await createPipeline(source).run(psd(), {
    renderer: createRenderer({
      render() {
        calls++
        return raster(bounds)
      },
    }),
  })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.equal(calls, 1)
  assert.deepEqual(
    result.artifacts.map((a) => a.name),
    ['slice/1_1.png', 'slice/1_2.png', 'slice/1_3.png', 'slice/1_4.png', 'original/1.png', 'original/2.png'],
  )
  assert.deepEqual(pixels(await decodeImage(result.artifacts[0].data)), [128, 128])
  assert.deepEqual(pixels(await decodeImage(result.artifacts[4].data)), [255, 255, 255, 255])
})

test('empty pixels follow onEmpty and unsupported errors preserve atomic output', async () => {
  const blank = renderFrame(0)
  const skip = await createPipeline(simple()).run(psd(), { renderer: blank })
  assert.equal(skip.status, 'succeeded')
  assert.deepEqual(skip.artifacts, [])
  assert.equal(skip.diagnostics[0].severity, 'warning')
  assert.equal(
    (await createPipeline(simple({ onEmpty: 'error' })).run(psd(), { renderer: blank })).status,
    'rejected',
  )
  const exported = await createPipeline(simple({ onEmpty: 'export', with: 'document' })).run(psd(), {
    renderer: blank,
  })
  assert.equal(exported.status, 'succeeded')
  assert.ok((await decodeImage(exported.artifacts[0].data)).data.every((x) => x === 0))
  const source = { id: 'two', outputs: [output, { ...output, id: 'second', file: 'second.png' }] }
  let calls = 0
  const failure = await createPipeline(source).run(psd(), {
    renderer: createRenderer({
      render() {
        if (++calls === 2) throw new UnsupportedRenderError('missing feature')
        return raster(bounds)
      },
    }),
  })
  assert.equal(failure.status, 'unsupported')
  assert.deepEqual(failure.artifacts, [])
  assert.equal(failure.diagnostics[0].outputId, 'second')
})

test('two host implementations receive the same request without host details', async () => {
  const source = simple({
    prepare: [{ show: { name: 'A' } }, { merge: true }, { convertToSmartObject: true }],
  })
  const seen = []
  for (const host of ['PhotoCraft', 'Photoshop']) {
    const renderer = createRenderer({
      render(request) {
        seen.push([host, request])
        return raster(request.area)
      },
    })
    const result = await createPipeline(source).run(psd(), { renderer })
    assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  }
  assert.deepEqual(seen[0][1], seen[1][1])
  assert.deepEqual(seen[0][1].prepare, [
    { show: seen[0][1].layer },
    { merge: true },
    { convertToSmartObject: true },
  ])
  assert.ok(!('output' in seen[0][1] || 'document' in seen[0][1] || 'host' in seen[0][1]))
})

test('renderer is required to implement render and invalid pixels fail the whole run', async () => {
  assert.throws(() => createRenderer({}), /render method/)
  const engine = createPipeline(simple())
  const missing = await engine.run(psd(), { renderer: {} })
  assert.equal(missing.status, 'unsupported')
  assert.equal(missing.diagnostics[0].code, 'UNSUPPORTED')

  for (const image of [
    { width: 3, height: 2, data: new Uint8ClampedArray(3 * 2 * 4) },
    { width: 4, height: 2, data: new Uint8Array(4 * 2 * 4) },
    { width: 4, height: 2, data: new Uint8ClampedArray(3) },
    { width: 50000, height: 2, data: new Uint8ClampedArray(1) },
  ]) {
    const renderer = createRenderer({ render: () => image })
    const result = await engine.run(psd(), { renderer })
    assert.equal(result.status, 'failed')
    assert.equal(result.diagnostics[0].code, 'EXPORT_FAILED')
    assert.deepEqual(result.artifacts, [])
  }
})

test('mutating a render request cannot alter the plan or later requests', async () => {
  const source = {
    id: 'repeated',
    outputs: [output, { ...output, id: 'second', file: 'second.png' }],
  }
  const seen = []
  const renderer = createRenderer({
    render(request) {
      seen.push(structuredClone(request))
      request.area.x = 999
      request.layer.indices[0] = 999
      request.prepare.push({ merge: true })
      return raster(bounds)
    },
  })
  const result = await createPipeline(source).run(psd(), { renderer })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[0], seen[1])
  assert.equal(result.targets[0].area.x, bounds.x)
  assert.equal(result.targets[0].layer.indices[0], 0)
  assert.deepEqual(result.targets[0].prepare, [])
})

test('script receives isolated document metadata and variables run only for export', async () => {
  const source = { ...simple({ file: '{theme}/{name}.png' }), script: './rules.mjs' }
  assert.equal((await createPipeline(source).validate(psd())).status, 'unsupported')
  let derived = 0
  const scripts = {
    './rules.mjs': {
      validate({ psd: view }) {
        try {
          view.children[0].name = 'Changed'
        } catch (error) {
          assert.ok(error instanceof TypeError)
        }
        return []
      },
      variables({ psd: view }) {
        derived++
        return { theme: view.children[0].name }
      },
    },
  }
  const doc = psd()
  const engine = createPipeline(source, { scripts })
  assert.equal((await engine.validate(doc)).status, 'succeeded')
  assert.equal(derived, 0)
  const result = await engine.run(doc, { renderer: renderFrame() })
  assert.equal(derived, 1)
  assert.equal(result.artifacts[0].name, 'A/A.png')
  assert.equal(doc.children[0].name, 'A')
  for (const invalid of [
    { validate: () => [{}] },
    { variables: () => null },
    {
      validate: () => {
        throw Error('bad')
      },
    },
  ]) {
    const bad = await createPipeline(source, { scripts: { './rules.mjs': invalid } }).run(psd(), {
      renderer: renderFrame(),
    })
    assert.equal(bad.status, 'failed')
    assert.equal(bad.diagnostics[0].code, 'SCRIPT_ERROR')
  }
})

test('stale asynchronous plans fail before rendering or publishing artifacts', async () => {
  for (const phase of ['validate', 'variables', 'render']) {
    const document = { ...psd(), children: [{ ...layer }] }
    const change = async (when) => {
      await Promise.resolve()
      if (when === phase) document.children[0].name = 'B'
    }
    const scripts = {
      './rules.mjs': {
        async validate() {
          await change('validate')
          return []
        },
        async variables() {
          await change('variables')
          return {}
        },
      },
    }
    const pipeline = createPipeline({ ...simple(), script: './rules.mjs' }, { scripts })
    let calls = 0
    const renderer = createRenderer({
      async render({ area }) {
        calls++
        await change('render')
        return raster(area)
      },
    })
    const result = await pipeline.run(document, { renderer })
    assert.equal(calls, phase === 'render' ? 1 : 0)
    assert.equal(result.status, 'failed')
    assert.equal(result.diagnostics.at(-1).code, 'DOCUMENT_CHANGED')
    assert.deepEqual(result.artifacts, [])
  }
})

test('business hooks can inspect metadata without cloning raw channels or Canvas objects', async () => {
  const document = {
    ...psd(),
    children: [{ ...layer, rawData: { channels: [] }, canvas: { getContext() {} } }],
    linkedFiles: [{ id: 'file', name: 'example', data: new Uint8Array([1, 2]) }],
  }
  const pipeline = createPipeline('id: check\nscript: ./rules.mjs', {
    scripts: {
      './rules.mjs': {
        validate({ psd }) {
          assert.ok(Object.isFrozen(psd.children[0]))
          assert.equal(psd.children[0].name, 'A')
          assert.equal(psd.children[0].canvas, undefined)
          assert.equal(psd.children[0].rawData, undefined)
          assert.equal(psd.linkedFiles[0].data, undefined)
          return []
        },
      },
    },
  })
  const report = await pipeline.validate(document)
  assert.equal(report.status, 'succeeded', JSON.stringify(report.diagnostics))
})
