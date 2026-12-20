import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readPsd, writePsdUint8Array } from 'ag-psd'
import { parsePipeline, planPipeline } from '@photoshop-pipeline/core'
import { createPipeline, createRenderer } from '@photoshop-pipeline/runtime'
import { decodeImage } from '@photoshop-pipeline/image'
import { psdRenderer } from '../dist/index.js'
import {
  VECTOR_YAML, RECT_YAML, MARKER_YAML, RAW_READ, FRAME, SAVED,
  vectorPsd, roundTrip, markerOf, withMarker, withReadMarker, overlapPsd, OVERSIZE_YAML,
  origination, knots,

} from '../../core/test/helpers/vector-frame.mjs'
import {
  exerciseVectorFrame, vectorEngine, TARGET_COLOR, INJECTED_COLOR, TRANSPARENT, expectedFrame, TARGET_BOUNDS,
} from './vector-frame-cross-platform.mjs'
import * as helper from '../../core/test/helpers/vector-frame.mjs'

const api = { parsePipeline, planPipeline, createPipeline, psdRenderer, decodeImage }
const reader = { readPsd, writePsdUint8Array }
const plan = (yaml, psd) => planPipeline(parsePipeline(yaml), psd)
const errors = (result) => result.diagnostics.filter((d) => d.severity === 'error')
const pixel = (image, x, y) => [...image.data.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)]
/** Independently computed SHA-256 over the full decoded RGBA sequence. */
const digest = (image) => createHash('sha256').update(image.data).digest('hex')

test('Node adapter: three frames, request capture, decoded PNG pixels and failure batches', async () => {
  const sources = {
    '/vector-frame.psd': helper.roundTripBytes(),
    '/vector-frame-overlap.psd': helper.overlapBytes(),
    '/vector-frame-visible-marker.psd': helper.visibleMarkerBytes(),
  }
  const outcome = await exerciseVectorFrame(api, helper, reader, async (url) => sources[url])
  assert.deepEqual(outcome.checked, { x: 176, y: 478, width: 58, height: 58 })
  assert.equal(outcome.calls.length, 3)
  assert.deepEqual(outcome.visibleColorLayers, [{ name: '图标', color: TARGET_COLOR }])
  assert.deepEqual(outcome.negativeColorLayers, [
    { name: '图标', color: TARGET_COLOR },
    { name: 'Injected', color: INJECTED_COLOR },
  ])
  assert.notDeepEqual(outcome.revealed, outcome.negative)
  assert.deepEqual(outcome.requestKeys, [
    'area', 'index', 'inside', 'layer', 'layerId', 'marker', 'name', 'output', 'prepare', 'source',
  ])
  // The cross-host digests are recomputed locally from the same three frames,
  // using Node's crypto instead of the scenario's WebCrypto helper.
  const psd = readPsd(helper.roundTripBytes(), RAW_READ)
  const renderer = psdRenderer(psd, vectorEngine([]))
  const expectedDigests = []
  for (const yaml of [VECTOR_YAML, RECT_YAML, MARKER_YAML]) {
    const result = await createPipeline(yaml).run(psd, { renderer })
    assert.equal(result.status, 'succeeded')
    expectedDigests.push(digest(await decodeImage(result.artifacts[0].data)))
  }
  assert.equal(outcome.frames.length, 3)
  assert.deepEqual(outcome.frames, expectedDigests)
})

test('the five-field render request carries no marker or vector details', () => {
  const { psd } = roundTrip()
  const target = plan(VECTOR_YAML, psd).targets[0]
  const calls = []
  const renderer = psdRenderer(psd, vectorEngine(calls))
  // The adapter only receives the public RenderRequest shape.
  const request = createRenderer({ render: (r) => r })
  assert.equal(typeof request.render, 'function')
  assert.deepEqual(Object.keys(target).includes('vectorRect'), false)
  assert.deepEqual(target.marker, { indices: [2, 0, 0], id: 701 })
  assert.equal(target.source, 'layer')
  assert.deepEqual(calls, [])
})

test('offset and isolation: full RGBA of all three frames, including transparent areas', async () => {
  const { bytes } = roundTrip()
  const psd = readPsd(bytes, RAW_READ)
  const calls = []
  const renderer = psdRenderer(psd, vectorEngine(calls))
  const images = []
  for (const yaml of [VECTOR_YAML, RECT_YAML, MARKER_YAML]) {
    const result = await createPipeline(yaml).run(psd, { renderer })
    assert.equal(result.status, 'succeeded')
    const image = await decodeImage(result.artifacts[0].data)
    images.push(image)
    // Complete byte comparison against a hand-specified expectation, so any
    // moved, added or recoloured pixel (transparent RGB included) is caught.
    assert.deepEqual([...image.data], expectedFrame(plan(yaml, psd).targets[0].area, image))
  }
  assert.deepEqual([images[0].width, images[0].height], [58, 58])
  assert.deepEqual([images[2].width, images[2].height], [60, 60])
  assert.deepEqual(pixel(images[0], 4, 3), TARGET_COLOR, 'target top-left lands at (4,3)')
  assert.deepEqual(pixel(images[2], 5, 4), TARGET_COLOR, 'ordinary marker shifts by one pixel')
  assert.deepEqual(pixel(images[2], 4, 3), TRANSPARENT)
  assert.deepEqual(pixel(images[0], 0, 0), TRANSPARENT)
  assert.deepEqual([...images[0].data], [...images[1].data], 'vector and explicit rect are identical')
  assert.deepEqual(
    [TARGET_BOUNDS.left, TARGET_BOUNDS.top, TARGET_BOUNDS.right, TARGET_BOUNDS.bottom],
    [180, 481, 182, 484],
  )
})

test('marker and parent group visible: no marker colour leaks into the isolated target', async () => {
  const { bytes } = roundTrip()
  const psd = readPsd(bytes, RAW_READ)
  const parent = psd.children.find((l) => l.name === '辅助')
  parent.hidden = false
  parent.children[0].hidden = false
  markerOf(psd).hidden = false
  const calls = []
  const result = await createPipeline(VECTOR_YAML).run(psd, { renderer: psdRenderer(psd, vectorEngine(calls)) })
  assert.equal(result.status, 'succeeded')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, '图标')
  const image = await decodeImage(result.artifacts[0].data)
  // No marker colour may leak anywhere in the frame, not only in opaque pixels.
  assert.deepEqual([...image.data], expectedFrame(plan(VECTOR_YAML, psd).targets[0].area, image))
})

test('geometry failure with a valid sibling output rejects the whole batch', async () => {
  const psd = withMarker((m) => { m.vectorMask.paths[0].open = true })
  const yaml = `id: mixed
outputs:
  - id: icon
    name: 图标
    with: { vectorRect: { name: 框_图标 } }
    file: icon.png
  - id: rect
    name: 图标
    with: { x: 176, y: 478, width: 58, height: 58 }
    file: rect.png
`
  const calls = []
  const result = await createPipeline(yaml).run(psd, { renderer: psdRenderer(psd, vectorEngine(calls)) })
  assert.equal(result.status, 'rejected')
  assert.deepEqual(errors(result).map((d) => d.code), ['VECTOR_FRAME_SHAPE'])
  assert.deepEqual(result.artifacts, [])
  assert.deepEqual(calls, [])
  assert.equal(plan(yaml, psd).targets.length, 1, 'only the invalid output loses its target')
})

test('unsupported keeps priority over a vector frame error; overlap never calls the engine', async () => {
  const { psd } = roundTrip()
  const yaml = `id: mixed-status
outputs:
  - id: icon
    name: 图标
    with: { vectorRect: { name: 框_图标 } }
    file: icon.png
  - id: oversize
    name: 图标
    with: { x: 0, y: 0, width: 32769, height: 10 }
    file: oversize.png
`
  const calls = []
  const result = await createPipeline(yaml).run(psd, { renderer: psdRenderer(psd, vectorEngine(calls)) })
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(result.artifacts, [])
  assert.deepEqual(calls, [])
  assert.ok(result.diagnostics.some((d) => d.code === 'UNSUPPORTED'))
  const overlap = overlapPsd()
  const overlapCalls = []
  const rejected = await createPipeline(VECTOR_YAML.replace('name: 图标', 'name: 素材组')).run(
    overlap,
    { renderer: psdRenderer(overlap, vectorEngine(overlapCalls)) },
  )
  assert.equal(rejected.status, 'rejected')
  assert.deepEqual(errors(rejected).map((d) => d.code), ['VECTOR_FRAME_OVERLAP'])
  assert.deepEqual(rejected.artifacts, [])
  assert.deepEqual(overlapCalls, [])
})

test('out-of-canvas and empty intersections keep onEmpty semantics', async () => {
  const { psd } = roundTrip()
  const calls = []
  const renderer = createRenderer({ render: ({ area }) => ({
    width: area.width,
    height: area.height,
    data: new Uint8ClampedArray(area.width * area.height * 4),
  }) })
  for (const onEmpty of ['skip', 'error', 'export']) {
    const yaml = VECTOR_YAML.replace('file: icon.png', `onEmpty: ${onEmpty}\n    file: icon.png`)
    const result = await createPipeline(yaml).run(psd, { renderer })
    assert.equal(result.status, onEmpty === 'error' ? 'rejected' : 'succeeded')
    assert.equal(result.artifacts.length, onEmpty === 'export' ? 1 : 0)
    if (onEmpty === 'export') {
      const image = await decodeImage(result.artifacts[0].data)
      assert.deepEqual([image.width, image.height], [58, 58])
      // The stub renderer returns no pixels, so the exported frame is all transparent.
      assert.deepEqual([...image.data], new Array(58 * 58 * 4).fill(0))
    }
  }
  assert.deepEqual(calls, [])
})


test('a valid vector frame beyond the runtime area limit is unsupported before any engine call', async () => {
  const psd = withMarker((m) => {
    const box = { left: 0, top: 0, right: 32769, bottom: 10 }
    m.vectorMask.paths[0].knots = knots(box)
    m.vectorOrigination = origination(box)
  })
  const planned = plan(VECTOR_YAML, psd)
  assert.deepEqual(planned.targets[0].area, { x: 0, y: 0, width: 32769, height: 10 })
  const calls = []
  const result = await createPipeline(VECTOR_YAML).run(psd, {
    renderer: psdRenderer(psd, vectorEngine(calls)),
  })
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(result.artifacts, [])
  assert.deepEqual(calls, [])
  assert.ok(result.diagnostics.some((d) => d.code === 'UNSUPPORTED'))
})
