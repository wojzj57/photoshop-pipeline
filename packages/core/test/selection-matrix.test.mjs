import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePipeline, planPipeline } from '../dist/index.js'
import { RFC_MARKER, RFC_TARGET, createLayerSelectionFixture, leaf, panelLayer } from './fixture.mjs'
import { createSharedInsideFixture } from './shared-inside-fixture.mjs'

const codes = (plan) => plan.diagnostics.map(({ code }) => code)
const info = (plan, code) => plan.diagnostics.find((d) => d.code === code)?.selection
const refs = (plan, code) => info(plan, code)?.candidates.map((c) => c.ref.indices)
const pipeline = (outputs, rules) => ({ id: 'test', ...(rules ? { rules } : {}), outputs })

test('rules, outputs and planPipeline share one selection result and config location', () => {
  const psd = createLayerSelectionFixture()
  const target = {
    name: '图标',
    within: { name: '版面' },
    excludeSubtrees: [{ path: '版面/辅助' }],
    effectiveVisibleOnly: true,
  }
  const rules = {
    layers: [
      { ...target },
      { name: '图标', within: { path: '版面/辅助' } },
    ],
  }
  const output = { id: 'icon', ...target, with: { name: '{name}', within: { path: '版面/辅助' } }, file: 'icon.png' }
  const viaPlan = planPipeline(pipeline([output], rules), psd)
  assert.deepEqual(viaPlan.diagnostics, [])
  assert.deepEqual(viaPlan.targets[0].layer, RFC_TARGET)
  assert.deepEqual(viaPlan.targets[0].marker, RFC_MARKER)
  const ambiguous = planPipeline(pipeline([output], { layers: [{ ...target, effectiveVisibleOnly: false }] }), psd)
  assert.deepEqual(codes(ambiguous), ['AMBIGUOUS_LAYER'])
  assert.equal(info(ambiguous, 'AMBIGUOUS_LAYER').at, 'rules.layers[0]')
  assert.deepEqual(refs(ambiguous, 'AMBIGUOUS_LAYER'), [[0, 1], [0, 2, 0, 0], [0, 3, 0]])
  assert.deepEqual(ambiguous.targets[0].layer, RFC_TARGET)
})

test('inside, each, with and prepare reuse scope fields independently', () => {
  const psd = createSharedInsideFixture()
  const base = {
    id: 'inside',
    inside: [{ name: 'First', effectiveVisibleOnly: false }],
    name: 'Folder',
    each: { mode: 'children' },
    with: { name: 'Mark', within: { name: 'Folder' } },
    prepare: [{ show: { name: 'Inner', effectiveVisibleOnly: true } }],
    file: 'a.png',
  }
  const plan = planPipeline(parsePipeline(JSON.stringify({ id: 'q', outputs: [base] })), psd)
  assert.deepEqual(plan.diagnostics, [])
  assert.equal(plan.targets.length, 2)
  assert.deepEqual(plan.targets.map((t) => t.inside), [
    [{ indices: [0], id: 140 }],
    [{ indices: [0], id: 140 }],
  ])
  assert.deepEqual(plan.targets.map((t) => t.layer), [{ indices: [1, 0] }, { indices: [1, 1], id: 40 }])
  assert.deepEqual(plan.targets.map((t) => t.marker), [{ indices: [1, 0] }, { indices: [1, 0] }])
  assert.deepEqual(plan.targets[0].prepare, [{ show: { indices: [1, 1], id: 40 } }])
})

test('two instances of one shared document keep distinct selection chains', () => {
  const psd = createSharedInsideFixture()
  const outputs = (selector, name = 'Inner', extra = {}) => [
    {
      id: 'first',
      inside: [{ name: 'First', effectiveVisibleOnly: false }, selector],
      name,
      with: 'document',
      file: 'first.png',
      ...extra,
    },
    {
      id: 'second',
      inside: [{ name: 'Second' }, selector],
      name,
      with: 'document',
      file: 'second.png',
      ...extra,
    },
  ]
  const clean = planPipeline(
    { id: 'q', outputs: [
      { id: 'first', inside: [{ name: 'First', effectiveVisibleOnly: false }], name: 'Inner', within: { name: 'Folder' }, with: 'document', file: 'first.png' },
      { id: 'second', inside: [{ name: 'Second' }], name: 'Inner', within: { name: 'Folder' }, with: 'document', file: 'second.png' },
    ] },
    psd,
  )
  assert.deepEqual(clean.diagnostics, [])
  assert.deepEqual(
    clean.targets.map((t) => t.inside),
    [[{ indices: [0], id: 140 }], [{ indices: [1], id: 40 }]],
  )
  assert.deepEqual(clean.targets.map((t) => t.layer), [
    { indices: [1, 1], id: 40 },
    { indices: [1, 1], id: 40 },
  ])
  const invalid = planPipeline(pipeline(outputs({ name: 'Inner', within: { name: 'Folder' } })), psd)
  assert.deepEqual(codes(invalid), ['INVALID_INSIDE', 'INVALID_INSIDE'])
  assert.deepEqual(
    invalid.diagnostics.map((d) => d.selection.inside),
    [[{ indices: [0], id: 140 }], [{ indices: [1], id: 40 }]],
  )
  assert.deepEqual(
    invalid.diagnostics.map((d) => d.selection.at),
    ['outputs[0].inside[1]', 'outputs[1].inside[1]'],
  )
  assert.deepEqual(invalid.diagnostics.map((d) => d.selection.candidates.map((c) => c.ref)), [
    [{ indices: [1, 1], id: 40 }],
    [{ indices: [1, 1], id: 40 }],
  ])
  const boundaryFailure = planPipeline(pipeline(outputs({ name: 'Inner', within: { name: 'Missing' }, required: false })), psd)
  assert.deepEqual(codes(boundaryFailure), ['LAYER_NOT_FOUND', 'LAYER_NOT_FOUND'])
  assert.deepEqual(boundaryFailure.diagnostics.map((d) => d.selection.at), [
    'outputs[0].inside[1].within',
    'outputs[1].inside[1].within',
  ])
  assert.deepEqual(boundaryFailure.diagnostics.map((d) => d.selection.inside), [
    [{ indices: [0], id: 140 }],
    [{ indices: [1], id: 40 }],
  ])
  const outerHidden = planPipeline(
    pipeline([
      {
        id: 'hidden',
        inside: { name: 'First', effectiveVisibleOnly: true },
        name: 'Inner',
        with: 'document',
        file: 'hidden.png',
      },
    ]),
    psd,
  )
  assert.deepEqual(codes(outerHidden), ['LAYER_HIDDEN'])
  assert.equal(info(outerHidden, 'LAYER_HIDDEN').at, 'outputs[0].inside')
  assert.deepEqual(info(outerHidden, 'LAYER_HIDDEN').inside, [])
  assert.deepEqual(info(outerHidden, 'LAYER_HIDDEN').candidates[0].hiddenBy, { indices: [0], id: 140 })
})

test('marker is selected once, independently, before frame lookup', () => {
  const psd = createLayerSelectionFixture((root) => {
    root.children[1].children[3].children[0].children.push(leaf('图标', { hidden: true }))
  })
  const target = {
    id: 'icon',
    name: '图标',
    within: { name: '版面' },
    excludeSubtrees: [{ path: '版面/辅助' }],
    effectiveVisibleOnly: true,
    unique: false,
    file: 'icon.png',
  }
  const marker = { name: '{name}', within: { path: '版面/辅助' } }
  const ambiguous = planPipeline(pipeline([{ ...target, with: marker }]), psd)
  assert.deepEqual(codes(ambiguous), ['AMBIGUOUS_LAYER'])
  assert.equal(info(ambiguous, 'AMBIGUOUS_LAYER').at, 'outputs[0].with')
  assert.deepEqual(refs(ambiguous, 'AMBIGUOUS_LAYER'), [[0, 0, 0, 0], [0, 0, 0, 1]])
  assert.deepEqual(ambiguous.targets, [])
  const first = planPipeline(pipeline([{ ...target, with: { ...marker, unique: false } }]), psd)
  assert.deepEqual(first.diagnostics, [])
  assert.deepEqual(first.targets[0].marker, RFC_MARKER)
  assert.deepEqual(first.targets[0].area, { x: 1, y: 0, width: 1, height: 1 })
  const optional = planPipeline(pipeline([{ ...target, with: { ...marker, name: 'Missing', required: false } }]), psd)
  assert.deepEqual(optional.diagnostics, [])
  assert.deepEqual(optional.targets, [])
  const wrongState = planPipeline(
    pipeline([{ ...target, with: { ...marker, unique: false, visible: true } }]),
    psd,
  )
  assert.deepEqual(codes(wrongState), ['VISIBLE_MISMATCH'])
  assert.equal(info(wrongState, 'VISIBLE_MISMATCH').at, 'outputs[0].with')
  assert.deepEqual(refs(wrongState, 'VISIBLE_MISMATCH'), [[0, 0, 0, 0]])
})

test('each keeps visibleOnly semantics while output scope prunes whole branches', () => {
  const psd = {
    width: 6,
    height: 3,
    children: [
      {
        name: 'Root',
        children: [
          { name: 'Hidden', hidden: true, children: [{ name: 'Icon_H', left: 1, top: 0, right: 2, bottom: 1 }] },
          { name: 'Keep', children: [{ name: 'Icon_1', left: 1, top: 0, right: 2, bottom: 1 }] },
          { name: 'Drop', children: [{ name: 'Icon_2', left: 1, top: 0, right: 2, bottom: 1 }] },
        ],
      },
    ],
  }
  const each = { mode: 'descendants', match: 'Icon_*' }
  const legacy = planPipeline(
    pipeline([{ id: 'legacy', name: 'Root', each: { ...each, visibleOnly: true }, with: 'document', file: 'a.png' }]),
    psd,
  )
  assert.deepEqual(legacy.targets.map((t) => t.name), ['Icon_2', 'Icon_1'])
  const pruned = planPipeline(
    pipeline([
      {
        id: 'pruned',
        name: 'Root',
        excludeSubtrees: [{ path: 'Root/Drop' }, { path: 'Root/Hidden' }],
        each,
        with: { name: 'Icon_1' },
        prepare: [{ show: { name: 'Icon_2' } }],
        file: 'a.png',
      },
    ]),
    psd,
  )
  assert.deepEqual(pruned.diagnostics, [])
  assert.deepEqual(pruned.targets.map((t) => t.name), ['Icon_1'])
  assert.deepEqual(pruned.targets[0].marker, { indices: [0, 1, 0] })
  assert.deepEqual(pruned.targets[0].prepare, [{ show: { indices: [0, 0, 0] } }])
  psd.children[0].hidden = true
  const hiddenContainer = planPipeline(
    pipeline([
      { id: 'old', name: 'Root', each: { ...each, visibleOnly: true }, with: 'document', file: 'a.png' },
      { id: 'new', name: 'Root', effectiveVisibleOnly: true, each, with: 'document', file: 'b.png' },
    ]),
    psd,
  )
  assert.deepEqual(hiddenContainer.targets.map((t) => t.output.id), ['old', 'old'])
  assert.deepEqual(hiddenContainer.targets.map((t) => t.name), ['Icon_2', 'Icon_1'])
  assert.deepEqual(codes(hiddenContainer), ['LAYER_HIDDEN'])
  assert.equal(info(hiddenContainer, 'LAYER_HIDDEN').at, 'outputs[1]')
  assert.deepEqual(info(hiddenContainer, 'LAYER_HIDDEN').candidates[0].hiddenBy, { indices: [0] })
})

test('optional prepare skips only its own action and hidden targets report LAYER_HIDDEN', () => {
  const psd = createLayerSelectionFixture()
  const optional = planPipeline(
    pipeline([
      {
        id: 'optional',
        name: '图标',
        within: { name: '版面' },
        excludeSubtrees: [{ path: '版面/辅助' }],
        effectiveVisibleOnly: true,
        prepare: [
          { show: { name: 'Missing', effectiveVisibleOnly: true, required: false } },
          { hide: { name: '图标', within: { path: '版面/辅助' }, unique: false } },
        ],
        with: 'document',
        file: 'a.png',
      },
    ]),
    psd,
  )
  assert.deepEqual(optional.diagnostics, [])
  assert.deepEqual(optional.targets[0].prepare, [{ hide: { indices: [0, 0, 0, 0] } }])
  const hidden = planPipeline(
    pipeline([
      {
        id: 'hidden',
        name: '图标',
        within: { name: '版面' },
        excludeSubtrees: [{ path: '版面/辅助' }],
        effectiveVisibleOnly: true,
        prepare: [{ show: { name: '图标', within: { path: '版面/辅助' }, effectiveVisibleOnly: true, required: false } }],
        with: 'document',
        file: 'a.png',
      },
    ]),
    psd,
  )
  assert.deepEqual(codes(hidden), ['LAYER_HIDDEN'])
  assert.equal(info(hidden, 'LAYER_HIDDEN').at, 'outputs[0].prepare[0].show')
  assert.deepEqual(info(hidden, 'LAYER_HIDDEN').candidates[0].hiddenBy, { indices: [0, 0] })
  assert.deepEqual(hidden.targets, [])
  panelLayer(psd, 0, 0).hidden = false
  panelLayer(psd, 0, 0, 0, 0).hidden = false
  const opened = planPipeline(
    pipeline([
      {
        id: 'opened',
        name: '图标',
        within: { name: '版面' },
        excludeSubtrees: [{ path: '版面/辅助' }],
        effectiveVisibleOnly: true,
        prepare: [{ show: { name: '图标', within: { path: '版面/辅助' }, effectiveVisibleOnly: true } }],
        with: 'document',
        file: 'a.png',
      },
    ]),
    psd,
  )
  assert.deepEqual(opened.diagnostics, [])
  assert.equal(opened.targets.length, 1)
})

test('P5: effectiveVisibleOnly filters enumerated children, not only the container', () => {
  const psd = {
    width: 8,
    height: 2,
    children: [
      {
        name: 'Root',
        children: [
          { name: 'Icon_Normal', left: 0, top: 0, right: 1, bottom: 1 },
          { name: 'Icon_HiddenSelf', hidden: true, left: 1, top: 0, right: 2, bottom: 1 },
          { name: 'HiddenGroup', hidden: true, children: [
            { name: 'Icon_UnderHidden', left: 2, top: 0, right: 3, bottom: 1 },
          ] },
          { name: 'Icon_Last', left: 3, top: 0, right: 4, bottom: 1 },
        ],
      },
      { name: 'Mark', left: 4, top: 0, right: 5, bottom: 1, hidden: true },
    ],
  }
  const source = `id: q
outputs:
  - id: icons
    name: Root
    effectiveVisibleOnly: true
    each: { mode: leaves, visibleOnly: false, match: "Icon_*" }
    with: { name: Mark }
    prepare: [{ show: { name: Icon_HiddenSelf } }]
    file: "{index}.png"
    onEmpty: export
`
  const plan = planPipeline(parsePipeline(source), psd)
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(plan.targets.map((t) => t.name), ['Icon_Last', 'Icon_Normal'])
  assert.deepEqual(plan.targets.map((t) => t.index), [1, 2])
  // The independent marker can still be selected even though it is in a hidden branch.
  assert.deepEqual(plan.targets.map((t) => t.marker), [{ indices: [0] }, { indices: [0] }])
  // prepare.show cannot retroactively add the hidden child to the enumeration.
  assert.deepEqual(plan.targets[0].prepare, [{ show: { indices: [1, 2] } }])
  assert.ok(!plan.targets.some((t) => t.name === 'Icon_HiddenSelf' || t.name === 'Icon_UnderHidden'))
})
