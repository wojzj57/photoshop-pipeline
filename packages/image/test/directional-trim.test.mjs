import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyEdits, image, decodeImage, editSchema } from '../dist/index.js'
import { sample, expectRect, compareRaster, WIDTH, HEIGHT, EDGES, VISIBLE, TRANSPARENT_RGB } from './trim-fixture.mjs'

const edges = ['left', 'top', 'right', 'bottom']
const bounds = { left: 0, top: 0, right: WIDTH, bottom: HEIGHT }
const selection = (names) => Object.fromEntries(names.map((name) => [name, true]))
const expectedBounds = (names) => ({ ...bounds, ...Object.fromEntries(names.map((n) => [n, EDGES[n]])) })

test('a selected trim edge uses the independent alpha extremum; unselected edges keep the frame', async () => {
  const source = sample()
  const before = new Uint8ClampedArray(source.data)
  for (let mask = 1; mask < 16; mask++) {
    const names = edges.filter((_, i) => mask & (1 << i))
    const options = selection(names)
    const want = expectedBounds(names)
    const [result] = await applyEdits(source, [{ trim: options }])
    compareRaster(assert, result, expectRect(source, want.left, want.top, want.right, want.bottom))
    assert.notEqual(result.data.buffer, source.data.buffer, JSON.stringify(names))
    const [fluent] = await image(source).edit({ trim: options }).raw()
    compareRaster(assert, fluent, expectRect(source, want.left, want.top, want.right, want.bottom))
  }
  assert.deepEqual([...source.data], [...before], 'source must not be modified')
  for (const [names, size] of [
    [['left'], [8, 8]],
    [['top'], [10, 7]],
    [['right'], [7, 8]],
    [['bottom'], [10, 6]],
    [['right', 'bottom'], [7, 6]],
    [[], [10, 8]],
  ]) {
    const want = expectedBounds(names)
    const [result] = names.length ? await applyEdits(sample(), [{ trim: selection(names) }]) : await image(sample()).raw()
    assert.deepEqual([result.width, result.height], size, JSON.stringify(names))
    compareRaster(assert, result, expectRect(sample(), want.left, want.top, want.right, want.bottom))
  }
})

test('the fluent trim argument covers no-arg, true, explicit four edges and right/bottom', async () => {
  const source = sample()
  const full = expectRect(source, 2, 1, 7, 6)
  const cases = [
    [() => image(source).trim(), full],
    [() => image(source).trim(true), full],
    [() => image(source).trim({ left: true, top: true, right: true, bottom: true }), full],
    [() => image(source).trim({ right: true, bottom: true }), expectRect(source, 0, 0, 7, 6)],
    [() => image(source).edit({ trim: true }), full],
    [() => image(source).edit({ trim: { bottom: true, right: true } }), expectRect(source, 0, 0, 7, 6)],
  ]
  for (const [build, want] of cases) {
    const [result] = await build().raw()
    compareRaster(assert, result, want)
  }
  const bytes = await image(source).trim({ right: true, bottom: true }).png()
  const decoded = await decodeImage(bytes)
  compareRaster(assert, decoded, expectRect(source, 0, 0, 7, 6))
})

test('alpha 1 and transparent RGB are preserved; empty and single-pixel frames keep sizes', async () => {
  const source = sample()
  const [rb] = await applyEdits(source, [{ trim: { right: true, bottom: true } }])
  assert.deepEqual([...rb.data.subarray((1 * 7 + 6) * 4, (1 * 7 + 7) * 4)], VISIBLE[1][2])
  assert.deepEqual([...rb.data.subarray(4, 8)], TRANSPARENT_RGB[0][2])
  const blank = { width: WIDTH, height: HEIGHT, data: new Uint8ClampedArray(WIDTH * HEIGHT * 4) }
  for (const options of [true, { right: true, bottom: true }, { left: true, top: true, right: true, bottom: true }]) {
    const [result] = await applyEdits(blank, [{ trim: options }])
    assert.deepEqual([result.width, result.height], [10, 8])
    assert.deepEqual([...result.data], [...blank.data])
    assert.notEqual(result.data.buffer, blank.data.buffer)
  }
  for (const [x, y, size] of [
    [0, 0, [1, 1]],
    [9, 7, [10, 8]],
  ]) {
    const single = { width: 10, height: 8, data: new Uint8ClampedArray(10 * 8 * 4) }
    single.data.set([9, 8, 7, 1], (y * 10 + x) * 4)
    const [result] = await applyEdits(single, [{ trim: { right: true, bottom: true } }])
    assert.deepEqual([result.width, result.height], size)
    compareRaster(assert, result, expectRect(single, 0, 0, x ? 10 : 1, y ? 8 : 1))
  }
})

test('trim is rejected for false, empty objects, false edges, unknown keys and mixed steps', async () => {
  const invalid = [
    { trim: false },
    { trim: null },
    { trim: {} },
    { trim: { right: false } },
    { trim: { left: true, right: false } },
    { trim: { right: true, center: true } },
    { trim: { right: 1 } },
    { trim: { right: 'true' } },
    { trim: true, crop: { left: 1 } },
    { trim: { right: true }, opacity: 1 },
  ]
  for (const value of invalid) {
    assert.equal(editSchema.safeParse(value).success, false, JSON.stringify(value))
    await assert.rejects(() => applyEdits(sample(), [value]), /.*/, JSON.stringify(value))
    await assert.rejects(() => image(sample()).edit(value).raw(), /.*/, JSON.stringify(value))
  }
  assert.equal(editSchema.safeParse({ trim: true }).success, true)
  assert.equal(editSchema.safeParse({ trim: { bottom: true } }).success, true)
})

test('an explicitly undefined edge is rejected by every image entry', async () => {
  // Pass objects directly: JSON.stringify would drop the `undefined` field.
  const invalid = [
    { trim: { right: true, bottom: undefined } },
    { trim: { left: undefined, top: true } },
    { trim: { bottom: undefined } },
    { trim: { right: true, left: undefined, top: undefined } },
  ]
  for (const value of invalid) {
    const label = Object.keys(value.trim).join('+') + ':' + Object.keys(value.trim).filter((k) => value.trim[k] === undefined).join(',')
    assert.equal(Object.hasOwn(value.trim, 'bottom') || Object.hasOwn(value.trim, 'left') || Object.hasOwn(value.trim, 'top'), true)
    assert.equal(editSchema.safeParse(value).success, false, label)
    await assert.rejects(() => applyEdits(sample(), [value]), /.*/, label)
    await assert.rejects(() => image(sample()).edit(value).raw(), /.*/, label)
    await assert.rejects(() => image(sample()).trim(value.trim).raw(), /.*/, label)
  }
  const ok = { trim: { right: true, bottom: true } }
  assert.equal(editSchema.safeParse(ok).success, true)
  const [result] = await applyEdits(sample(), [ok])
  assert.deepEqual([result.width, result.height], [7, 6])
})

test('order with background, split and repeated trims uses the current input bounds', async () => {
  const source = sample()
  const bg = '#ffffff'
  const before = await applyEdits(source, [{ background: bg }, { trim: { right: true, bottom: true } }])
  assert.deepEqual([before[0].width, before[0].height], [10, 8])
  const after = await applyEdits(source, [{ trim: { right: true, bottom: true } }, { background: bg }])
  assert.deepEqual([after[0].width, after[0].height], [7, 6])
  const trimThenSplit = await applyEdits(source, [
    { trim: { right: true, bottom: true } },
    { split: { columns: 2 } },
  ])
  assert.deepEqual(trimThenSplit.map((r) => [r.width, r.height]), [[3, 6], [4, 6]])
  const splitThenTrim = await applyEdits(source, [
    { split: { columns: 2 } },
    { trim: { right: true, bottom: true } },
  ])
  assert.deepEqual(splitThenTrim.map((r) => [r.width, r.height]), [[4, 6], [2, 2]])
  await assert.rejects(
    () => applyEdits(source, [{ trim: { right: true, bottom: true } }, { split: { columns: 8 } }]),
    /Split exceeds/,
  )
  const repeated = await applyEdits(source, [{ trim: { right: true, bottom: true } }, { trim: true }])
  compareRaster(assert, repeated[0], expectRect(source, 2, 1, 7, 6))
})
