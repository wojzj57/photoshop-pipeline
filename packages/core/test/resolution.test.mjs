import test from 'node:test'
import assert from 'node:assert/strict'
import { readPsd, writePsdUint8Array } from 'ag-psd'
import { parsePipeline, planPipeline } from '../dist/index.js'
import { createFixture, createEmbeddedFixture, createFlatFixture } from '../../ag-psd/test/fixture.mjs'
import { psdWithResolution, resolutionResource, resourceBytesFromPsd, solid } from './helpers/resolution.mjs'

const source = (bytes) =>
  readPsd(bytes, { useRawData: true, skipCompositeImageData: true, skipThumbnail: true })
const pipeline = (outputs) => ({ id: 'resolution', outputs })
const output = (id, extra = {}) => ({ id, name: 'Green', file: id + '.png', ...extra })
const on = (extra = {}) => output('on', { preservePngResolution: true, ...extra })
const codes = (plan) => plan.diagnostics.map((d) => [d.code, d.severity])
const resolution = (x, y) => ({ x: { value: x, unit: 'PPI' }, y: { value: y, unit: 'PPI' } })
const doc = (res, extra = {}) => ({
  width: 12,
  height: 10,
  children: [{ id: 104, name: 'Green', left: 8, top: 2, right: 10, bottom: 5, ...extra }],
  ...(res !== undefined ? { imageResources: { resolutionInfo: res } } : {}),
})
const info = (x, y, extra = {}) => ({
  horizontalResolution: x,
  verticalResolution: y,
  horizontalResolutionUnit: 'PPI',
  verticalResolutionUnit: 'PPCM',
  widthUnit: 'Inches',
  heightUnit: 'Centimeters',
  ...extra,
})

test('the flag only applies to outputs that request it, with strict parsing', () => {
  assert.deepEqual(parsePipeline('id: x\noutputs: [{id: a, name: G, file: a.png, preservePngResolution: true}]').outputs[0].preservePngResolution, true)
  assert.equal(parsePipeline('id: x\noutputs: [{id: a, name: G, file: a.png}]').outputs[0].preservePngResolution, undefined)
  for (const bad of [{ preservePngResolution: 'true' }, { preservePngResolution: 1 }])
    assert.throws(() => parsePipeline(JSON.stringify({ id: 'x', outputs: [{ id: 'a', name: 'G', file: 'a.png', ...bad }] })))
  // Only variants, no sibling file, so the rejection must come from the variant field.
  assert.throws(
    () => parsePipeline('id: x\noutputs: [{id: a, name: G, variants: [{file: a.png, preservePngResolution: true}]}]'),
    (error) => {
      const issues = error?.issues ?? []
      assert.ok(issues.length > 0, 'zod issues')
      assert.ok(issues.every((i) => i.keys?.includes('preservePngResolution') && JSON.stringify(i.path).includes('variants')), JSON.stringify(issues))
      return true
    },
  )
  assert.throws(() => parsePipeline('id: x\npreservePngResolution: true\noutputs: [{id: a, name: G, file: a.png}]'))
  // Old YAML and explicit false never read resolution information.
  const psd = doc(undefined)
  for (const extra of [{}, { preservePngResolution: false }]) {
    const plan = planPipeline(pipeline([output('off', { ...extra })]), psd)
    assert.deepEqual(codes(plan), [])
    assert.equal(plan.targets[0].sourceResolution, undefined)
  }
  // A purely non-PNG output skips the source check even when enabled.
  for (const file of ['a.webp', 'a.jpg', 'a.jpeg', 'A.PNG']) {
    const plan = planPipeline(pipeline([on({ file, variants: undefined })]), psd)
    assert.deepEqual(codes(plan), file === 'A.PNG' ? [['PNG_RESOLUTION_MISSING', 'warning']] : [])
  }
  const mixed = planPipeline(pipeline([on({ file: undefined, variants: [{ file: 'a.WEBP' }, { file: 'b.PnG' }] })]), psd)
  assert.deepEqual(codes(mixed), [['PNG_RESOLUTION_MISSING', 'warning']])
})

test('PSD 1005 raw bytes reach the plan as PPI despite display-unit flags', () => {
  const bytes = psdWithResolution(300, 300, { xUnit: 1, yUnit: 2 })
  const psd = source(bytes)
  assert.equal(psd.imageResources.resolutionInfo.horizontalResolutionUnit, 'PPI')
  assert.equal(psd.imageResources.resolutionInfo.verticalResolutionUnit, 'PPCM')
  const plan = planPipeline(pipeline([on({ with: 'document' })]), {
    ...psd,
    children: [{ name: 'Green', left: 0, top: 0, right: 1, bottom: 1 }],
  })
  assert.deepEqual(codes(plan), [])
  assert.deepEqual(plan.targets[0].sourceResolution, resolution(300, 300))
  // Fixed resource bytes are checked independently of ag-psd's writer.
  const resource = resolutionResource(300, 300, 1, 2)
  assert.equal(new DataView(resource.buffer).getUint32(0), 300 * 65536)
  assert.equal(new DataView(resource.buffer).getUint32(8), 300 * 65536)
  assert.deepEqual([...resource.subarray(4, 8)], [0, 1, 0, 1])
  assert.deepEqual([...resource.subarray(12, 16)], [0, 2, 0, 1])
  // The bytes actually fed to the reader are a legal RGB PSD with those exact 16 resource bytes.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assert.deepEqual([...bytes.subarray(0, 4)], [56, 66, 80, 83])
  assert.equal(view.getUint16(4), 1, 'PSD version')
  assert.equal(view.getUint16(12), 3, 'RGB channel count')
  assert.equal(view.getUint16(22), 8, '8 bits per channel')
  assert.equal(view.getUint16(24), 3, 'RGB colour mode')
  assert.equal(psd.colorMode, 3)
  assert.equal(psd.bitsPerChannel, 8)
  assert.deepEqual([...resourceBytesFromPsd(bytes)], [...resource], 'actual resource 1005 payload')
  assert.equal(view.getUint32(30), 12 + 16, 'image resource section length: 12-byte header plus 16-byte payload')
})


test('display flags, asymmetric axes and two-axis densities are copied without conversion', () => {
  for (const [x, y, flags] of [
    [72, 72, {}],
    [300, 300, {}],
    [72, 144, {}],
    [300, 300, { horizontalResolutionUnit: 'PPCM', verticalResolutionUnit: 'PPI' }],
    [72, 144, { widthUnit: 'Centimeters', heightUnit: 'Points' }],
  ]) {
    const plan = planPipeline(pipeline([on()]), doc(info(x, y, flags)))
    assert.deepEqual(codes(plan), [])
    assert.deepEqual(plan.targets[0].sourceResolution, resolution(x, y))
  }
})

test('missing sources warn once per target; invalid values reject and retain the target', () => {
  const missing = [
    doc(undefined),
    { ...doc(info(72, 72)), imageResources: {} },
  ]
  for (const psd of missing) {
    const plan = planPipeline(pipeline([on(), on({ id: 'second', file: 'second.png' })]), psd)
    assert.deepEqual(codes(plan), [
      ['PNG_RESOLUTION_MISSING', 'warning'],
      ['PNG_RESOLUTION_MISSING', 'warning'],
    ])
    assert.equal(plan.targets.length, 2)
    assert.ok(plan.targets.every((t) => t.sourceResolution === undefined))
    assert.ok(plan.diagnostics.every((d) => d.code !== 'PNG_RESOLUTION_INVALID'))
  }
  const flawed = [
    [null, 'null'],
    [{}, 'empty resource'],
    [info(0, 72), 'x'],
    [info(72, -1), 'y'],
    [info(72, NaN), 'y'],
    [info(72, Infinity), 'y'],
    [info(72, '300'), 'y'],
    [info(0.004 * 2.54, 30, { horizontalResolutionUnit: 'PPCM' }), 'x'],
    [info(21474836.48 * 2.54, 30, { horizontalResolutionUnit: 'PPCM' }), 'x'],
    [{ horizontalResolution: 72 }, 'y'],
    [{ verticalResolution: 72 }, 'x'],
  ]
  for (const [res, label] of flawed) {
    const plan = planPipeline(pipeline([on()]), doc(res))
    assert.deepEqual(codes(plan), [['PNG_RESOLUTION_INVALID', 'error']], label)
    assert.equal(plan.targets.length, 1, 'target and frame retained for validRenderArea')
    assert.equal(plan.targets[0].sourceResolution, undefined)
    assert.equal(plan.diagnostics[0].outputId, 'on')
    assert.equal(plan.diagnostics[0].layerId, '104')
  }
})

test('double errors keep unsupported precedence; inside failures add no resolution diagnostic', () => {
  const psd = doc(info(0, 72))
  const plan = planPipeline(
    pipeline([on({ with: { x: 0, y: 0, width: 32769, height: 1 }, name: 'A' })]),
    { ...psd, children: [{ id: 104, name: 'A', left: 0, top: 0, right: 32769, bottom: 1 }] },
  )
  // The oversized-frame UNSUPPORTED is added by runtime's validRenderArea preflight.
  assert.deepEqual(codes(plan), [['PNG_RESOLUTION_INVALID', 'error']])
  assert.equal(plan.targets.length, 1)
  const inner = source(createEmbeddedFixture().bytes)
  const cases = [
    [{ inside: { name: 'Absent', required: false } }, [], 'skip'],
    [{ inside: { name: 'Absent' } }, ['LAYER_NOT_FOUND'], 'required'],
    [{ inside: { name: 'Cyan' }, inside2: true }, ['INVALID_INSIDE'], 'ordinary layer'],
    [
      { inside: { name: 'Smart' }, inside3: true },
      ['UNSUPPORTED'],
      'unavailable contents',
    ],
  ]
  for (const [extra, expected, label] of cases) {
    // A plain (non-smart-object) layer inside the root produces INVALID_INSIDE.
    const document = extra.inside3
      ? {
          width: 8,
          height: 7,
          children: [
            // A smart object whose linked file is absent: enter() cannot reach an inner document.
            { name: 'Smart', left: 0, top: 0, right: 2, bottom: 2, placedLayer: { id: '20953ddb-9391-11ec-b4f1-c15674f50bc4' } },
          ],
        }
      : extra.inside2
      ? {
          width: 8,
          height: 7,
          children: [
            { name: 'Cyan', left: 0, top: 0, right: 2, bottom: 2, imageData: solid(2, 2, [1, 2, 3, 255]) },
            { name: 'Smart', left: 0, top: 0, right: 2, bottom: 2, placedLayer: { id: '20953ddb-9391-11ec-b4f1-c15674f50bc4' } },
          ],
        }
      : inner
    const { inside2, inside3, ...rest } = extra
    const result = planPipeline(pipeline([on({ ...rest, file: 'a.png' })]), document)
    assert.deepEqual(result.diagnostics.map((d) => d.code), expected, label)
    if (inside3) {
      assert.deepEqual(result.targets, [], 'no target and no resolution diagnostic')
      assert.equal(result.diagnostics[0].code, 'UNSUPPORTED')
      assert.match(result.diagnostics[0].message, /contents unavailable/)
    }
  }
})

test('source isolation follows the selected document and never falls back', () => {
  const root = writePsdUint8Array({
    width: 12,
    height: 10,
    imageResources: { resolutionInfo: info(72, 72) },
    linkedFiles: [],
    children: [],
  })
  const psd = source(root)
  assert.deepEqual(planPipeline(pipeline([on({ name: 'Green' })]), psd).targets, [])
  // Root 72, inner 300, deeper 72x144: enter and take the original canvas.
  const innerId = '20953ddb-9391-11ec-b4f1-c15674f50bc4'
  const deeperId = '872ba370-befe-4d8f-8b14-4d62a798eaf9'
  const deeper = writePsdUint8Array({
    width: 4,
    height: 3,
    imageResources: { resolutionInfo: info(72, 144) },
    children: [{ name: 'Deep', left: 0, top: 0, right: 1, bottom: 1, imageData: solid(1, 1, [7, 8, 9, 255]) }],
  })
  const inner = writePsdUint8Array({
    width: 6,
    height: 5,
    imageResources: { resolutionInfo: info(300, 300) },
    linkedFiles: [{ id: deeperId, name: 'deep.psb', data: deeper }],
    children: [
      { name: 'Mid', left: 0, top: 0, right: 2, bottom: 2, imageData: solid(2, 2, [4, 5, 6, 255]), placedLayer: { id: deeperId, type: 'raster', width: 2, height: 2, transform:[0, 0, 2, 0, 2, 2, 0, 2] } },
      { name: 'Inner', left: 0, top: 0, right: 2, bottom: 2, imageData: solid(2, 2, [4, 5, 6, 255]) },
    ],
  })
  const outer = source(
    writePsdUint8Array({
      width: 12,
      height: 10,
      imageResources: { resolutionInfo: info(72, 72) },
      linkedFiles: [{ id: innerId, name: 'inner.psb', data: inner }],
      children: [
        {
          name: 'Outer',
          left: 0,
          top: 0,
          right: 4,
          bottom: 3,
          imageData: solid(4, 3, [1, 2, 3, 255]),
          placedLayer: { id: innerId, type: 'raster', width: 4, height: 3, transform: [0, 0, 4, 0, 4, 3, 0, 3] },
        },
      ],
    }),
  )
  const placed = planPipeline(pipeline([on({ name: 'Outer' })]), outer)
  assert.deepEqual(placed.targets[0].sourceResolution, resolution(72, 72))
  const entered = planPipeline(pipeline([on({ name: 'Inner', inside: { name: 'Outer' } })]), outer)
  assert.deepEqual(entered.targets[0].sourceResolution, resolution(300, 300))
  const canvas = planPipeline(
    pipeline([on({ name: 'Outer', type: 'smartObject', with: 'smartObjectCanvas' })]),
    outer,
  )
  assert.deepEqual(canvas.targets[0].sourceResolution, resolution(300, 300))
  const deep = planPipeline(
    pipeline([on({ name: 'Deep', inside: [{ name: 'Outer' }, { name: 'Mid' }] })]),
    outer,
  )
  assert.deepEqual(deep.targets[0].sourceResolution, resolution(72, 144))
  // Independent targets and a later run must not leak densities.
  const both = planPipeline(pipeline([on({ name: 'Outer' }), on({ id: 'second', name: 'Inner', inside: { name: 'Outer' }, file: 'b.png' })]), outer)
  assert.deepEqual(both.targets.map((t) => t.sourceResolution), [resolution(72, 72), resolution(300, 300)])
  assert.deepEqual(planPipeline(pipeline([on({ name: 'Outer' })]), outer).targets[0].sourceResolution, resolution(72, 72))
  // Embedded PNG/JPEG bitmap canvases provide no PSD resolution.
  const bitmap = writePsdUint8Array({
    width: 8,
    height: 8,
    imageResources: { resolutionInfo: info(72, 72) },
    linkedFiles: [{ id: '872ba370-befe-4d8f-8b14-4d62a798eaf8', name: 'a.png', data: Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 16, 73, 68, 65, 84, 120, 1, 1, 5, 0, 250, 255, 0, 1, 2, 3, 255, 1, 20, 1, 6, 81, 154, 59, 109, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130) }],
    children: [{ name: 'Bmp', left: 0, top: 0, right: 1, bottom: 1, placedLayer: { id: '872ba370-befe-4d8f-8b14-4d62a798eaf8', type: 'raster', width: 1, height: 1, transform: [0, 0, 1, 0, 1, 1, 0, 1] } }],
  })
  const bit = planPipeline(
    pipeline([on({ name: 'Bmp', type: 'smartObject', with: 'smartObjectCanvas' })]),
    source(bitmap),
  )
  assert.deepEqual(codes(bit), [['PNG_RESOLUTION_MISSING', 'warning']])
  assert.equal(bit.targets[0].sourceResolution, undefined)
})

test('the real fixture and flat composite document keep their own semantics', () => {
  const real = source(createFixture().bytes)
  const plan = planPipeline(pipeline([on()]), real)
  assert.deepEqual(codes(plan), [['PNG_RESOLUTION_MISSING', 'warning']])
  const flat = source(createFlatFixture().bytes)
  const flatPlan = planPipeline(
    pipeline([on({ name: 'Flat', type: 'smartObject', with: 'smartObjectCanvas', onEmpty: 'export' })]),
    flat,
  )
  assert.deepEqual(codes(flatPlan), [['PNG_RESOLUTION_MISSING', 'warning']])
  assert.equal(flatPlan.targets[0].area.width, 1)
})

test('invalid resources report the reason, every affected axis and one diagnostic per target', () => {
  const cases = [
    [null, /null/, /x, y/],
    [{}, /x density must be a finite positive number with a PPI or PPCM unit; y density must be a finite positive number with a PPI or PPCM unit/, /x density/],
    [info(0, -1), /x density must be a finite positive number with a PPI or PPCM unit; y density must be a finite positive number with a PPI or PPCM unit/, /x density/],
    [{ horizontalResolution: 72 }, /y density must be a finite positive number with a PPI or PPCM unit/, /y density/],
    [{ verticalResolution: 144 }, /x density must be a finite positive number with a PPI or PPCM unit/, /x density/],
    [info(72, 'bad'), /y density must be a finite positive number with a PPI or PPCM unit/, /y density/],
    [info(0.01, 0.01), /x pixels per metre is out of PNG range: 0\.3937007874015748; y pixels per metre is out of PNG range/, /x pixels/],
    [info(0, 0.01), /x density must be a finite positive number with a PPI or PPCM unit; y pixels per metre is out of PNG range/, /x density/],
  ]
  for (const [res, reason, axis] of cases) {
    const plan = planPipeline(pipeline([on()]), doc(res))
    assert.equal(plan.diagnostics.length, 1, JSON.stringify(res))
    assert.deepEqual(codes(plan), [['PNG_RESOLUTION_INVALID', 'error']])
    const diagnostic = plan.diagnostics[0]
    assert.match(diagnostic.message, reason)
    assert.match(diagnostic.message, axis)
    assert.match(diagnostic.message, / at 0 \(Green\)$/, 'inside/target index chain and layer name')
    assert.equal(diagnostic.outputId, 'on')
    assert.equal(diagnostic.layerId, '104')
    assert.equal(plan.targets[0].sourceResolution, undefined)
  }
  assert.match(
    densityMessage(doc(null)),
    /null/,
  )
  function densityMessage(document) {
    return planPipeline(pipeline([on()]), document).diagnostics[0].message
  }
})
