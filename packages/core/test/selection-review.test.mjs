import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePipeline, pipelineSchema, planPipeline } from '../dist/index.js'
import { createPipeline, createRenderer } from '../../runtime/dist/index.js'
import { createLayerSelectionFixture } from './fixture.mjs'
import { createNameCollisionFixture, createTwoStepFixture } from './shared-inside-fixture.mjs'

const codes = (plan) => plan.diagnostics.map((d) => d.code)
const candidateTotal = (plan) =>
  plan.diagnostics.reduce((n, d) => n + (d.selection?.candidates.length ?? 0), 0)

/** #1: 800 effective children and 800 same-name boundary groups. */
function largeBatchFixture() {
  const count = 800
  return {
    width: count,
    height: 1,
    children: [
      {
        name: 'Icons',
        children: Array.from({ length: count }, (_, i) => ({
          name: 'Icon_' + i,
          left: i,
          top: 0,
          right: i + 1,
          bottom: 1,
        })),
      },
      ...Array.from({ length: count }, () => ({
        name: 'Markers',
        children: [{ name: 'Mark', left: 0, top: 0, right: 1, bottom: 1 }],
      })),
    ],
  }
}

test('P1: a public marker boundary failure reports once, not per batch item', async () => {
  const psd = largeBatchFixture()
  const source = {
    id: 'q',
    outputs: [
      {
        id: 'icons',
        name: 'Icons',
        each: {},
        with: { name: '{name}', within: { name: 'Markers' } },
        file: '{index}.png',
        onEmpty: 'export',
      },
      { id: 'independent', name: 'Icon_0', with: 'bounds', file: 'alone.png', onEmpty: 'export' },
    ],
  }
  const plan = planPipeline(pipelineSchema.parse(source), psd)
  assert.deepEqual(codes(plan), ['AMBIGUOUS_LAYER'])
  assert.equal(plan.diagnostics[0].selection.at, 'outputs[0].with.within')
  assert.equal(plan.diagnostics[0].selection.candidates.length, 800)
  assert.equal(candidateTotal(plan), 800)
  assert.equal(plan.targets.length, 1)
  assert.equal(plan.targets[0].output.id, 'independent')
  const expected = planPipeline(pipelineSchema.parse(source), psd)
  let calls = 0
  const renderer = createRenderer({
    render(request) {
      calls++
      return { width: request.area.width, height: request.area.height, data: new Uint8ClampedArray(request.area.width * request.area.height * 4).fill(255) }
    },
  })
  const engine = createPipeline(source)
  for (const [label, result] of [
    ['validate', await engine.validate(psd)],
    ['run', await engine.run(psd, { renderer })],
  ]) {
    assert.equal(result.status, 'rejected', label)
    assert.deepEqual(result.diagnostics, expected.diagnostics, label)
    assert.deepEqual(result.targets, expected.targets, label)
    assert.deepEqual(result.artifacts, [], label)
  }
  assert.equal(calls, 0)
})

test('P1: a successful fixed-ref boundary resolves once and keeps all batch items', () => {
  const psd = {
    width: 4,
    height: 1,
    children: [
      { name: 'Icons', children: [
        { name: 'A', left: 0, top: 0, right: 1, bottom: 1 },
        { name: 'B', left: 0, top: 0, right: 1, bottom: 1 },
      ] },
      { name: 'Markers', children: [{ name: 'M', left: 1, top: 0, right: 2, bottom: 1 }] },
      { name: 'Markers', children: [{ name: 'M', left: 1, top: 0, right: 2, bottom: 1 }] },
    ],
  }
  const plan = planPipeline(
    parsePipeline(`id: q
outputs:
  - id: icons
    name: Icons
    each: {}
    with: { name: M, within: { name: Markers, ref: { indices: [1] } } }
    file: "{index}.png"
    onEmpty: export
`),
    psd,
  )
  assert.deepEqual(plan.diagnostics, [])
  assert.equal(plan.targets.length, 2)
  assert.deepEqual(plan.targets.map((t) => t.index), [1, 2])
  assert.deepEqual(plan.targets.map((t) => t.marker), [{ indices: [1, 0] }, { indices: [1, 0] }])
  assert.deepEqual(plan.targets.map((t) => t.area), [
    { x: 1, y: 0, width: 1, height: 1 },
    { x: 1, y: 0, width: 1, height: 1 },
  ])
})

test('P2: SDK LayerRef objects and literal locator refs both parse and plan', () => {
  const psd = createLayerSelectionFixture()
  const candidateRef = { indices: [0, 0] } // SDK candidate.ref of the 版面/辅助 group
  const within = { name: '辅助', ref: candidateRef }
  const exclude = [{ path: '存档/辅助', ref: { indices: [1, 0] } }]
  const source = {
    id: 'typed',
    outputs: [
      {
        id: 'icons',
        name: '图标',
        within,
        excludeSubtrees: exclude,
        file: 'icon.png',
        unique: false,
      },
    ],
  }
  const parsed = pipelineSchema.parse(source)
  assert.equal(parsed.outputs[0].within.ref.indices.join(), '0,0')
  assert.equal(parsed.outputs[0].excludeSubtrees[0].ref.indices.join(), '1,0')
  const plan = planPipeline(parsed, psd)
  assert.deepEqual(plan.diagnostics, [])
  assert.equal(plan.targets.length, 1)
  // Strict runtime validation survives the readonly public ref type.
  for (const ref of [
    { indices: [] },
    { indices: [-1] },
    { indices: [0.5] },
    { indices: [0], id: -1 },
    { indices: [0], id: 1.5 },
  ]) {
    assert.throws(() => pipelineSchema.parse({
      id: 'bad',
      outputs: [{ id: 'a', name: 'X', within: { name: 'G', ref }, file: 'a.png' }],
    }))
  }
})

test('P3: a shared invalid marker keeps each target identity in top-level diagnostics', async () => {
  const psd = {
    width: 4,
    height: 2,
    children: [
      { id: 7, name: 'Art', left: 0, top: 0, right: 1, bottom: 1 },
      { id: 8, name: 'Other', left: 1, top: 0, right: 2, bottom: 1 },
      { id: 9, name: 'Marker', children: [] },
    ],
  }
  const source = `id: q
outputs:
  - { id: a, name: Art, with: Marker, file: a.png }
  - { id: b, name: Other, with: Marker, file: b.png }
`
  const plan = planPipeline(parsePipeline(source), psd)
  assert.deepEqual(codes(plan), ['UNSUPPORTED', 'UNSUPPORTED'])
  assert.deepEqual(plan.diagnostics.map((d) => d.layerId), ['7', '8'])
  assert.deepEqual(plan.diagnostics.map((d) => d.path), ['Marker', 'Marker'])
  assert.deepEqual(plan.diagnostics.map((d) => d.selection.at), ['outputs[0].with', 'outputs[1].with'])
  assert.deepEqual(
    plan.diagnostics.map((d) => d.selection.candidates),
    [
      [{ path: ['Marker'], ref: { indices: [0], id: 9 } }],
      [{ path: ['Marker'], ref: { indices: [0], id: 9 } }],
    ],
  )
  assert.deepEqual(plan.targets, [])
  let calls = 0
  const renderer = createRenderer({
    render(request) {
      calls++
      return { width: request.area.width, height: request.area.height, data: new Uint8ClampedArray(4) }
    },
  })
  const engine = createPipeline(source)
  for (const [label, result] of [
    ['validate', await engine.validate(psd)],
    ['run', await engine.run(psd, { renderer })],
  ]) {
    assert.equal(result.status, 'unsupported', label)
    assert.deepEqual(result.artifacts, [], label)
    assert.deepEqual(result.targets, [], label)
    assert.deepEqual(result.diagnostics.map((d) => d.layerId), ['7', '8'], label)
  }
  assert.equal(calls, 0)
})

test('P7: literal slashes stay unescaped in legacy path fields but escaped in messages', () => {
  const psd = {
    width: 4,
    height: 2,
    children: [
      { id: 1, name: 'A/B', left: 0, top: 0, right: 1, bottom: 1 },
      { id: 2, name: 'A', children: [
        { id: 3, name: 'B', left: 1, top: 0, right: 2, bottom: 1 },
      ] },
    ],
  }
  const state = planPipeline(
    parsePipeline('id: q\noutputs: [{id: a, name: A/B, visible: false, file: a.png}]'),
    psd,
  )
  assert.deepEqual(codes(state), ['VISIBLE_MISMATCH'])
  assert.equal(state.diagnostics[0].path, 'A/B')
  assert.match(state.diagnostics[0].message, /A\\\/B/)
  assert.deepEqual(state.diagnostics[0].selection.candidates[0].path, ['A/B'])

  // Entering a layer whose name contains a slash is never a smart object.
  const embedded = {
    width: 2,
    height: 1,
    linkedFiles: [{ id: '20953ddb-9391-11ec-b4f1-c15674f50bc4', name: 'i.psd', data: new Uint8Array([1]) }],
    children: [
      { id: 4, name: 'Smart', placedLayer: { id: '20953ddb-9391-11ec-b4f1-c15674f50bc4' }, left: 0, top: 0, right: 1, bottom: 1 },
      { id: 5, name: 'A/B', left: 0, top: 0, right: 1, bottom: 1 },
    ],
  }
  const inside = planPipeline(
    parsePipeline('id: q\noutputs: [{id: a, inside: {name: A/B}, name: Deep, file: a.png}]'),
    embedded,
  )
  assert.deepEqual(codes(inside), ['INVALID_INSIDE'])
  assert.equal(inside.diagnostics[0].path, 'A/B')
  assert.match(inside.diagnostics[0].message, /A\\\/B/)
  assert.deepEqual(inside.diagnostics[0].selection.candidates[0].path, ['A/B'])
  assert.equal(inside.diagnostics[0].selection.at, 'outputs[0].inside')
  assert.deepEqual(inside.diagnostics[0].selection.inside, [])
})

test('P6: outer/inner name and ID collisions cannot cross document instances', async () => {
  const psd = createNameCollisionFixture()
  assert.deepEqual(psd.children.map((l) => l.name), ['Inner', 'Inner'])
  const source = `id: q
outputs:
  - id: first
    inside: [{ name: Inner, effectiveVisibleOnly: true }, { name: Step2 }]
    name: Inner
    with: document
    file: first.png
  - id: second
    inside: [{ name: Inner, unique: false }, { name: Step2, required: false }]
    name: Inner
    with: document
    file: second.png
`
  const plan = planPipeline(parsePipeline(source), psd)
  // The second output's optional Step2 must be re-resolved in the inner document,
  // not satisfied by an outer layer of the same name.
  assert.deepEqual(codes(plan), ['UNSUPPORTED', 'UNSUPPORTED'])
  assert.deepEqual(plan.diagnostics.map((d) => d.selection.at), [
    'outputs[0].inside[1]',
    'outputs[1].inside[1]',
  ])
  assert.deepEqual(plan.diagnostics.map((d) => d.selection.candidates), [
    [{ path: ['Step2'], ref: { indices: [0], id: 41 } }],
    [{ path: ['Step2'], ref: { indices: [0], id: 41 } }],
  ])
  assert.deepEqual(plan.diagnostics.map((d) => d.selection.inside), [
    [{ indices: [1], id: 40 }],
    [{ indices: [0], id: 140 }],
  ])
  assert.deepEqual(plan.targets, [])
})

test('P1/P2: repeated marker queries report once, keep empty diagnostics and frame identities', () => {
  const count = 800
  const psd = {
    width: count,
    height: 1,
    children: [
      { name: 'Icons', children: Array.from({ length: count }, (_, i) => ({
        name: 'Icon_' + i, left: i, top: 0, right: i + 1, bottom: 1,
      })) },
      ...Array.from({ length: count }, () => ({
        name: 'Markers', children: [{ name: 'Mark', left: 0, top: 0, right: 1, bottom: 1 }],
      })),
    ],
  }
  const source = (withValue, extra = {}) => ({
    id: 'q',
    outputs: [
      { id: 'icons', name: 'Icons', each: {}, with: withValue, file: '{index}.png', ...extra },
      { id: 'alone', name: 'Icon_0', with: 'bounds', file: 'alone.png', onEmpty: 'export' },
    ],
  })
  for (const [label, withValue] of [
    ['object', { name: 'Mark' }],
    ['string', 'Mark'],
    ['repeated interpolation', { name: 'Mark' }],
  ]) {
    const plan = planPipeline(pipelineSchema.parse(source(withValue)), psd)
    let candidates = 0
    for (const d of plan.diagnostics) candidates += d.selection?.candidates.length ?? 0
    assert.deepEqual(plan.diagnostics.map((d) => d.code), ['AMBIGUOUS_LAYER'], label)
    assert.equal(candidates, count, label)
    // Serialized diagnostics stay linear in boundary hits, never quadratic in targets.
    assert.ok(Buffer.byteLength(JSON.stringify(plan.diagnostics)) < 200_000, label)
    assert.deepEqual(plan.targets.map((t) => t.output.id), ['alone'], label)
  }
  // Duplicate targets whose names interpolate to the same string also share one query.
  const repeated = {
    width: 4,
    height: 1,
    children: [
      { name: 'Icons', children: [{ name: 'A', left: 0, top: 0, right: 1, bottom: 1 }, { name: 'A', left: 1, top: 0, right: 2, bottom: 1 }] },
      { name: 'Markers', children: [{ name: 'XA', left: 0, top: 0, right: 1, bottom: 1 }] },
      { name: 'Markers', children: [{ name: 'XA', left: 0, top: 0, right: 1, bottom: 1 }] },
    ],
  }
  // A unique interpolation has its own successful query result per name.
  const interpolated = planPipeline(
    pipelineSchema.parse({ id: 'q', outputs: [
      { id: 'icons', name: 'Icons', each: {}, with: { name: 'Mark{name}' }, file: '{index}.png' },
    ] }),
    { width: 2, height: 1, children: [
      { name: 'Icons', children: [
        { name: 'A', left: 0, top: 0, right: 1, bottom: 1 },
        { name: 'B', left: 1, top: 0, right: 2, bottom: 1 },
      ] },
      { name: 'MarkA', left: 0, top: 0, right: 1, bottom: 1 },
      { name: 'MarkB', left: 1, top: 0, right: 2, bottom: 1 },
    ] },
  )
  assert.deepEqual(interpolated.diagnostics, [])
  assert.equal(interpolated.targets.length, 2)
  const sameInterpolation = planPipeline(
    pipelineSchema.parse({ id: 'q', outputs: [
      { id: 'icons', name: 'Icons', each: {}, with: { name: 'X{name}' }, file: '{index}.png' },
    ] }),
    repeated,
  )
  assert.deepEqual(sameInterpolation.diagnostics.map((d) => d.code), ['AMBIGUOUS_LAYER'])
  assert.equal(sameInterpolation.diagnostics[0].selection.candidates.length, 2)

  // A fatal public boundary is reported once; known-empty layers still report.
  const emptyFixture = (order) => {
    const art = { name: 'Art', left: 0, top: 0, right: 1, bottom: 1 }
    const blank = { name: 'Blank', left: 0, top: 0, right: 0, bottom: 0 }
    return { width: 2, height: 1, children: [{ name: 'Root', children: order === 'art-first' ? [blank, art] : [art, blank] }] }
  }
  for (const order of ['art-first', 'blank-first']) {
    for (const onEmpty of ['error', 'skip']) {
      const plan = planPipeline(
        pipelineSchema.parse({ id: 'q', outputs: [
          { id: 'icons', name: 'Root', each: {}, onEmpty, with: { name: 'M', within: { name: 'Missing' } }, file: '{index}.png' },
        ] }),
        emptyFixture(order),
      )
      const summary = plan.diagnostics.map((d) => [d.code, d.severity])
      const expected = onEmpty === 'error'
        ? [['LAYER_NOT_FOUND', 'error'], ['EMPTY_LAYER', 'error']]
        : [['LAYER_NOT_FOUND', 'error'], ['EMPTY_LAYER', 'warning']]
      assert.deepEqual(summary.sort(), expected.sort(), order + '/' + onEmpty)
      assert.equal(plan.diagnostics.filter((d) => d.code === 'LAYER_NOT_FOUND').length, 1)
      assert.equal(plan.diagnostics.filter((d) => d.code === 'EMPTY_LAYER').length, 1)
      assert.deepEqual(plan.targets, [])
    }
  }

  // Frame lookup failures are NOT public queries: every effective target keeps its own identity.
  const framePsd = {
    width: 4,
    height: 1,
    children: [
      { name: 'Icons', children: [
        { id: 7, name: 'A', left: 0, top: 0, right: 1, bottom: 1 },
        { id: 8, name: 'B', left: 1, top: 0, right: 2, bottom: 1 },
      ] },
      { id: 9, name: 'Mark', children: [] },
    ],
  }
  const frames = planPipeline(
    pipelineSchema.parse({ id: 'q', outputs: [
      { id: 'icons', name: 'Icons', each: {}, with: { name: 'Mark' }, file: '{index}.png' },
    ] }),
    framePsd,
  )
  assert.deepEqual(frames.diagnostics.map((d) => d.code), ['UNSUPPORTED', 'UNSUPPORTED'])
  assert.deepEqual(frames.diagnostics.map((d) => d.layerId), ['8', '7'])
  assert.deepEqual(frames.diagnostics.map((d) => d.selection.at), ['outputs[0].with', 'outputs[0].with'])
  assert.deepEqual(frames.diagnostics.map((d) => d.selection.candidates), [
    [{ path: ['Mark'], ref: { indices: [0], id: 9 } }],
    [{ path: ['Mark'], ref: { indices: [0], id: 9 } }],
  ])
  assert.deepEqual(frames.targets, [])
})

test('P6: two same-name instances reach their inner same-name target', () => {
  const psd = createNameCollisionFixture()
  assert.deepEqual(psd.children.map((l) => l.name), ['Inner', 'Inner'])
  const direct = planPipeline(
    parsePipeline(`id: q
outputs:
  - { id: a, inside: { name: Inner, effectiveVisibleOnly: true }, name: Inner, with: document, file: a.png }
  - { id: b, inside: { name: Inner, unique: false }, name: Inner, with: document, file: b.png }
`),
    psd,
  )
  assert.deepEqual(direct.diagnostics, [])
  assert.deepEqual(direct.targets.map((t) => t.output.id), ['a', 'b'])
  assert.deepEqual(direct.targets.map((t) => t.inside), [
    [{ indices: [1], id: 40 }],
    [{ indices: [0], id: 140 }],
  ])
  assert.deepEqual(direct.targets.map((t) => t.layer), [
    { indices: [1], id: 40 },
    { indices: [1], id: 40 },
  ])
  assert.deepEqual(direct.targets.map((t) => t.area), [
    { x: 0, y: 0, width: 4, height: 3 },
    { x: 0, y: 0, width: 4, height: 3 },
  ])
})

test('P2 round 2: distinct interpolations share one fixed-boundary resolution', () => {
  const count = 800
  const roots = Array.from({ length: count }, () => ({
    name: 'Markers', children: [{ name: 'Mark', left: 0, top: 0, right: 1, bottom: 1 }],
  }))
  const psd = {
    width: count,
    height: 1,
    children: [
      { name: 'Icons', children: Array.from({ length: count }, (_, i) => ({
        name: 'Icon_' + i, left: i, top: 0, right: i + 1, bottom: 1,
      })) },
      ...roots,
    ],
  }
  // resolveLayer() walks document.psd.children once per boundary resolution.
  let rootReads = 0
  const monitored = {
    ...psd,
    get children() {
      rootReads++
      return psd.children
    },
  }
  const boundaries = Array.from({ length: count }, (_, i) => ({ name: 'Markers', ref: { indices: [i] } }))
  const source = {
    id: 'q',
    outputs: [
      {
        id: 'icons', name: 'Icons', each: {},
        with: { name: 'M_{name}', required: false, excludeSubtrees: boundaries },
        file: '{index}.png',
      },
      { id: 'alone', name: 'Icon_0', with: 'bounds', file: 'alone.png', onEmpty: 'export' },
    ],
  }
  const plan = planPipeline(pipelineSchema.parse(source), monitored)
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(plan.targets.map((t) => t.output.id), ['alone'])
  // 800 locators resolved once, plus one root read for indexPsd's document check.
  assert.ok(rootReads <= count + 2, `Boundary resolutions grew with distinct interpolations: ${rootReads}`)
  // A failed fixed boundary of the same shape also reports only once.
  const failed = planPipeline(
    pipelineSchema.parse({ ...source, outputs: [{ ...source.outputs[0], with: {
      ...source.outputs[0].with,
      excludeSubtrees: [...boundaries, { name: 'Missing' }],
    } }] }),
    monitored,
  )
  assert.deepEqual(failed.diagnostics.map((d) => d.code), ['LAYER_NOT_FOUND'])
  assert.equal(failed.diagnostics[0].selection.at, 'outputs[0].with.excludeSubtrees[800]')
  assert.deepEqual(failed.targets, [])
})

test('P2 round 2 / #6: two instances succeed through two inside steps', async () => {
  const psd = createTwoStepFixture()
  const source = `id: q
outputs:
  - id: a
    inside: [{ name: First }, { name: Step }]
    name: Deep
    with: document
    file: a.png
  - id: b
    inside: [{ name: Second }, { name: Step }]
    name: Deep
    with: document
    file: b.png
`
  const plan = planPipeline(parsePipeline(source), psd)
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(plan.targets.map((t) => t.output.id), ['a', 'b'])
  assert.deepEqual(plan.targets.map((t) => t.inside), [
    [{ indices: [0], id: 40 }, { indices: [0], id: 50 }],
    [{ indices: [1], id: 41 }, { indices: [0], id: 50 }],
  ])
  assert.deepEqual(plan.targets.map((t) => t.layer), [
    { indices: [0], id: 60 },
    { indices: [0], id: 60 },
  ])
  assert.deepEqual(plan.targets.map((t) => t.area), [
    { x: 0, y: 0, width: 2, height: 1 },
    { x: 0, y: 0, width: 2, height: 1 },
  ])
  const { createPipeline, createRenderer } = await import('../../runtime/dist/index.js')
  const seen = []
  const renderer = createRenderer({
    render(request) {
      seen.push(structuredClone(request))
      const { width, height } = request.area
      return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) }
    },
  })
  const run = await createPipeline(source).run(psd, { renderer })
  assert.equal(run.status, 'succeeded', JSON.stringify(run.diagnostics))
  assert.deepEqual(seen.map((r) => r.inside), plan.targets.map((t) => t.inside))
  assert.deepEqual(run.artifacts.map((a) => a.name), ['a.png', 'b.png'])
})
