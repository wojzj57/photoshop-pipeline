import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePipeline, pipelineSchema, planPipeline } from '../dist/index.js'
import {
  RFC_MARKER,
  RFC_PIPELINE,
  RFC_TARGET,
  createLayerSelectionFixture,
  panelLayer,
} from './fixture.mjs'

const pipeline = (outputs, rules) => ({ id: 'test', ...(rules ? { rules } : {}), outputs })
const doc = (fixture) => planPipeline(parsePipeline(fixture), createLayerSelectionFixture())
const codes = (plan) => plan.diagnostics.map(({ code }) => code)
const selection = (plan, code) => plan.diagnostics.find((d) => d.code === code)?.selection
const candidates = (info) => info.candidates.map(({ ref }) => ref.indices)
const flat = (info) => info.candidates.map((c) => ({
  indices: c.ref.indices,
  path: c.path,
  hiddenBy: c.hiddenBy?.indices,
}))

test('RFC example selects one effective target and one independent hidden marker', async () => {
  const psd = createLayerSelectionFixture()
  const source = panelLayer(psd, 0, 0)
  const marker = panelLayer(psd, 0, 0, 0, 0)
  const target = panelLayer(psd, 0, 3, 0)
  const helper = panelLayer(psd, 0, 0, 0)
  const nodes = [source, marker, target, helper]
  const arrays = [psd.children, source.children, helper.children, target.imageData?.data]
  const before = JSON.stringify(psd.children)
  // Plan the very document whose snapshot and object references we recorded.
  const plan = planPipeline(parsePipeline(RFC_PIPELINE), psd)
  assert.deepEqual(plan.diagnostics, [])
  assert.equal(plan.targets.length, 1)
  assert.deepEqual(plan.targets[0].layer, RFC_TARGET)
  assert.deepEqual(plan.targets[0].marker, RFC_MARKER)
  // The frame comes from the marker (2×2 at x=2), not the target (1×1 at x=1).
  assert.deepEqual(plan.targets[0].area, { x: 2, y: 0, width: 2, height: 2 })
  assert.deepEqual({ x: target.left, y: target.top, width: target.right - target.left, height: target.bottom - target.top },
    { x: 1, y: 0, width: 1, height: 1 })
  assert.equal(JSON.stringify(psd.children), before)
  assert.equal(psd.children, arrays[0])
  assert.equal(source.children, arrays[1])
  assert.equal(helper.children, arrays[2])
  // Re-resolve from the planned document: content-identical replacement nodes
  // must not pass as the original object references.
  assert.equal(panelLayer(psd, 0, 0), nodes[0])
  assert.equal(panelLayer(psd, 0, 0, 0, 0), nodes[1])
  assert.equal(panelLayer(psd, 0, 3, 0), nodes[2])
  assert.equal(panelLayer(psd, 0, 0, 0), nodes[3])

  // The public renderer receives the same marker-derived frame.
  const { createPipeline, createRenderer } = await import('../../runtime/dist/index.js')
  const seen = []
  const renderer = createRenderer({
    render(request) {
      seen.push(request)
      return { width: request.area.width, height: request.area.height, data: new Uint8ClampedArray(request.area.width * request.area.height * 4).fill(255) }
    },
  })
  const run = await createPipeline(RFC_PIPELINE).run(psd, { renderer })
  assert.equal(run.status, 'succeeded', JSON.stringify(run.diagnostics))
  assert.deepEqual(seen[0].area, { x: 2, y: 0, width: 2, height: 2 })
  assert.deepEqual(run.artifacts[0].name, 'icon.png')

  // Opening the helper branch and the marker changes neither selection.
  source.hidden = false
  marker.hidden = false
  const opened = planPipeline(parsePipeline(RFC_PIPELINE), psd)
  assert.deepEqual(opened.diagnostics, [])
  assert.deepEqual(opened.targets[0].layer, RFC_TARGET)
  assert.deepEqual(opened.targets[0].marker, RFC_MARKER)
  assert.deepEqual(opened.targets[0].area, { x: 2, y: 0, width: 2, height: 2 })
  assert.equal(source.hidden, false)
  assert.equal(marker.hidden, false)
  // Only the two switches we opened differ; objects, arrays and IDs stay identical.
  const untouched = JSON.parse(JSON.stringify(psd.children))
  untouched[1].children[3].hidden = true
  untouched[1].children[3].children[0].children[0].hidden = true
  assert.deepEqual(untouched, JSON.parse(before))
  assert.equal(psd.children, arrays[0])
  assert.equal(panelLayer(psd, 0, 0).children, arrays[1])
  assert.equal(panelLayer(psd, 0, 0, 0).children, arrays[2])
  assert.equal(panelLayer(psd, 0, 3, 0).imageData?.data, arrays[3])
})

test('missing material reports no candidates; optional target silently skips', () => {
  const yaml = `id: qc
outputs:
  - id: icon
    name: 图标
    within: { name: 版面 }
    excludeSubtrees: [{ path: 版面/辅助 }]
    file: icon.png
  - id: optional
    name: 图标
    within: { name: 版面 }
    excludeSubtrees: [{ path: 版面/辅助 }]
    required: false
    file: optional.png
`
  const psd = createLayerSelectionFixture((root) => {
    const layout = root.children[1]
    layout.children = layout.children.filter((layer) => layer.name !== '正式' && layer.name !== '备份' && layer.name !== '图标')
  })
  const plan = planPipeline(parsePipeline(yaml), psd)
  assert.deepEqual(codes(plan), ['LAYER_NOT_FOUND'])
  assert.deepEqual(selection(plan, 'LAYER_NOT_FOUND'), {
    at: 'outputs[0]',
    inside: [],
    candidates: [],
  })
  assert.deepEqual(plan.targets, [])
})

test('LAYER_HIDDEN lists typed candidates and their first closed switch', () => {
  const base = {
    name: '图标',
    within: { name: '版面' },
    excludeSubtrees: [{ path: '版面/辅助' }],
    effectiveVisibleOnly: true,
  }
  const psd = createLayerSelectionFixture((root) => {
    root.children[1].children[0].hidden = true
  })
  const allHidden = planPipeline(parsePipeline(`id: qc
outputs: [{id: icon, ${JSON.stringify(base).slice(1, -1)}, file: icon.png}]`), psd)
  assert.deepEqual(codes(allHidden), ['LAYER_HIDDEN'])
  const info = selection(allHidden, 'LAYER_HIDDEN')
  assert.equal(info.at, 'outputs[0]')
  assert.deepEqual(info.inside, [])
  assert.deepEqual(flat(info), [
    { indices: [0, 1], path: ['版面', '图标'], hiddenBy: [0, 1] },
    { indices: [0, 2, 0, 0], path: ['版面', '备份', '旧版', '图标'], hiddenBy: [0, 2] },
    { indices: [0, 3, 0], path: ['版面', '正式', '图标'], hiddenBy: [0, 3] },
  ])
  assert.match(allHidden.diagnostics[0].message, /hidden by/)

  const restricted = planPipeline(
    pipeline([
      {
        id: 'old',
        ...base,
        within: { path: '版面/备份/旧版' },
        excludeSubtrees: undefined,
        file: 'old.png',
      },
    ]),
    createLayerSelectionFixture(),
  )
  assert.deepEqual(codes(restricted), ['LAYER_HIDDEN'])
  assert.deepEqual(flat(selection(restricted, 'LAYER_HIDDEN')), [
    { indices: [0, 2, 0, 0], path: ['版面', '备份', '旧版', '图标'], hiddenBy: [0, 2] },
  ])
})

test('AMBIGUOUS_LAYER lists only effective candidates; unique false takes panel order', () => {
  const psd = createLayerSelectionFixture((root) => {
    root.children[1].children[1].hidden = false
  })
  const base = {
    name: '图标',
    within: { name: '版面' },
    excludeSubtrees: [{ path: '版面/辅助' }],
    effectiveVisibleOnly: true,
    file: 'icon.png',
  }
  const ambiguous = planPipeline(pipeline([{ id: 'ambiguous', ...base }]), psd)
  assert.deepEqual(codes(ambiguous), ['AMBIGUOUS_LAYER'])
  assert.deepEqual(candidates(selection(ambiguous, 'AMBIGUOUS_LAYER')), [
    [0, 2, 0, 0],
    [0, 3, 0],
  ])
  const first = planPipeline(pipeline([{ id: 'first', ...base, unique: false }]), psd)
  assert.deepEqual(first.diagnostics, [])
  assert.deepEqual(first.targets[0].layer, { indices: [0, 2, 0, 0] })
})

test('visible assertion keeps its old meaning and does not change the chosen layer', () => {
  const plan = planPipeline(
    pipeline([
      { id: 'path', path: '版面/备份/旧版/图标', visible: true, file: 'path.png' },
      { id: 'pair', name: '图标', visible: true, within: { name: '版面' }, excludeSubtrees: [{ path: '版面/辅助' }], file: 'pair.png' },
      { id: 'wrong', path: '版面/正式/图标', visible: false, unique: false, file: 'wrong.png' },
    ]),
    createLayerSelectionFixture(),
  )
  assert.deepEqual(codes(plan), ['AMBIGUOUS_LAYER', 'VISIBLE_MISMATCH'])
  assert.equal(plan.targets.length, 1)
  assert.deepEqual(plan.targets[0].layer, { indices: [0, 2, 0, 0] })
  const mismatch = selection(plan, 'VISIBLE_MISMATCH')
  assert.equal(mismatch.at, 'outputs[2]')
  assert.deepEqual(candidates(mismatch), [[0, 3, 0]])
})

test('effectiveVisibleOnly and visible do not reselect hidden duplicates', () => {
  const psd = createLayerSelectionFixture((root) => {
    root.children[1].children[1].hidden = false
  })
  const source = {
    name: '图标',
    within: { name: '版面' },
    excludeSubtrees: [{ path: '版面/辅助' }],
    effectiveVisibleOnly: true,
    visible: false,
    file: 'icon.png',
  }
  const plan = planPipeline(pipeline([{ id: 'conflict', ...source }]), psd)
  assert.deepEqual(codes(plan), ['AMBIGUOUS_LAYER'])
  const old = pipeline([{ id: 'old', ...source, visible: true }])
  const shown = planPipeline(old, psd)
  assert.deepEqual(codes(shown), ['AMBIGUOUS_LAYER'])
  assert.ok(!codes(shown).includes('VISIBLE_MISMATCH'))
})

test('boundary locators pin identity, reject stale IDs and never locate by ID alone', () => {
  // Two visible, same-path "辅助" siblings, each holding one effective "图标".
  // ag-psd children are top-to-bottom; panel indices are their reverse.
  const fixture = (mutate) => {
    const psd = {
      width: 8,
      height: 2,
      children: [
        {
          name: '版面',
          children: [
            { id: 22, name: '辅助', children: [{ id: 32, name: '图标', left: 1, top: 0, right: 2, bottom: 1 }] },
            { id: 21, name: '辅助', children: [{ id: 31, name: '图标', left: 0, top: 0, right: 1, bottom: 1 }] },
          ],
        },
      ],
    }
    mutate?.(psd)
    return psd
  }
  const keep = (ref, extra = {}) => ({
    id: 'icon',
    name: '图标',
    within: { name: '版面' },
    excludeSubtrees: [{ path: '版面/辅助', ref }],
    file: 'icon.png',
    unique: false,
    ...extra,
  })
  const run = (ref, mutate, extra) => planPipeline(pipeline([keep(ref, extra)]), fixture(mutate))
  const psd = fixture()
  const ambiguous = run(undefined)
  assert.deepEqual(codes(ambiguous), ['AMBIGUOUS_LAYER'])
  const scope = selection(ambiguous, 'AMBIGUOUS_LAYER')
  assert.equal(scope.at, 'outputs[0].excludeSubtrees[0]')
  assert.deepEqual(candidates(scope), [[0, 0], [0, 1]])
  // Pinning either same-path branch must yield a different effective material.
  assert.deepEqual(run({ indices: [0, 0] }).targets[0].layer, { indices: [0, 1, 0], id: 32 })
  assert.deepEqual(run({ indices: [0, 1] }).targets[0].layer, { indices: [0, 0, 0], id: 31 })
  // Correct unique IDs, wrong IDs and unrelated IDs.
  assert.deepEqual(run({ indices: [0, 0], id: 21 }).targets[0].layer, { indices: [0, 1, 0], id: 32 })
  assert.deepEqual(run({ indices: [0, 1], id: 22 }).targets[0].layer, { indices: [0, 0, 0], id: 31 })
  for (const ref of [{ indices: [0, 0], id: 22 }, { indices: [0, 1], id: 999 }, { indices: [0, 0], id: 31 }]) {
    assert.deepEqual(codes(run(ref)), ['SCOPE_REF_MISMATCH'])
    assert.deepEqual(candidates(selection(run(ref), 'SCOPE_REF_MISMATCH')), [[0, 0], [0, 1]])
  }
  // Duplicate or missing original IDs cannot authenticate a pin.
  assert.deepEqual(codes(run({ indices: [0, 1], id: 21 }, (p) => { p.children[0].children[0].id = 21 })),
    ['SCOPE_REF_MISMATCH'])
  assert.deepEqual(codes(run({ indices: [0, 1], id: 21 }, (p) => { delete p.children[0].children[0].id })),
    ['SCOPE_REF_MISMATCH'])
  // A valid index at a different name/path is not a position hit.
  const cross = planPipeline(
    pipeline([{ ...keep({ indices: [0, 0] }), excludeSubtrees: [{ name: '图标', ref: { indices: [0, 0] } }] }]),
    psd,
  )
  assert.deepEqual(codes(cross), ['SCOPE_REF_MISMATCH'])
  assert.deepEqual(candidates(selection(cross, 'SCOPE_REF_MISMATCH')), [[0, 0, 0], [0, 1, 0]])
  const outOfRange = run({ indices: [0, 99] })
  assert.deepEqual(codes(outOfRange), ['SCOPE_REF_MISMATCH'])
  assert.throws(
    () => parsePipeline('id: qc\noutputs: [{id: a, name: 图标, within: {ref: {indices: [0]}}, file: a.png}]'),
    /name or path/,
  )
})

test('name, segment paths and numeric subtree prefixes stay distinct', () => {
  const psd = {
    width: 20,
    height: 4,
    children: [
      {
        name: 'Scope',
        children: Array.from({ length: 12 }, (_, ordinal) => ({
          name: 'Item/' + ordinal,
          left: ordinal,
          top: 0,
          right: ordinal + 1,
          bottom: 1,
        })),
      },
    ],
  }
  const base = { id: 'x', within: { name: 'Scope' }, file: 'x.png' }
  const plan = planPipeline(
    pipeline([
      { ...base, id: 'one', name: 'Item/1', excludeSubtrees: [{ name: 'Item/1' }] },
      { ...base, id: 'ten', name: 'Item/10', excludeSubtrees: [{ name: 'Item/1' }] },
    ]),
    psd,
  )
  assert.deepEqual(codes(plan), ['LAYER_NOT_FOUND'])
  assert.equal(plan.targets.length, 1)
  assert.deepEqual(plan.targets[0].layer.indices, [0, 1])
  const name = planPipeline(pipeline([{ ...base, name: 'Item/1', excludeSubtrees: [{ name: 'Item/10' }] }]), psd)
  assert.deepEqual(name.targets[0].layer.indices, [0, 10])
})

test('nested, self and overlapping exclusions are idempotent and type errors are locatable', () => {
  const make = (exclude) => pipeline([
    {
      id: 'icons',
      name: '图标',
      within: { name: '版面' },
      excludeSubtrees: exclude,
      unique: false,
      file: 'icon.png',
    },
  ])
  const nested = planPipeline(make([{ path: '版面/备份' }, { path: '版面/备份/旧版' }, { path: '版面/备份' }]), createLayerSelectionFixture())
  assert.deepEqual(nested.diagnostics, [])
  assert.deepEqual(nested.targets[0].layer, { indices: [0, 0, 0, 0] })
  const self = planPipeline(make([{ path: '版面/正式/图标' }, { path: '版面' }]), createLayerSelectionFixture())
  assert.deepEqual(codes(self), ['LAYER_NOT_FOUND'])
  assert.equal(self.targets.length, 0)
  const wrongWithin = planPipeline(
    pipeline([{ id: 'bad', name: '图标', within: { path: '版面/正式/图标' }, required: false, file: 'bad.png' }]),
    createLayerSelectionFixture(),
  )
  assert.deepEqual(codes(wrongWithin), ['TYPE_MISMATCH'])
  assert.equal(selection(wrongWithin, 'TYPE_MISMATCH').at, 'outputs[0].within')
  assert.deepEqual(candidates(selection(wrongWithin, 'TYPE_MISMATCH')), [[0, 3, 0]])
})

test('status assertions and unsupported state keep selection diagnostics', () => {
  const psd = createLayerSelectionFixture()
  const plan = planPipeline(
    pipeline([
      { id: 'locked', name: '图标', within: { name: '版面' }, excludeSubtrees: [{ path: '版面/辅助' }], effectiveVisibleOnly: true, locked: true, file: 'a.png' },
      { id: 'empty', name: '图标', within: { name: '版面' }, excludeSubtrees: [{ path: '版面/辅助' }], effectiveVisibleOnly: true, empty: true, file: 'b.png' },
    ]),
    psd,
  )
  assert.deepEqual(codes(plan), ['LOCKED_MISMATCH', 'UNSUPPORTED'])
  for (const code of ['LOCKED_MISMATCH', 'UNSUPPORTED'])
    assert.equal(selection(plan, code).at.startsWith('outputs['), true)
})

test('zero-opacity and structurally empty layers still satisfy effective visibility', () => {
  const psd = {
    width: 4,
    height: 2,
    children: [
      { name: 'Group', transparencyProtected: false, children: [
        { name: 'Faded', opacity: 0, left: 0, top: 0, right: 1, bottom: 1 },
      ] },
      { name: 'Blank', left: 0, top: 0, right: 0, bottom: 0 },
    ],
  }
  const plan = planPipeline(
    pipeline([
      { id: 'faded', name: 'Faded', effectiveVisibleOnly: true, within: { name: 'Group' }, file: 'a.png' },
      { id: 'blank', name: 'Blank', effectiveVisibleOnly: true, empty: true, with: 'document', file: 'b.png' },
      { id: 'pair', name: 'Faded', effectiveVisibleOnly: true, unique: false, file: 'c.png' },
    ]),
    psd,
  )
  assert.equal(plan.diagnostics.filter((d) => d.code === 'LAYER_HIDDEN').length, 0)
  assert.deepEqual(plan.targets.map(({ output }) => output.id), ['faded', 'pair'])
  assert.equal(plan.diagnostics[0].code, 'EMPTY_LAYER')
  assert.equal(plan.diagnostics.find((d) => d.code === 'AMBIGUOUS_LAYER'), undefined)
})

test('strict schema rejects malformed locators, refs and recursive scope fields', () => {
  const base = { id: 'a', name: 'A', file: 'a.png' }
  for (const invalid of [
    { within: {} },
    { within: { name: 'A', path: 'A/B' } },
    { within: { name: 'A', inside: { name: 'B' } } },
    { within: { name: 'A', ref: { indices: [] } } },
    { within: { name: 'A', ref: { indices: [-1] } } },
    { within: { name: 'A', ref: { indices: [0.5] } } },
    { within: { name: 'A', ref: { indices: [0], id: -1 } } },
    { within: { name: 'A', ref: { indices: [0], id: 1.5 } } },
    { excludeSubtrees: [] },
    { excludeSubtrees: [{ ref: { indices: [0] } }] },
    { effectiveVisibleOnly: 'true' },
    { with: { name: 'M', within: { name: 'G', effectiveVisibleOnly: true } } },
    { with: { name: 'M', excludeSubtrees: [{ name: 'G', within: { name: 'H' } }] } },
  ]) {
    assert.throws(() => parsePipeline(`id: qc\noutputs: [${JSON.stringify({ ...base, ...invalid })}]`))
    assert.throws(() => pipelineSchema.parse({ id: 'qc', outputs: [{ ...base, ...invalid }] }))
  }
  assert.equal(parsePipeline(RFC_PIPELINE).outputs[0].with.within.path, '版面/辅助')
})

test('P9: type filtering precedes effective visibility and assertion order is observable', () => {
  // Hidden correct-type item plus visible wrong-type item: LAYER_HIDDEN wins.
  const typed = {
    width: 6,
    height: 2,
    children: [
      { name: 'Item', hidden: true, children: [], left: 0, top: 0, right: 1, bottom: 1 },
      { name: 'Item', left: 1, top: 0, right: 2, bottom: 1 },
    ],
  }
  const hidden = planPipeline(
    pipeline([{ id: 'hidden', name: 'Item', type: 'group', effectiveVisibleOnly: true, file: 'a.png' }]),
    typed,
  )
  assert.deepEqual(codes(hidden), ['LAYER_HIDDEN'])
  assert.deepEqual(candidates(selection(hidden, 'LAYER_HIDDEN')), [[1]])

  // One visible, one hidden, effective filter + visible:false -> unique visible
  // item fails its assertion; the hidden duplicate is not reconsidered.
  const pair = {
    width: 6,
    height: 2,
    children: [
      { name: 'Item', left: 0, top: 0, right: 1, bottom: 1 },
      { name: 'Item', hidden: true, left: 1, top: 0, right: 2, bottom: 1 },
    ],
  }
  const assertion = planPipeline(
    pipeline([{
      id: 'assertion',
      name: 'Item',
      effectiveVisibleOnly: true,
      visible: false,
      file: 'a.png',
    }]),
    pair,
  )
  assert.deepEqual(codes(assertion), ['VISIBLE_MISMATCH'])
  assert.deepEqual(candidates(selection(assertion, 'VISIBLE_MISMATCH')), [[1]])
  assert.deepEqual(assertion.targets, [])

  // Zero opacity (self or ancestor) with all switches open still participates
  // in uniqueness; actual transparent pixels are only inspected after render.
  const opacity = {
    width: 6,
    height: 2,
    children: [
      { name: 'Clear', opacity: 0, children: [{ name: 'Item', left: 0, top: 0, right: 1, bottom: 1 }] },
      { name: 'Item', opacity: 0, left: 1, top: 0, right: 2, bottom: 1 },
    ],
  }
  const ambiguous = planPipeline(
    pipeline([{ id: 'ambiguous', name: 'Item', effectiveVisibleOnly: true, file: 'a.png' }]),
    opacity,
  )
  assert.deepEqual(codes(ambiguous), ['AMBIGUOUS_LAYER'])
  assert.deepEqual(candidates(selection(ambiguous, 'AMBIGUOUS_LAYER')), [[0], [1, 0]])
  const transparent = {
    width: 2,
    height: 1,
    children: [{ id: 5, name: 'Blank', left: 0, top: 0, right: 2, bottom: 1, imageData: { width: 2, height: 1, data: new Uint8ClampedArray(8) } }],
  }
  const blank = planPipeline(
    pipeline([{ id: 'blank', name: 'Blank', effectiveVisibleOnly: true, with: 'document', file: 'a.png' }]),
    transparent,
  )
  assert.deepEqual(blank.diagnostics, [])
  assert.equal(blank.targets.length, 1)
})
