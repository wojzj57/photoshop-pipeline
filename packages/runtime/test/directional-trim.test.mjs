import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPipeline, createRenderer } from '../dist/index.js'
import { decodeImage } from '@photoshop-pipeline/image'
import { parsePipeline } from '@photoshop-pipeline/core'
import { sample, expectRect, compareRaster, WIDTH, HEIGHT, VISIBLE, TRANSPARENT_RGB } from '../../image/test/trim-fixture.mjs'

const frame = { x: 0, y: 0, width: WIDTH, height: HEIGHT }
const psd = () => ({
  width: WIDTH,
  height: HEIGHT,
  children: [{ id: 1, name: 'A', left: 2, top: 2, right: 7, bottom: 6 }],
})
const output = (extra = {}) => ({ id: 'art', name: 'A', with: 'document', file: 'a.png', ...extra })
const source = sample()
const full = () => ({ ...source, data: new Uint8ClampedArray(source.data) })
const rendererFor = (frameFn = full) =>
  createRenderer({
    render(request) {
      assert.deepEqual(request.area, frame)
      assert.equal(request.source, 'layer')
      return frameFn(request)
    },
  })
const run = (definition, frameFn, options) =>
  createPipeline(definition).run(psd(), { renderer: rendererFor(frameFn), ...options })
const geometry = (result) => result.artifacts.map((a) => [a.name, a.width, a.height])
const decoded = async (artifact) => decodeImage(artifact.data)
const alphas = async (artifact) => {
  const { data } = await decoded(artifact)
  return [...data].filter((_, i) => i % 4 === 3)
}

test('explicitly undefined trim edges are rejected before any render', () => {
  const bad = { trim: { right: true, bottom: undefined } }
  const out = (steps) => ({ id: 'art', name: 'A', with: 'document', file: 'a.png', edit: steps })
  assert.throws(() => createPipeline({ id: 'a', outputs: [out([bad])] }), undefined, 'public edit')
  assert.throws(
    () => createPipeline({ id: 'a', presets: { rb: [bad] }, outputs: [{ ...out([]), edit: [{ preset: 'rb' }] }] }),
    undefined,
    'preset',
  )
  assert.throws(
    () => createPipeline({ id: 'a', outputs: [{ ...out([]), file: undefined, variants: [{ file: 'a.png', edit: [bad] }] }] }),
    undefined,
    'variant edit',
  )
})

test('YAML chain, fluent chain and presets produce the same right/bottom artifact', async () => {
  const yaml = [
    'id: artwork',
    'outputs:',
    '  - id: title',
    '    name: 标题',
    '    with: document',
    '    onEmpty: error',
    '    edit:',
    '      - trim: { right: true, bottom: true }',
    '    file: title.png',
  ].join('\n')
  void yaml
  const cases = [
    createPipeline(parsePipeline('id: a\noutputs: [{id: art, name: A, with: document, file: a.png, edit: [{trim: {right: true, bottom: true}}]}]')),
    createPipeline({
      id: 'a',
      presets: { rb: [{ trim: { right: true, bottom: true } }] },
      outputs: [{ ...output(), edit: [{ preset: 'rb' }] }],
    }),
    createPipeline({ id: 'a', outputs: [{ ...output(), edit: [{ trim: true }] }] }),
    createPipeline({ id: 'a', outputs: [{ ...output(), edit: [{ trim: { left: true, top: true, right: true, bottom: true } }] }] }),
    createPipeline({ id: 'a', outputs: [output()] }),
  ]
  const expected = [
    expectRect(source, 0, 0, 7, 6),
    expectRect(source, 0, 0, 7, 6),
    expectRect(source, 2, 1, 7, 6),
    expectRect(source, 2, 1, 7, 6),
    expectRect(source, 0, 0, 10, 8),
  ]
  for (const [i, engine] of cases.entries()) {
    const result = await engine.run(psd(), { renderer: rendererFor() })
    assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
    assert.deepEqual(result.targets[0].area, frame)
    assert.deepEqual(geometry(result), [['a.png', expected[i].width, expected[i].height]])
    compareRaster(assert, await decoded(result.artifacts[0]), expected[i])
  }
})

test('the renderer returns the full frame even for pixels beyond layer bounds', async () => {
  const requests = []
  const renderer = createRenderer({
    render(request) {
      requests.push(request)
      assert.deepEqual(request.area, frame)
      return full()
    },
  })
  const result = await createPipeline({
    id: 'frame',
    outputs: [{ ...output(), edit: [{ trim: { right: true, bottom: true } }] }],
  }).run(psd(), { renderer })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.equal(requests.length, 1)
  assert.deepEqual(result.targets[0].area, frame)
  assert.deepEqual(geometry(result), [['a.png', 7, 6]])
  const png = await decoded(result.artifacts[0])
  assert.deepEqual([...png.data.subarray((1 * 7 + 6) * 4, (1 * 7 + 7) * 4)], VISIBLE[1][2])
  assert.deepEqual([...png.data.subarray(4, 8)], TRANSPARENT_RGB[0][2])
  compareRaster(assert, png, expectRect(source, 0, 0, 7, 6))
  // A too-small frame must be rejected even when a directional trim is declared.
  // The returned 7x6 raster has real content, so this is a dimension check,
  // not the empty-frame policy.
  let wrongCalls = 0
  const wrong = await createPipeline({
    id: 'frame',
    outputs: [{ ...output(), edit: [{ trim: { right: true, bottom: true } }] }],
  }).run(psd(), {
    renderer: createRenderer({
      render() {
        wrongCalls++
        const data = new Uint8ClampedArray(7 * 6 * 4)
        data.set(VISIBLE[0][2], 0)
        return { width: 7, height: 6, data }
      },
    }),
  })
  assert.equal(wrong.status, 'failed')
  assert.equal(wrongCalls, 1)
  assert.equal(wrong.diagnostics[0].code, 'EXPORT_FAILED')
  assert.equal(wrong.diagnostics[0].outputId, 'art')
  assert.equal(wrong.diagnostics[0].layerId, '1')
  assert.match(wrong.diagnostics[0].message, /dimensions do not match/)
  assert.deepEqual(wrong.artifacts, [])
})

test('a nonzero-origin frame uses local coordinates for the same trim', async () => {
  const local = { x: 20, y: 30, width: WIDTH, height: HEIGHT }
  const sourceWithArea = () => full()
  const renderer = createRenderer({
    render(request) {
      assert.deepEqual(request.area, local)
      return sourceWithArea()
    },
  })
  const result = await createPipeline({
    id: 'local',
    outputs: [{ ...output(), with: { x: 20, y: 30, width: 10, height: 8 }, edit: [{ trim: { right: true, bottom: true } }] }],
  }).run(psd(), { renderer })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.deepEqual(result.targets[0].area, local)
  assert.deepEqual(geometry(result), [['a.png', 7, 6]])
  compareRaster(assert, await decoded(result.artifacts[0]), expectRect(source, 0, 0, 7, 6))
})

test('structural and rendered empty frames follow onEmpty with directional trim', async () => {
  const empty = () => ({ width: WIDTH, height: HEIGHT, data: new Uint8ClampedArray(WIDTH * HEIGHT * 4) })
  const structural = {
    ...psd(),
    children: [{ id: 1, name: 'A', left: 2, top: 2, right: 2, bottom: 2 }],
  }
  for (const [onEmpty, status, severity, count] of [
    [undefined, 'succeeded', 'warning', 0],
    ['skip', 'succeeded', 'warning', 0],
    ['error', 'rejected', 'error', 0],
    ['export', 'succeeded', undefined, 1],
  ]) {
    let calls = 0
    const renderer = createRenderer({
      render(request) {
        calls++
        return empty()
      },
    })
    const result = await createPipeline({
      id: 'empty',
      outputs: [{ ...output(), onEmpty, edit: [{ trim: { right: true, bottom: true } }, { padding: { left: 1 } }] }],
    }).run(structural, { renderer })
    assert.equal(result.status, status, JSON.stringify([onEmpty, result.diagnostics]))
    assert.equal(calls, onEmpty === 'export' ? 1 : 0)
    if (severity) assert.equal(result.diagnostics[0].code, 'EMPTY_LAYER'), assert.equal(result.diagnostics[0].severity, severity)
    assert.equal(result.artifacts.length, count)
    if (count) {
      assert.deepEqual(geometry(result), [['a.png', 11, 8]])
      assert.ok((await alphas(result.artifacts[0])).every((x) => x === 0))
    }
  }
  for (const [onEmpty, status, severity, count] of [
    [undefined, 'succeeded', 'warning', 0],
    ['error', 'rejected', 'error', 0],
    ['export', 'succeeded', undefined, 1],
  ]) {
    let renderedCalls = 0
    const rendered = createRenderer({
      render(request) {
        renderedCalls++
        assert.deepEqual(request.area, frame)
        return empty()
      },
    })
    const result = await createPipeline({
      id: 'empty',
      outputs: [{ ...output(), onEmpty, edit: [{ trim: { right: true, bottom: true } }] }],
    }).run(psd(), { renderer: rendered })
    assert.equal(result.status, status, JSON.stringify([onEmpty, result.diagnostics]))
    assert.equal(renderedCalls, 1, 'render happens once before empty-frame policy')
    if (severity) assert.equal(result.diagnostics[0].code, 'EMPTY_LAYER'), assert.equal(result.diagnostics[0].severity, severity)
    assert.equal(result.artifacts.length, count)
    if (count) assert.deepEqual(geometry(result), [['a.png', 10, 8]])
  }
  // The empty-frame policy applies to the rendered frame, not to edits:
  // a nonempty frame made transparent by opacity 0 still exports.
  const faded = await run({
    id: 'faded',
    outputs: [{ ...output(), onEmpty: 'error', edit: [{ opacity: 0 }, { trim: true }] }],
  })
  assert.equal(faded.status, 'succeeded', JSON.stringify(faded.diagnostics))
  assert.deepEqual(geometry(faded), [['a.png', 10, 8]])
  assert.ok((await alphas(faded.artifacts[0])).every((x) => x === 0))
})

test('background order, split order and eight-way split failure are reflected in artifacts', async () => {
  const bg = '#ffffff'
  const scenarios = [
    [[{ background: bg }, { trim: { right: true, bottom: true } }], [[10, 8]]],
    [[{ trim: { right: true, bottom: true } }, { background: bg }], [[7, 6]]],
    [[{ trim: { right: true, bottom: true } }, { split: { columns: 2 } }], [[3, 6], [4, 6]]],
    [[{ split: { columns: 2 } }, { trim: { right: true, bottom: true } }], [[4, 6], [2, 2]]],
  ]
  for (const [edits, sizes] of scenarios) {
    const result = await run({
      id: 'order',
      outputs: [{ ...output(), file: 'p/{part}.png', edit: edits }],
    })
    assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
    assert.deepEqual(result.artifacts.map((a) => [a.width, a.height]), sizes)
    assert.deepEqual(result.artifacts.map((a) => a.name), sizes.map((_, i) => `p/${i + 1}.png`))
  }
  const tooMany = await run({
    id: 'order',
    outputs: [{ ...output(), file: 'p/{part}.png', edit: [{ trim: { right: true, bottom: true } }, { split: { columns: 8 } }] }],
  })
  assert.equal(tooMany.status, 'failed')
  assert.equal(tooMany.diagnostics[0].code, 'EXPORT_FAILED')
  assert.deepEqual(tooMany.artifacts, [])
})

test('continuous splits with per-tile trim keep part numbers and transparent tiles', async () => {
  const result = await run({
    id: 'parts',
    outputs: [
      {
        ...output(),
        file: undefined,
        edit: [{ split: { columns: 2 } }],
        variants: [
          { file: 'p/{part}.png', edit: [{ split: { rows: 2 } }, { trim: { right: true, bottom: true } }] },
          { file: 'plain/{part}.png' },
        ],
      },
    ],
  })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.deepEqual(geometry(result), [
    ['p/1.png', 3, 3],
    ['p/2.png', 4, 2],
    ['p/3.png', 2, 2],
    ['p/4.png', 5, 4],
    ['plain/1.png', 5, 8],
    ['plain/2.png', 5, 8],
  ])
  const tiles = [
    expectRect(source, 0, 0, 5, 4),
    expectRect(source, 0, 4, 5, 8),
    expectRect(source, 5, 0, 10, 4),
    expectRect(source, 5, 4, 10, 8),
  ]
  const want = [expectRect(tiles[0], 0, 0, 3, 3), expectRect(tiles[1], 0, 0, 4, 2), expectRect(tiles[2], 0, 0, 2, 2), tiles[3]]
  for (const [i, artifact] of result.artifacts.slice(0, 4).entries()) {
    compareRaster(assert, await decoded(artifact), want[i])
    if (i === 3) assert.ok((await alphas(artifact)).every((x) => x === 0), 'last tile is transparent')
  }
  // The unedited variant starts from the same two common parent tiles and stays
  // untrimmed, proving branch isolation across multiple parent rasters.
  for (const [i, artifact] of result.artifacts.slice(4).entries())
    compareRaster(assert, await decoded(artifact), expectRect(source, i * 5, 0, (i + 1) * 5, 8))
})

test('variants isolate common edits and a later branch failure clears all artifacts', async () => {
  const result = await run({
    id: 'variants',
    outputs: [
      {
        ...output(),
        file: undefined,
        variants: [
          { file: 'original.png' },
          { file: 'rb.png', edit: [{ trim: { right: true, bottom: true } }] },
          { file: 'all.png', edit: [{ trim: true }] },
        ],
      },
    ],
  })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.deepEqual(geometry(result), [['original.png', 10, 8], ['rb.png', 7, 6], ['all.png', 5, 5]])
  for (const [i, want] of [expectRect(source, 0, 0, 10, 8), expectRect(source, 0, 0, 7, 6), expectRect(source, 2, 1, 7, 6)].entries())
    compareRaster(assert, await decoded(result.artifacts[i]), want)

  const presetResult = await run({
    id: 'preset',
    presets: { rb: [{ trim: { right: true, bottom: true } }] },
    outputs: [
      {
        ...output(),
        edit: [{ preset: 'rb' }],
        file: undefined,
        variants: [
          { file: 'plain.png' },
          { file: 'padded.png', edit: [{ padding: { right: 1 } }] },
        ],
      },
    ],
  })
  assert.equal(presetResult.status, 'succeeded', JSON.stringify(presetResult.diagnostics))
  assert.deepEqual(geometry(presetResult), [['plain.png', 7, 6], ['padded.png', 8, 6]])

  // One target, two variants: the first branch encodes successfully, then the
  // second fails on an oversized split of the trimmed 7x6 raster.
  let renders = 0
  const failingRenderer = createRenderer({
    render(request) {
      renders++
      assert.deepEqual(request.area, frame)
      return full()
    },
  })
  const failing = await createPipeline({
    id: 'failing',
    outputs: [
      {
        ...output(),
        file: undefined,
        variants: [
          { file: 'ok.png', edit: [{ trim: { right: true, bottom: true } }] },
          { file: 'bad/{part}.png', edit: [{ trim: { right: true, bottom: true } }, { split: { columns: 8 } }] },
        ],
      },
    ],
  }).run(psd(), { renderer: failingRenderer })
  assert.equal(failing.status, 'failed')
  assert.equal(failing.diagnostics[0].code, 'EXPORT_FAILED')
  assert.equal(failing.diagnostics[0].outputId, 'art')
  assert.equal(failing.diagnostics[0].layerId, '1')
  assert.match(failing.diagnostics[0].message, /Split exceeds/)
  assert.equal(renders, 1)
  assert.deepEqual(failing.artifacts, [])
})

test('JPEG and WebP share the directional trim geometry', async () => {
  for (const [file, mediaType, magic] of [
    ['a.jpg', 'image/jpeg', [255, 216, 255]],
    ['a.webp', 'image/webp', [82, 73, 70, 70]],
  ]) {
    const result = await run({
      id: 'formats',
      outputs: [{ ...output(), file, edit: [{ trim: { right: true, bottom: true } }] }],
    })
    assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
    assert.deepEqual(geometry(result), [[file, 7, 6]])
    assert.equal(result.artifacts[0].mediaType, mediaType)
    assert.deepEqual([...result.artifacts[0].data.subarray(0, magic.length)], magic)
    const raster = await decoded(result.artifacts[0])
    assert.deepEqual([raster.width, raster.height], [7, 6])
  }
})
