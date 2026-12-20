import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePipeline, planPipeline } from '../dist/index.js'
globalThis.vectorFrameCore = { parsePipeline, planPipeline }
import {
  CANVAS, FRAME, UNIT, CANVAS as SIZE, encode, decode, step,
  knots, path, origination, corners, shapeBoundingBox,
  markerLayer, vectorPsd, roundTrip, markerOf, VECTOR_YAML,
  withMarker, withReadMarker, vectorIssue,
} from './helpers/vector-frame.mjs'

const area = (x, y, width, height) => ({ x, y, width, height })
const plan = (yaml, psd) => planPipeline(parsePipeline(yaml), psd)
const issues = (result) => result.diagnostics.filter((d) => d.severity === 'error')

/** Expect the first diagnostic to be a complete, located vector frame failure. */
function expectIssue(psd, code, message, yaml = VECTOR_YAML) {
  const { result, issue } = vectorIssue(psd, yaml)
  assert.deepEqual(result.targets, [])
  assert.deepEqual(issues(result).map((d) => d.code), [code])
  assert.equal(issue.severity, 'error')
  assert.equal(issue.outputId, 'icon')
  assert.equal(issue.layerId, '701')
  assert.equal(issue.path, '辅助/标记/框_图标')
  assert.match(issue.message, message)
  assert.match(issue.message, /inside \[/)
  assert.match(issue.message, /panel #/)
  assert.match(issue.message, /marker 辅助/)
  return issue
}

/** A valid geometry mutation with an integer expected frame. */
function expectFrame(psd, expected, yaml = VECTOR_YAML) {
  const result = plan(yaml, psd)
  assert.deepEqual(issues(result), [])
  assert.equal(result.targets.length, 1)
  assert.deepEqual(result.targets[0].area, expected)
  assert.deepEqual(result.targets[0].marker, { indices: [2, 0, 0], id: 701 })
}

test('non-square document quantizes each axis independently', () => {
  // 400 x 700: the same integer coordinates encode with different steps.
  const doc = vectorPsd({ width: 400, height: 700 })
  const psd = roundTrip(doc).psd
  const m = markerOf(psd)
  assert.equal(m.vectorMask.paths[0].knots[0].points[0], decode(encode(176, 400), 400))
  assert.equal(m.vectorMask.paths[0].knots[0].points[1], decode(encode(478, 700), 700))
  expectFrame(psd, area(176, 478, 58, 58))
  expectFrame(withMarker((m) => {
    m.vectorMask.paths[0].knots = knots({ left: -240, top: -300, right: -182, bottom: -242 })
    m.vectorOrigination = origination({ left: -240, top: -300, right: -182, bottom: -242 })
  }, { width: 400, height: 700 }), area(-240, -300, 58, 58))
})

test('any starting knot and winding direction describe the same rectangle', () => {
  const psd = withMarker((m) => { m.vectorMask.paths[0].knots.reverse() })
  expectFrame(psd, area(176, 478, 58, 58))
  const rotated = withMarker((m) => {
    const k = m.vectorMask.paths[0].knots
    m.vectorMask.paths[0].knots = [k[2], k[3], k[0], k[1]]
  })
  expectFrame(rotated, area(176, 478, 58, 58))
})

test('truncation and nearest rounding encodings both restore integer edges', () => {
  const q = step(600)
  // ag-psd truncates all four here; 234/536 also satisfy the nearest-rounding rule.
  assert.equal(Math.round(176 / q), 4921317)
  assert.equal(Math.trunc(176 / q), 4921316)
  assert.equal(Math.round(478 / q), 13365849)
  assert.equal(Math.trunc(478 / q), 13365848)
  assert.equal(Math.trunc(234 / q), 6543114)
  assert.equal(Math.trunc(536 / q), 14987646)
  const { psd } = roundTrip()
  const m = markerOf(psd)
  const x = new Set(m.vectorMask.paths[0].knots.map((k) => Math.round(k.points[0] / q)))
  const y = new Set(m.vectorMask.paths[0].knots.map((k) => Math.round(k.points[1] / q)))
  assert.deepEqual([...x], [4921316, 6543114])
  assert.deepEqual([...y], [13365848, 14987646])
  expectFrame(psd, area(176, 478, 58, 58))
  // A neighbouring encoding is one step away but cannot be accepted.
  const neighbour = withMarker((m) => {
    const k = m.vectorMask.paths[0].knots
    for (const index of [1, 2])
      for (let i = 0; i < 6; i += 2) k[index].points[i] = decode(6543115, 600)
    delete m.vectorOrigination
  })
  expectIssue(neighbour, 'VECTOR_FRAME_FRACTIONAL', /right/)
  // The nearest-rounded encoding of 176 (one step above truncation) is also admissible.
  expectFrame(withReadMarker((m) => {
    const k = m.vectorMask.paths[0].knots
    for (const index of [0, 3])
      for (let i = 0; i < 6; i += 2) k[index].points[i] = decode(Math.round(176 / q), 600)
  }), area(176, 478, 58, 58))
})

test('whole-frame 0.5 shift and single-edge 0.25 shift are rejected without rounding', () => {
  const q = step(600)
  const shifted = withMarker((m) => {
    m.vectorMask.paths[0].knots = knots({ left: 176.5, top: 478.5, right: 234.5, bottom: 536.5 })
    delete m.vectorOrigination
  })
  expectIssue(shifted, 'VECTOR_FRAME_FRACTIONAL', /176\.499/)
  const quarter = withMarker((m) => {
    m.vectorMask.paths[0].knots = knots({ left: 176, top: 478, right: 234.25, bottom: 536 })
    delete m.vectorOrigination
  })
  expectIssue(quarter, 'VECTOR_FRAME_FRACTIONAL', /234\.249/)
  assert.ok(0.5 > q, 'the 600px axis can distinguish a quarter pixel')
})

test('fixed-point counterexamples: 234.00003 and its negative mirror', () => {
  const q = step(600)
  const next = decode(6543115, 600) // 234.00002717971802
  assert.equal(Math.round(next / q), 6543115)
  for (const box of [
    { left: 176, top: 478, right: next, bottom: 536 },
    { left: -234, top: -536, right: -176, bottom: -478 },
  ]) {
    const psd = withMarker((m) => {
      m.vectorMask.paths[0].knots = knots(box)
      // Keep integer original edges +/-234 to expose the origin conflict.
      m.vectorOrigination = origination(FRAME)
    })
    expectIssue(psd, 'VECTOR_FRAME_ORIGIN', /right|left/)
  }
  // Mirror: right -176 <-> left -234 encodes as -6543115.
  const mirror = withMarker((m) => {
    m.vectorMask.paths[0].knots = knots({ left: -next, top: -536, right: -176, bottom: -478 })
    m.vectorOrigination = origination({ left: -234, top: -536, right: -176, bottom: -478 })
  })
  const m = markerOf(mirror).vectorMask.paths[0].knots
    .flatMap((k) => k.points.filter((_, i) => i % 2 === 0))
  assert.equal(m.includes(decode(-6543115, 600)), true)
  expectIssue(mirror, 'VECTOR_FRAME_ORIGIN', /left/)
  // Without the original description, the same encodings are fractional.
  for (const [box, message] of [
    [{ left: 176, top: 478, right: next, bottom: 536 }, /right/],
    [{ left: -next, top: -536, right: -176, bottom: -478 }, /left/],
  ]) {
    const psd = withMarker((m) => {
      m.vectorMask.paths[0].knots = knots(box)
      delete m.vectorOrigination
    })
    expectIssue(psd, 'VECTOR_FRAME_FRACTIONAL', message)
  }
})

test('fractional original edges are refused even when the path encodes an integer', () => {
  // The path still encodes 176 exactly; the original edge is a genuine fraction.
  const psd = withReadMarker((m) => {
    delete m.vectorOrigination.keyDescriptorList[0].keyOriginBoxCorners
    m.vectorOrigination.keyDescriptorList[0].keyOriginShapeBoundingBox.left = UNIT(176.00001)
  })
  expectIssue(psd, 'VECTOR_FRAME_FRACTIONAL', /176\.00001/)
  const right = withReadMarker((m) => {
    delete m.vectorOrigination.keyDescriptorList[0].keyOriginBoxCorners
    m.vectorOrigination.keyDescriptorList[0].keyOriginShapeBoundingBox.right = UNIT(234.00001)
  })
  expectIssue(right, 'VECTOR_FRAME_FRACTIONAL', /234\.00001/)
  // A fractional original edge that cannot encode the path is an origin conflict.
  const conflict = withMarker((m) => {
    m.vectorOrigination.keyDescriptorList[0].keyOriginShapeBoundingBox.left = UNIT(175.5)
    delete m.vectorOrigination.keyDescriptorList[0].keyOriginBoxCorners
  })
  expectIssue(conflict, 'VECTOR_FRAME_ORIGIN', /175\.5/)
})

test('a closed four-knot refold path is rejected instead of framing its bounding box', () => {
  // 0,0 -> 4,0 -> 0,0 -> 0,4 -> close: a zero-area L, not four rectangle corners.
  const psd = withMarker((m) => {
    m.vectorMask.paths[0].knots = knots({ left: 176, top: 478, right: 234, bottom: 536 })
      .filter((_, i) => i !== 2)
    m.vectorMask.paths[0].knots.splice(2, 0, knots({ left: 176, top: 478, right: 234, bottom: 536 })[0])
  })
  expectIssue(psd, 'VECTOR_FRAME_SHAPE', /4 distinct corners|alternate|corner of the axis-aligned rectangle/)
  // Any starting knot of the same refold sequence must fail too.
  const rotated = withMarker((m) => {
    const k = knots({ left: 176, top: 478, right: 234, bottom: 536 })
    m.vectorMask.paths[0].knots = [k[1], k[0], k[3], k[0]]
  })
  expectIssue(rotated, 'VECTOR_FRAME_SHAPE', /4 distinct corners|alternate|corner of the axis-aligned rectangle/)
})

test('vectorRect scope failures point into the nested selector', () => {
  const missing = VECTOR_YAML.replace('vectorRect: { name: 框_图标 }', 'vectorRect: { name: 框_图标, within: { name: MissingGroup } }')
  const result = plan(missing, roundTrip().psd)
  assert.deepEqual(result.targets, [])
  assert.deepEqual(issues(result).map((d) => d.code), ['LAYER_NOT_FOUND'])
  assert.equal(result.diagnostics[0].selection.at, 'outputs[0].with.vectorRect.within')
  // A resolvable nested within keeps the frame, and the ordinary with path is unchanged.
  assert.deepEqual(plan(VECTOR_YAML.replace('vectorRect: { name: 框_图标 }', 'vectorRect: { name: 框_图标, within: { name: 标记 } }'), roundTrip().psd).targets[0].area,
    area(176, 478, 58, 58))
  const ordinary = plan(VECTOR_YAML.replace('with:\n      vectorRect: { name: 框_图标 }', 'with: { name: 框_图标, within: { name: MissingGroup } }'), roundTrip().psd)
  assert.equal(ordinary.diagnostics[0].selection.at, 'outputs[0].with.within')
})

test('shape, mask and path failures report VECTOR_FRAME_MISSING or VECTOR_FRAME_SHAPE', () => {
  const saved = [
    [(m) => { delete m.vectorMask }, 'VECTOR_FRAME_MISSING', /missing vectorMask/],
    [(m) => { m.vectorMask.paths = [] }, 'VECTOR_FRAME_MISSING', /no paths/],
    [(m) => { delete m.vectorFill }, 'VECTOR_FRAME_SHAPE', /vectorFill/],
    [(m) => { m.vectorMask.paths[0].open = true }, 'VECTOR_FRAME_SHAPE', /open/],
    [(m) => { m.vectorMask.invert = true }, 'VECTOR_FRAME_SHAPE', /inverted/],
    [(m) => { m.vectorMask.disable = true }, 'VECTOR_FRAME_SHAPE', /enabled/],
    [(m) => { m.vectorMask.notLink = true }, 'VECTOR_FRAME_SHAPE', /linked/],
    [(m) => { m.vectorMask.fillStartsWithAllPixels = true }, 'VECTOR_FRAME_SHAPE', /fillStartsWithAllPixels/],
    [(m) => { m.vectorMask.paths.push(path()) }, 'VECTOR_FRAME_SHAPE', /exactly one subpath/],
    [(m) => { m.vectorMask.paths[0].operation = 'subtract' }, 'VECTOR_FRAME_SHAPE', /combine/],
    [(m) => { m.vectorMask.paths[0].knots[0].points[0] = 174 }, 'VECTOR_FRAME_SHAPE', /control points/],
    [(m) => { m.vectorMask.paths[0].knots[0].points[0] = 180; m.vectorMask.paths[0].knots[0].points[2] = 180; m.vectorMask.paths[0].knots[0].points[4] = 180 }, 'VECTOR_FRAME_SHAPE', /exactly one axis/],
    [(m) => { m.vectorMask.paths[0].knots = m.vectorMask.paths[0].knots.slice(0, 3) }, 'VECTOR_FRAME_SHAPE', /4 knots/],
  ]
  for (const [mutate, code, message] of saved)
    expectIssue(withMarker(mutate), code, message)
  // A pixel layer with only a vector mask is not a shape.
  const pixel = withMarker((m) => { delete m.vectorFill })
  expectIssue(pixel, 'VECTOR_FRAME_SHAPE', /vectorFill/)
  // No path but a valid original box cannot substitute for the path.
  expectIssue(withMarker((m) => { m.vectorMask = { paths: [] } }), 'VECTOR_FRAME_MISSING', /no paths/)
})

test('original description failures report VECTOR_FRAME_ORIGIN', () => {
  const saved = [
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyShapeInvalidated = true }, /keyShapeInvalidated/],
    [(m) => { m.vectorOrigination.keyDescriptorList.push({ keyOriginType: 1 }) }, /exactly 1 item/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyOriginType = 2 }, /keyOriginType/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyOriginShapeBoundingBox.left.units = 'Points' }, /units/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyOriginShapeBoundingBox.left.value = 300 }, /increase/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyOriginShapeBoundingBox.left.value = 170 }, /left/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyOriginBoxCorners[0].x = 170 }, /corner/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].transform = [1, 0, 0, 1, 2, 3] }, /transform/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyOriginRRectRadii = {
      topRight: UNIT(2), topLeft: UNIT(2), bottomLeft: UNIT(2), bottomRight: UNIT(2),
    } }, /keyOriginRRectRadii/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyOriginPolySides = 6 }, /keyOriginPolySides/],
  ]
  for (const [mutate, message] of saved)
    expectIssue(withMarker(mutate), 'VECTOR_FRAME_ORIGIN', message)
  // A plain rectangle's four zero Pixels radii are legal origination evidence.
  expectFrame(withMarker((m) => {
    m.vectorOrigination.keyDescriptorList[0].keyOriginRRectRadii = {
      topRight: UNIT(0), topLeft: UNIT(0), bottomLeft: UNIT(0), bottomRight: UNIT(0),
    }
  }), area(176, 478, 58, 58))
  // Non-zero or malformed radii still disqualify the description.
  for (const radii of [
    { topRight: UNIT(2), topLeft: UNIT(0), bottomLeft: UNIT(0), bottomRight: UNIT(0) },
    { topRight: UNIT(0), topLeft: UNIT(0), bottomLeft: UNIT(0) },
    { topRight: { units: 'Points', value: 0 }, topLeft: UNIT(0), bottomLeft: UNIT(0), bottomRight: UNIT(0) },
    { topRight: UNIT(NaN), topLeft: UNIT(0), bottomLeft: UNIT(0), bottomRight: UNIT(0) },
  ])
    expectIssue(withReadMarker((m) => {
      m.vectorOrigination.keyDescriptorList[0].keyOriginRRectRadii = radii
    }), 'VECTOR_FRAME_ORIGIN', /keyOriginRRectRadii/)
  // Identity transform is accepted.
  expectFrame(withMarker((m) => { m.vectorOrigination.keyDescriptorList[0].transform = [1, 0, 0, 1, 0, 0] }), area(176, 478, 58, 58))
})

test('#10: a sparse transform is not a dense finite identity matrix', () => {
  // `Array.prototype.every` skips holes. An in-memory descriptor can hold a
  // sparse array, so each of the six positions must be checked explicitly.
  for (const transform of [
    [1, 0, 0, 1, , 0],
    [1, 0, 0, 1, 0, ,],
    [, 0, 0, 1, 0, 0],
    [1, 0, 0, 1, NaN, 0],
    [1, 0, 0, 1, Infinity, 0],
    [1, 0, 0, 1, undefined, 0],
  ]) {
    const psd = withReadMarker((m) => {
      m.vectorOrigination.keyDescriptorList[0].transform = transform
    })
    const stored = markerOf(psd).vectorOrigination.keyDescriptorList[0].transform
    assert.equal(stored.length, 6, 'the counterexample reaches the geometry check')
    const issue = expectIssue(psd, 'VECTOR_FRAME_ORIGIN', /transform must be exactly \[1,0,0,1,0,0\]/)
    assert.match(issue.message, /inside \[/)
    assert.equal(psd.children[0].hidden, true, 'the fixture marker stays hidden')
  }
  // Positive control: the dense finite identity is still accepted, and a
  // dense non-identity is still refused with the same diagnostic code.
  expectFrame(withReadMarker((m) => {
    m.vectorOrigination.keyDescriptorList[0].transform = [1, 0, 0, 1, 0, 0]
  }), area(176, 478, 58, 58))
  expectIssue(withReadMarker((m) => {
    m.vectorOrigination.keyDescriptorList[0].transform = [1, 0, 0, 1, 2, 3]
  }), 'VECTOR_FRAME_ORIGIN', /transform/)
})

test('#10: a sparse transform rejects before any engine call or artifact', async () => {
  const { createPipeline, createRenderer } = await import('../../runtime/dist/index.js')
  const psd = withReadMarker((m) => {
    m.vectorOrigination.keyDescriptorList[0].transform = [1, 0, 0, 1, , 0]
  })
  const calls = []
  const renderer = createRenderer({
    render(request) {
      calls.push(request)
      return { width: request.area.width, height: request.area.height, data: new Uint8ClampedArray(request.area.width * request.area.height * 4) }
    },
  })
  const checked = await createPipeline(VECTOR_YAML).validate(psd)
  assert.equal(checked.status, 'rejected')
  assert.deepEqual(checked.targets, [])
  assert.deepEqual(checked.diagnostics.map((d) => d.code), ['VECTOR_FRAME_ORIGIN'])
  const run = await createPipeline(VECTOR_YAML).run(psd, { renderer })
  assert.equal(run.status, 'rejected')
  assert.deepEqual(run.artifacts, [])
  assert.equal(calls.length, 0, 'no target renders when the origin description is invalid')
})

test('in-memory anomalies that the writer cannot round-trip', () => {
  const read = [
    [(m) => { m.vectorMask.paths[0].knots[0].points[0] = NaN }, 'VECTOR_FRAME_SHAPE', /finite/],
    [(m) => { m.vectorMask.paths[0].knots[0].points[0] = Infinity }, 'VECTOR_FRAME_SHAPE', /finite/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyOriginBoxCorners = corners().slice(0, 3) }, 'VECTOR_FRAME_ORIGIN', /4 points/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyOriginBoxCorners.push({ x: 1, y: 2 }) }, 'VECTOR_FRAME_ORIGIN', /4 points/],
    [(m) => { delete m.vectorOrigination.keyDescriptorList[0].keyOriginShapeBoundingBox.right }, 'VECTOR_FRAME_ORIGIN', /right is missing/],
    [(m) => { for (const j of [0, 3]) for (let i = 0; i < 6; i += 2) m.vectorMask.paths[0].knots[j].points[i] = 176.00001; delete m.vectorOrigination }, 'VECTOR_FRAME_FRACTIONAL', /176\.00001/],
    [(m) => { m.vectorOrigination.keyDescriptorList[0].keyOriginShapeBoundingBox.right = UNIT(234.00001); delete m.vectorOrigination.keyDescriptorList[0].keyOriginBoxCorners }, 'VECTOR_FRAME_FRACTIONAL', /234\.00001/],
  ]
  for (const [mutate, code, message] of read)
    expectIssue(withReadMarker(mutate), code, message)
})

test('out-of-canvas and runtime limits keep their original frame coordinates', () => {
  expectFrame(withMarker((m) => {
    m.vectorMask.paths[0].knots = knots({ left: -3, top: -4, right: 5, bottom: 6 })
    m.vectorOrigination = origination({ left: -3, top: -4, right: 5, bottom: 6 })
  }), area(-3, -4, 8, 10))
  expectFrame(withMarker((m) => {
    m.vectorMask.paths[0].knots = knots({ left: 590, top: 590, right: 605, bottom: 610 })
    m.vectorOrigination = origination({ left: 590, top: 590, right: 605, bottom: 610 })
  }), area(590, 590, 15, 20))
  const read = withReadMarker((m) => {
    m.vectorOrigination.keyDescriptorList[0].keyOriginShapeBoundingBox.right = UNIT(176 + 32769)
    delete m.vectorOrigination.keyDescriptorList[0].keyOriginBoxCorners
  })
  const { result, issue } = vectorIssue(read)
  assert.equal(issue.code, 'VECTOR_FRAME_ORIGIN')
  assert.deepEqual(result.targets, [])
  // A valid vector frame beyond a single-side limit stays a frame until runtime preflight.
  const huge = withMarker((m) => {
    const box = { left: 0, top: 0, right: 32769, bottom: 10 }
    m.vectorMask.paths[0].knots = knots(box)
    m.vectorOrigination = origination(box)
  })
  const planned = plan(VECTOR_YAML, huge)
  assert.deepEqual(planned.targets[0].area, area(0, 0, 32769, 10))
  assert.deepEqual(issues(planned), [])
})
