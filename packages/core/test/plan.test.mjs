import test from 'node:test'
import assert from 'node:assert/strict'
import { readPsd } from 'ag-psd'
import { parsePipeline, planPipeline } from '../dist/index.js'
import { createFixture, createEmbeddedFixture, createFlatFixture } from '../../ag-psd/test/fixture.mjs'

const rect = (x, y, width, height) => ({ x, y, width, height })
const source = (bytes) =>
  readPsd(bytes, {
    useRawData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  })
const psd = source(createFixture().bytes)
const pipeline = (outputs, rules) => ({ id: 'test', ...(rules ? { rules } : {}), outputs })
const output = (id, extra = {}) => ({ id, name: 'Green', file: id + '.png', ...extra })

test('real PSD selects target and marker without confusing source and frame', () => {
  const plan = planPipeline(
    pipeline([output('group', { name: 'Palette', with: { name: 'Marker', visible: false } })]),
    psd,
  )
  assert.deepEqual(plan.diagnostics, [])
  assert.equal(plan.targets.length, 1)
  assert.deepEqual(plan.targets[0].layer, { indices: [4], id: 100 })
  assert.deepEqual(plan.targets[0].marker, { indices: [2], id: 103 })
  assert.deepEqual(plan.targets[0].area, rect(2, 1, 7, 6))
})

test('prepare resolves references in current document and preserves action order', () => {
  const plan = planPipeline(
    pipeline([
      output('prepared', {
        name: 'Palette',
        prepare: [{ hide: { name: 'Red' } }, { show: { name: 'Blue' } }, { merge: true }],
        with: { name: 'Marker' },
      }),
    ]),
    psd,
  )
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(plan.targets[0].prepare, [
    { hide: { indices: [4, 1], id: 101 } },
    { show: { indices: [4, 0], id: 102 } },
    { merge: true },
  ])
})

test('with document, bounds and rectangles preserve original coordinates', () => {
  const plan = planPipeline(
    pipeline([
      output('document', { with: 'document' }),
      output('rect', { with: rect(-2, 1, 4, 5) }),
      output('bounds'),
    ]),
    psd,
  )
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(
    plan.targets.map((target) => target.area),
    [rect(0, 0, 12, 10), rect(-2, 1, 4, 5), rect(8, 2, 2, 3)],
  )
})

test('inside selects embedded document and preserves instance path', () => {
  const embedded = source(createEmbeddedFixture().bytes)
  const plan = planPipeline(
    pipeline([output('inner', { name: 'Cyan', inside: { name: 'Smart' }, with: 'document' })]),
    embedded,
  )
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(plan.targets[0].area, rect(0, 0, 4, 3))
  assert.equal(plan.targets[0].inside.length, 1)
  assert.deepEqual(plan.targets[0].layer, { indices: [0], id: 202 })
})

test('smartObjectCanvas takes embedded original dimensions', () => {
  for (const [factory, name, expected] of [
    [createEmbeddedFixture, 'Smart', rect(0, 0, 4, 3)],
    [createFlatFixture, 'Flat', rect(0, 0, 1, 1)],
  ]) {
    const doc = source(factory().bytes)
    const plan = planPipeline(
      pipeline([output('canvas', { name, type: 'smartObject', with: 'smartObjectCanvas' })]),
      doc,
    )
    assert.deepEqual(plan.diagnostics, [])
    assert.deepEqual(plan.targets[0].area, expected)
  }
})

test('required, optional, type and visibility assertions report diagnostics', () => {
  const plan = planPipeline(
    pipeline(
      [
        output('optional', { name: 'missing', required: false }),
        output('missing', { name: 'missing' }),
        output('wrong', { type: 'smartObject' }),
        output('hidden', { name: 'Blue', visible: true }),
      ],
      { canvas: { width: 99 } },
    ),
    psd,
  )
  assert.deepEqual(
    plan.diagnostics.map(({ code }) => code),
    ['CANVAS_WIDTH', 'LAYER_NOT_FOUND', 'TYPE_MISMATCH', 'VISIBLE_MISMATCH'],
  )
  assert.deepEqual(plan.targets, [])
})

test('unique false chooses first in panel order and each respects visibility', () => {
  const doc = {
    width: 8,
    height: 8,
    children: [
      {
        name: 'Root',
        children: [
          { name: 'Icon_B', hidden: true, left: 1, top: 1, right: 2, bottom: 2 },
          { name: 'Icon_A', left: 1, top: 1, right: 2, bottom: 2 },
        ],
      },
      { name: 'Same', left: 1, top: 1, right: 2, bottom: 2 },
      { name: 'Same', left: 1, top: 1, right: 2, bottom: 2 },
    ],
  }
  const plan = planPipeline(
    pipeline([
      output('ambiguous', { name: 'Same' }),
      output('first', { name: 'Same', unique: false }),
      output('items', { name: 'Root', each: { mode: 'leaves', visibleOnly: true, match: 'Icon_*' } }),
    ]),
    doc,
  )
  assert.deepEqual(
    plan.diagnostics.map(({ code }) => code),
    ['AMBIGUOUS_LAYER'],
  )
  assert.deepEqual(
    plan.targets.map(({ name }) => name),
    ['Same', 'Icon_A'],
  )
  assert.deepEqual(plan.targets[0].layer.indices, [0])
})

test('invalid embedded contents and missing group bounds produce no partial targets', () => {
  const doc = {
    width: 8,
    height: 8,
    children: [
      { name: 'Empty', children: [] },
      { name: 'Smart', placedLayer: { id: 'missing' } },
    ],
  }
  const plan = planPipeline(
    pipeline([
      output('empty', { name: 'Empty', onEmpty: 'export' }),
      output('inside', { name: 'Unknown', inside: { name: 'Smart' } }),
    ]),
    doc,
  )
  assert.deepEqual(plan.targets, [])
  assert.deepEqual(
    plan.diagnostics.map(({ code }) => code),
    ['UNSUPPORTED', 'UNSUPPORTED'],
  )
})

test('known empty layers skip, reject or export according to onEmpty', () => {
  const doc = { width: 10, height: 10, children: [{ name: 'Empty', left: 1, top: 2, right: 1, bottom: 2 }] }
  const plan = planPipeline(
    pipeline([
      output('skip', { name: 'Empty' }),
      output('error', { name: 'Empty', onEmpty: 'error' }),
      output('export', { name: 'Empty', onEmpty: 'export', with: 'document' }),
    ]),
    doc,
  )
  assert.deepEqual(
    plan.diagnostics.map(({ code, severity }) => [code, severity]),
    [
      ['EMPTY_LAYER', 'warning'],
      ['EMPTY_LAYER', 'error'],
    ],
  )
  assert.deepEqual(
    plan.targets.map(({ output }) => output.id),
    ['export'],
  )
  assert.deepEqual(plan.targets[0].area, rect(0, 0, 10, 10))
})

test('preparation that can change an empty group reaches renderer', () => {
  const doc = { width: 10, height: 10, children: [{ name: 'Empty', children: [] }] }
  const plan = planPipeline(
    pipeline([
      output('merge', { name: 'Empty', prepare: [{ merge: true }], with: 'document' }),
      output('convert', { name: 'Empty', prepare: [{ convertToSmartObject: true }], with: 'document' }),
    ]),
    doc,
  )
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(
    plan.targets.map(({ output }) => output.id),
    ['merge', 'convert'],
  )
})

test('slash inside layer name differs from a path separator', () => {
  const doc = {
    width: 10,
    height: 10,
    children: [
      { name: 'A/B', left: 1, top: 1, right: 2, bottom: 2 },
      { name: 'A', children: [{ name: 'B', left: 2, top: 2, right: 3, bottom: 3 }] },
    ],
  }
  const plan = planPipeline(
    pipeline([output('path', { name: undefined, path: 'A/B' }), output('name', { name: 'A/B' })]),
    doc,
  )
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(
    plan.targets.map(({ layer }) => layer.indices),
    [[0, 0], [1]],
  )
})

test('optional selector rejects an existing layer with wrong type', () => {
  const plan = planPipeline(
    pipeline([output('wrong', { name: 'Green', type: 'smartObject', required: false })]),
    psd,
  )
  assert.deepEqual(
    plan.diagnostics.map(({ code }) => code),
    ['TYPE_MISMATCH'],
  )
})

test('marker interpolation replaces literally, including replacement tokens', () => {
  const doc = {
    width: 20,
    height: 20,
    children: [
      { name: '$&', left: 1, top: 1, right: 2, bottom: 2 },
      { name: 'mark_$&', left: 3, top: 4, right: 8, bottom: 10 },
    ],
  }
  const plan = planPipeline(pipeline([output('value', { name: '$&', with: { name: 'mark_{name}' } })]), doc)
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(plan.targets[0].area, rect(3, 4, 5, 6))
  assert.deepEqual(plan.targets[0].marker.indices, [0])
})

test('many children resolve interpolated markers with one indexed lookup per document', () => {
  let nameReads = 0
  const monitored = (name, extra = {}) => {
    const layer = { ...extra }
    Object.defineProperty(layer, 'name', {
      get() {
        nameReads++
        return name
      },
      enumerable: true,
    })
    return layer
  }
  const children = Array.from({ length: 400 }, (_, i) =>
    monitored('Icon_' + i, { left: 0, top: 0, right: 1, bottom: 1 }),
  )
  const markers = children.map((_, i) =>
    monitored('mark_Icon_' + i, { left: i, top: 0, right: i + 1, bottom: 1 }),
  )
  const doc = { width: 500, height: 10, children: [...markers, { name: 'Root', children }] }
  const plan = planPipeline(
    pipeline([
      output('batch', {
        name: 'Root',
        each: { mode: 'children' },
        with: { name: 'mark_{name}' },
      }),
    ]),
    doc,
  )
  assert.deepEqual(plan.diagnostics, [])
  assert.equal(plan.targets.length, 400)
  assert.deepEqual(plan.targets[399].area, rect(0, 0, 1, 1))
  assert.ok(nameReads < 7000, 'Repeated full-tree name scans')
})

test('optional prepare skips absent selector and retains subsequent action', () => {
  const plan = planPipeline(
    pipeline([
      output('green', {
        prepare: [{ hide: { name: 'Missing', required: false } }, { show: { name: 'Marker' } }],
      }),
    ]),
    psd,
  )
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(plan.targets[0].prepare, [{ show: { indices: [2], id: 103 } }])
})

test('each traverses descendants and skips hidden group descendants', () => {
  const doc = {
    width: 10,
    height: 10,
    children: [
      {
        name: 'Root',
        children: [
          {
            name: 'Hidden',
            hidden: true,
            children: [{ name: 'Icon_2', left: 1, top: 1, right: 2, bottom: 2 }],
          },
          { name: 'Visible', children: [{ name: 'Icon_1', left: 1, top: 1, right: 2, bottom: 2 }] },
        ],
      },
    ],
  }
  const plan = planPipeline(
    pipeline([
      output('all', { name: 'Root', each: { mode: 'descendants', match: 'Icon_*' } }),
      output('shown', { name: 'Root', each: { mode: 'leaves', visibleOnly: true, match: '/^Icon_\\d$/i' } }),
    ]),
    doc,
  )
  assert.deepEqual(plan.diagnostics, [])
  assert.deepEqual(
    plan.targets.map(({ output, name }) => [output.id, name]),
    [
      ['all', 'Icon_1'],
      ['all', 'Icon_2'],
      ['shown', 'Icon_1'],
    ],
  )
})
