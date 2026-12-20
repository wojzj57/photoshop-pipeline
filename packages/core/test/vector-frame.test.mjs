import test from 'node:test'
import assert from 'node:assert/strict'
import { readPsd, writePsdUint8Array } from 'ag-psd'
import { parsePipeline, planPipeline } from '../dist/index.js'
import {
  CANVAS, FRAME, SAVED, UNIT, RAW_READ, encode, decode, step,
  knots, path, origination, corners, shapeBoundingBox, solid,
  markerLayer, targetLayer, vectorPsd, roundTrip, markerOf,
  VECTOR_YAML, MARKER_YAML, RECT_YAML, INSIDE_YAML, EACH_YAML,
  withMarker,
} from './helpers/vector-frame.mjs'

const area = (x, y, width, height) => ({ x, y, width, height })
const plan = (yaml, psd) => planPipeline(parsePipeline(yaml), psd)
const vectorPlan = (psd, output = VECTOR_YAML) => plan(output, psd)
const errors = (result) => result.diagnostics.filter((d) => d.severity === 'error')

/** Independent encoder: recover the 8.24 integer ag-psd stored for one point. */
const fixed = (v, size) => Math.round(v / step(size))

test('vectorRect is a strict single-key union, old with values keep their meaning', () => {
  const base = { id: 'test', outputs: [{ id: 'a', name: '图标', file: 'a.png', with: { vectorRect: { name: '框_图标' } } }] }
  assert.deepEqual(parsePipeline(JSON.stringify(base)).outputs[0].with, { vectorRect: { name: '框_图标' } })
  for (const invalid of [
    { with: { vectorRect: {} } },
    { with: { vectorRect: { name: 'a', path: 'b' } } },
    { with: { vectorRect: { name: 'a' }, x: 1, y: 2, width: 3, height: 4 } },
    { with: { vectorRect: { name: 'a' }, other: true } },
    { with: { vectorRect: 'x' } },
    { with: { vectorRect: { name: 'a', visible: 'yes' } } },
  ])
    assert.throws(() => parsePipeline(JSON.stringify({ ...base, outputs: [{ ...base.outputs[0], ...invalid }] })))
  for (const old of [undefined, 'bounds', 'document', 'smartObjectCanvas', { x: 1, y: 2, width: 3, height: 4 }, '框_图标', { name: '框_图标' }]) {
    const parsed = parsePipeline(JSON.stringify({ ...base, outputs: [{ ...base.outputs[0], with: old }] }))
    assert.equal(typeof parsed.outputs[0].with === 'object' && 'vectorRect' in parsed.outputs[0].with, false)
  }
  assert.equal(parsePipeline('id: x\noutputs: [{id: a, name: 图标, with: vectorRect, file: a.png}]').outputs[0].with, 'vectorRect')
})

test('real PSD round-trip: visibility, fixed point, stroke, original geometry and saved pixels', () => {
  const { bytes, psd } = roundTrip()
  const marker = markerOf(psd)
  const parent = psd.children.find((l) => l.name === '辅助')
  assert.equal(parent.hidden, true, 'parent group stays hidden')
  assert.equal(marker.hidden, true, 'marker stays hidden')
  assert.equal(marker.vectorMask.invert, false)
  assert.equal(marker.vectorMask.disable, false)
  assert.equal(marker.vectorMask.fillStartsWithAllPixels, false)
  assert.equal(marker.vectorMask.paths[0].open, false)
  assert.equal(marker.vectorStroke.strokeEnabled, true)
  assert.equal(marker.vectorStroke.lineWidth.value, 1)
  assert.deepEqual(marker.vectorFill, { type: 'color', color: { r: 200, g: 30, b: 40 } })
  assert.deepEqual([marker.left, marker.top, marker.right, marker.bottom],
    [SAVED.x, SAVED.y, SAVED.x + SAVED.width, SAVED.y + SAVED.height])
  const xs = new Set()
  const ys = new Set()
  for (const knot of marker.vectorMask.paths[0].knots) {
    assert.equal(knot.points.length, 6)
    for (let i = 0; i < 6; i += 2) {
      assert.equal(knot.points[i], knot.points[0])
      assert.equal(knot.points[i + 1], knot.points[1])
    }
    xs.add(knot.points[0])
    ys.add(knot.points[1])
  }
  for (const x of xs) assert.equal(x, decode(fixed(x, CANVAS.width), CANVAS.width))
  for (const y of ys) assert.equal(y, decode(fixed(y, CANVAS.height), CANVAS.height))
  // 176 and 234 both truncate under 8.24; 234.00003 encodes as the next integer.
  assert.equal(encode(FRAME.left, CANVAS.width), 4921316)
  assert.equal(encode(FRAME.right, CANVAS.width), 6543114)
  assert.equal(decode(6543115, CANVAS.width), 234.00002717971802)
  const item = marker.vectorOrigination.keyDescriptorList[0]
  assert.equal(item.keyOriginType, 1)
  assert.deepEqual(item.keyOriginShapeBoundingBox, shapeBoundingBox())
  assert.deepEqual(item.keyOriginBoxCorners, corners())
  for (const channel of marker.rawData.channels) {
    assert.ok(channel.data.length > 0, 'RLE-compressed raw channel exists')
    assert.ok(channel.data.some((byte) => byte !== 0), 'real pixels were written and not cropped')
  }
  assert.equal(readPsd(bytes, RAW_READ).width, CANVAS.width)
})

test('same marker, three frames: 58 vector, 58 explicit rect, 60 ordinary marker', () => {
  const { psd } = roundTrip()
  const results = [VECTOR_YAML, RECT_YAML, MARKER_YAML].map((yaml) => plan(yaml, psd))
  assert.deepEqual(results.map((r) => errors(r)), [[], [], []])
  assert.deepEqual(results.map((r) => r.targets[0].area),
    [area(176, 478, 58, 58), area(176, 478, 58, 58), area(175, 477, 60, 60)])
  assert.deepEqual(results.map((r) => r.targets[0].layer), Array(3).fill(results[0].targets[0].layer))
  assert.deepEqual(results[0].targets[0].marker, results[2].targets[0].marker)
  assert.equal(results[0].targets[0].source, 'layer')
  assert.equal(results[0].targets[0].inside.length, 0)
})

test('vector frame ignores the original description, stroke, effects, fill and saved pixels', () => {
  const { psd } = roundTrip()
  const marker = markerOf(psd)
  const baseline = vectorPlan(psd).targets[0].area
  const variants = [
    (l) => { delete l.vectorOrigination },
    (l) => { l.vectorStroke.strokeEnabled = false; l.vectorStroke.lineWidth.value = 25 },
    (l) => { l.effects = { dropShadow: [] } },
    (l) => { l.vectorFill.color = { r: 0, g: 0, b: 0 } },
    (l) => { delete l.imageData; delete l.canvas; delete l.rawData },
    (l) => { l.left -= 3; l.top -= 3; l.right += 3; l.bottom += 3 },
  ]
  for (const mutate of variants) {
    mutate(marker)
    assert.deepEqual(vectorPlan(psd).targets[0].area, baseline)
    assert.deepEqual(errors(vectorPlan(psd)), [])
  }
  // The ordinary branch still takes the saved pixel bounds.
  assert.deepEqual(plan(MARKER_YAML, psd).targets[0].area, area(172, 474, 66, 66))
})

test('same bytes with no original description can be written and read back', () => {
  const source = vectorPsd()
  delete source.children[0].children[0].children[0].vectorOrigination
  const { psd } = roundTrip(source)
  const marker = markerOf(psd)
  assert.equal(marker.vectorOrigination, undefined)
  assert.deepEqual(vectorPlan(psd).targets[0].area, area(176, 478, 58, 58))
})

test('no-host quality check: planPipeline and validate agree without a renderer', async () => {
  const { createPipeline } = await import('@photoshop-pipeline/runtime')
  const { bytes } = roundTrip()
  const psd = readPsd(bytes, { ...RAW_READ, skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true })
  const direct = plan(VECTOR_YAML, psd)
  const validated = await createPipeline(VECTOR_YAML).validate(psd)
  assert.deepEqual(errors(validated), [])
  assert.deepEqual(validated.targets[0].area, area(176, 478, 58, 58))
  assert.deepEqual(direct.targets[0].area, validated.targets[0].area)
  assert.equal(validated.status, 'succeeded')
  assert.deepEqual(validated.artifacts, [])
  // Preserve the raw channels and reread the same bytes for a later run.
  const raw = readPsd(bytes, RAW_READ)
  assert.equal(raw.children.length, psd.children.length)
  assert.ok(markerOf(raw).rawData.channels.every((c) => c.data?.length))
  assert.deepEqual(plan(VECTOR_YAML, raw).targets[0].area, validated.targets[0].area)
})

test('identity overlap: marker equal to target or inside its subtree refuses before geometry', () => {
  const source = vectorPsd()
  const marker = source.children[0].children[0].children[0]
  const group = source.children[1].children[0]
  // nest a valid shape marker inside the target's own group
  group.children.push({ ...markerLayer({ id: 799, name: '框_图标' }), id: 799 })
  source.children[0].children[0].children = []
  let psd = roundTrip(source).psd
  const groupYaml = VECTOR_YAML.replace('name: 图标', 'name: 素材组')
  let result = vectorPlan(psd, groupYaml)
  assert.deepEqual(result.targets, [])
  const diagnostic = errors(result)[0]
  assert.equal(diagnostic.code, 'VECTOR_FRAME_OVERLAP')
  assert.equal(diagnostic.outputId, 'icon')
  assert.equal(diagnostic.layerId, '799')
  assert.match(diagnostic.message, /inside|panel #/)
  assert.equal(diagnostic.path.includes('素材组'), true)
  // Target itself as the shape marker: still overlapping, no pixel bounds fallback.
  const self = vectorPsd()
  self.children[1].children[0].children[0] = markerLayer({ id: 702, name: '图标' })
  self.children[0].children[0].children = []
  psd = roundTrip(self).psd
  result = vectorPlan(psd, VECTOR_YAML.replace('框_图标', '图标'))
  assert.deepEqual(result.targets, [])
  assert.equal(errors(result)[0].code, 'VECTOR_FRAME_OVERLAP')
  const ordinary = plan(MARKER_YAML.replace('框_图标', '图标'), psd)
  assert.deepEqual(ordinary.targets[0].area, area(175, 477, 60, 60))
})

test('inside scopes the marker to the inner canvas; embedded namesakes stay independent', () => {
  const { psd } = roundTrip()
  const result = plan(INSIDE_YAML, psd)
  assert.deepEqual(errors(result), [])
  assert.deepEqual(result.targets[0].area, area(176, 478, 58, 58))
  assert.deepEqual(result.targets[0].marker, { indices: [0], id: 902 })
  assert.deepEqual(result.targets[0].inside, [{ indices: [0], id: 704 }])
  assert.deepEqual(result.targets[0].layer, { indices: [1], id: 901 })
  // The marker is looked up only in the entered instance; the outer shape is not visible there.
  const cross = plan(INSIDE_YAML.replace('vectorRect: { name: 框_图标 }', 'vectorRect: { path: 辅助/标记/框_图标 }'), psd)
  assert.deepEqual(errors(cross).map((d) => d.code), ['LAYER_NOT_FOUND'])
  assert.deepEqual(cross.diagnostics[0].selection.inside, [{ indices: [0], id: 704 }])
  const outer = plan(VECTOR_YAML, psd)
  assert.deepEqual(outer.targets[0].inside, [])
  assert.deepEqual(outer.targets[0].marker, { indices: [2, 0, 0], id: 701 })
})

test('each, literal interpolation, hidden duplicates and optional missing markers', () => {
  const { psd } = roundTrip()
  const each = plan(EACH_YAML, psd)
  assert.deepEqual(errors(each), [])
  assert.equal(each.targets.length, 1)
  assert.deepEqual(each.targets[0].area, area(176, 478, 58, 58))
  assert.equal(each.targets[0].name, '图标')
  assert.deepEqual(each.targets[0].marker, { indices: [2, 0, 0], id: 701 })
  // A hidden duplicate of the marker makes the #1 selector ambiguous.
  const duplicate = vectorPsd()
  duplicate.children[0].children[0].children.push(markerLayer({ id: 710, name: '框_图标' }))
  const ambiguous = plan(EACH_YAML, roundTrip(duplicate).psd)
  assert.deepEqual(errors(ambiguous).map((d) => d.code), ['AMBIGUOUS_LAYER'])
  assert.deepEqual(ambiguous.targets, [])
  // required: false only skips a truly absent marker.
  const optional = EACH_YAML.replace('name: "框_{name}"', 'name: "缺_{name}", required: false')
  const skipped = plan(optional, psd)
  assert.deepEqual(errors(skipped), [])
  assert.deepEqual(skipped.targets, [])
  const found = optional.replace('缺_{name}', '框_{name}')
  assert.equal(plan(found, psd).targets.length, 1)
  // An existing but geometrically invalid marker still reports an error.
  const invalid = withMarker((m) => { m.vectorMask.paths[0].open = true })
  assert.deepEqual(errors(plan(EACH_YAML.replace('name: "框_{name}"', 'name: "框_{name}", required: false'), invalid)).map((d) => d.code), ['VECTOR_FRAME_SHAPE'])
})

test('optional marker missing on an onEmpty-skipped target does not look up a frame', () => {
  const { psd } = roundTrip()
  const yaml = `id: optional-empty
outputs:
  - id: icon
    name: 图标
    with: { vectorRect: { name: 不存在, required: false } }
    file: icon.png
`
  const result = plan(yaml, psd)
  assert.deepEqual(errors(result), [])
  assert.deepEqual(result.targets, [])
})

test('old with values, prepare actions and empty targets remain unchanged', () => {
  const { psd } = roundTrip()
  const old = `id: old
outputs:
  - id: bounds
    name: 图标
    file: a.png
  - id: document
    name: 图标
    with: document
    file: b.png
  - id: rect
    name: 图标
    with: { x: 1, y: 2, width: 5, height: 6 }
    prepare: [{ hide: { name: 不存在, required: false } }]
    file: c.png
  - id: marker
    name: 图标
    with: { name: 框_图标 }
    file: d.png
`
  const result = plan(old, psd)
  assert.deepEqual(errors(result), [])
  assert.deepEqual(result.targets.map((t) => t.area), [
    area(180, 481, 2, 3), area(0, 0, 600, 600), area(1, 2, 5, 6), area(175, 477, 60, 60),
  ])
  assert.deepEqual(result.targets[2].prepare, [])
})
