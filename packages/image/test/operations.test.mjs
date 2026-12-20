import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyEdits, image, decodeImage, editSchema } from '../dist/index.js'

function sample(width, height, point) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (const [x, y, color] of point) data.set(color, (y * width + x) * 4)
  return { width, height, data }
}
const pixel = (r, x, y) => [...r.data.slice((y * r.width + x) * 4, (y * r.width + x + 1) * 4)]

test('crop, trim and padding preserve coordinates and source', async () => {
  const source = sample(6, 4, [
    [2, 1, [255, 0, 0, 255]],
    [3, 1, [0, 255, 0, 255]],
  ])
  const result = (
    await applyEdits(source, [{ trim: true }, { padding: { left: 1, right: 2, top: 2, bottom: 1 } }])
  )[0]
  assert.deepEqual([result.width, result.height], [5, 4])
  assert.deepEqual(pixel(result, 1, 2), [255, 0, 0, 255])
  assert.deepEqual(pixel(result, 2, 2), [0, 255, 0, 255])
  assert.deepEqual(pixel(source, 2, 1), [255, 0, 0, 255])
  const cut = (await applyEdits(source, [{ crop: { left: '50%', top: 1, right: 0, bottom: 0 } }]))[0]
  assert.deepEqual([cut.width, cut.height], [3, 3])
  assert.deepEqual(pixel(cut, 0, 0), [0, 255, 0, 255])
})

test('resize places image left and center on a transparent target', async () => {
  const source = sample(2, 1, [
    [0, 0, [255, 0, 0, 255]],
    [1, 0, [0, 255, 0, 255]],
  ])
  const result = (
    await applyEdits(source, [
      { resize: { width: 4, height: 4, fit: 'contain', position: { x: 'left', y: 'center' } } },
    ])
  )[0]
  assert.deepEqual([result.width, result.height], [4, 4])
  assert.equal(pixel(result, 0, 0)[3], 0)
  assert.equal(pixel(result, 0, 1)[3], 255)
  assert.equal(pixel(result, 3, 2)[3], 255)
  assert.equal(pixel(result, 0, 3)[3], 0)
})

test('contain and cover locate each axis independently', async () => {
  const source = sample(4, 2, [
    [0, 0, [10, 0, 0, 255]],
    [3, 0, [30, 0, 0, 255]],
  ])
  const [containedBottom] = await applyEdits(source, [
    { resize: { width: 6, height: 6, fit: 'contain', position: { x: 'right', y: 'bottom' } } },
  ])
  assert.deepEqual([containedBottom.width, containedBottom.height], [6, 6])
  assert.deepEqual(pixel(containedBottom, 0, 2), [0, 0, 0, 0])
  assert.deepEqual(pixel(containedBottom, 0, 3), [10, 0, 0, 255])
  const portrait = sample(2, 4, [[0, 0, [40, 0, 0, 255]]])
  const [containedRight] = await applyEdits(portrait, [
    { resize: { width: 6, height: 6, fit: 'contain', position: { x: 'right', y: 'top' } } },
  ])
  assert.equal(pixel(containedRight, 2, 0)[3], 0)
  assert.deepEqual(pixel(containedRight, 3, 0), [40, 0, 0, 255])
  const [coverLeft] = await applyEdits(source, [
    { resize: { width: 2, height: 2, fit: 'cover', position: { x: 'left', y: 'top' } } },
  ])
  const [coverRight] = await applyEdits(source, [
    { resize: { width: 2, height: 2, fit: 'cover', position: { x: 'right', y: 'bottom' } } },
  ])
  assert.deepEqual(pixel(coverLeft, 0, 0), [10, 0, 0, 255])
  assert.deepEqual(pixel(coverRight, 1, 0), [30, 0, 0, 255])
  const [coverTop] = await applyEdits(portrait, [
    { resize: { width: 2, height: 2, fit: 'cover', position: { y: 'top' } } },
  ])
  const [coverBottom] = await applyEdits(portrait, [
    { resize: { width: 2, height: 2, fit: 'cover', position: { y: 'bottom' } } },
  ])
  assert.deepEqual(pixel(coverTop, 0, 0), [40, 0, 0, 255])
  assert.equal(pixel(coverBottom, 0, 0)[3], 0)
})

test('inside and outside preserve aspect ratio, allow both scaling directions and omit padding', async () => {
  const source = sample(4, 2, [[0, 0, [20, 0, 0, 255]]])
  const scenarios = [
    [{ width: 8, height: 8, fit: 'inside' }, [8, 4]],
    [{ width: 2, height: 1, fit: 'inside' }, [2, 1]],
    [{ width: 8, height: 8, fit: 'outside' }, [16, 8]],
    [{ width: 2, height: 1, fit: 'outside' }, [2, 1]],
    [{ width: 1, fit: 'inside' }, [1, 1]],
    [{ height: 1, fit: 'outside' }, [2, 1]],
  ]
  for (const [resize, expected] of scenarios) {
    const [result] = await applyEdits(source, [{ resize }])
    assert.deepEqual([result.width, result.height], expected, JSON.stringify(resize))
  }
})

test('split produces tiles row major and rejects invalid crop', async () => {
  const source = sample(5, 3, [[4, 2, [12, 34, 56, 255]]])
  const tiles = await applyEdits(source, [{ split: { columns: 2, rows: 2 } }])
  assert.deepEqual(
    tiles.map(({ width, height }) => [width, height]),
    [
      [2, 1],
      [3, 1],
      [2, 2],
      [3, 2],
    ],
  )
  assert.deepEqual(pixel(tiles[3], 2, 1), [12, 34, 56, 255])
  await assert.rejects(
    () => applyEdits(source, [{ crop: { x: 5, y: 0, width: 1, height: 1 } }]),
    /Crop exceeds/,
  )
})

test('strict schema and fluent PNG roundtrip', async () => {
  assert.equal(editSchema.safeParse({ crop: { x: 0, y: 0, width: 1, height: 1 }, trim: true }).success, false)
  assert.equal(editSchema.safeParse({ resize: { width: 0 } }).success, false)
  for (const width of [0, -1, '0%', '0.0%'])
    assert.equal(editSchema.safeParse({ crop: { x: 0, y: 0, width, height: 1 } }).success, false)
  assert.equal(editSchema.safeParse({ crop: { x: 0, y: 0, width: '50%', height: '100%' } }).success, true)
  const source = sample(2, 2, [[0, 0, [255, 8, 4, 255]]])
  const bytes = await image(source).crop({ x: 0, y: 0, width: 1, height: 1 }).png()
  const decoded = await decodeImage(bytes)
  assert.deepEqual([decoded.width, decoded.height], [1, 1])
  assert.deepEqual(pixel(decoded, 0, 0), [255, 8, 4, 255])
})

test('rotation, flip, opacity and background retain explicit pixel order', async () => {
  const source = sample(2, 1, [
    [0, 0, [200, 40, 20, 255]],
    [1, 0, [10, 20, 30, 128]],
  ])
  const [rotated] = await applyEdits(source, [{ rotate: 90 }, { flip: 'vertical' }])
  assert.deepEqual([rotated.width, rotated.height], [1, 2])
  assert.deepEqual(pixel(rotated, 0, 0), [10, 20, 30, 128])
  const [composited] = await applyEdits(source, [
    { crop: { x: 1, y: 0, width: 1, height: 1 } },
    { opacity: 0.5 },
    { background: '#ffffff' },
  ])
  assert.equal(pixel(composited, 0, 0)[3], 255)
  assert.deepEqual(pixel(composited, 0, 0).slice(0, 3), [194, 196, 199])
})

test('split fans out subsequent operations and builder refuses ambiguous encoding', async () => {
  const source = sample(2, 1, [
    [0, 0, [1, 2, 3, 255]],
    [1, 0, [4, 5, 6, 255]],
  ])
  const pipeline = image(source).split({ columns: 2 }).padding(1)
  const outputs = await pipeline.raw()
  assert.equal(outputs.length, 2)
  assert.deepEqual(
    outputs.map((x) => [x.width, x.height]),
    [
      [3, 3],
      [3, 3],
    ],
  )
  assert.deepEqual(pixel(outputs[0], 1, 1), [1, 2, 3, 255])
  assert.deepEqual(pixel(outputs[1], 1, 1), [4, 5, 6, 255])
  await assert.rejects(() => pipeline.png(), /multiple outputs/)
})
