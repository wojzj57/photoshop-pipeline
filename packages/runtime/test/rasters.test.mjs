import test from 'node:test'
import assert from 'node:assert/strict'
import { placeRaster, assertRenderArea, UnsupportedRenderError } from '../dist/rasters.js'

const area = (x, y, width, height) => ({ x, y, width, height })
const pixels = (width, height) => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) data.set([x + 1, y + 10, 50, 255], (y * width + x) * 4)
  return { width, height, data }
}
const pixel = (r, x, y) => [...r.data.slice((y * r.width + x) * 4, (y * r.width + x + 1) * 4)]

test('places a layer within marker bounds and preserves transparent margins', () => {
  const input = pixels(3, 2)
  const result = placeRaster(input, area(5, 7, 3, 2), area(4, 6, 5, 4))
  assert.deepEqual([result.width, result.height], [5, 4])
  assert.deepEqual(pixel(result, 0, 0), [0, 0, 0, 0])
  assert.deepEqual(pixel(result, 1, 1), [1, 10, 50, 255])
  assert.deepEqual(pixel(result, 3, 2), [3, 11, 50, 255])
  assert.deepEqual(pixel(result, 4, 3), [0, 0, 0, 0])
  assert.deepEqual(input.data.slice(0, 4), new Uint8ClampedArray([1, 10, 50, 255]))
})

test('clips to an area intersecting only part of the source', () => {
  const result = placeRaster(pixels(3, 2), area(5, 7, 3, 2), area(7, 8, 3, 2))
  assert.deepEqual(pixel(result, 0, 0), [3, 11, 50, 255])
  assert.deepEqual(pixel(result, 1, 0), [0, 0, 0, 0])
  assert.deepEqual(pixel(result, 0, 1), [0, 0, 0, 0])
})

test('placement preserves row offsets near the safe integer limit', () => {
  const frame = area(Number.MAX_SAFE_INTEGER - 2, 0, 1, 5)
  const input = pixels(1, 5)
  assert.deepEqual(placeRaster(input, frame, frame), input)
})

test('rejects invalid frames and mismatched pixels', () => {
  assert.throws(() => assertRenderArea(area(0, 0, 50000, 50000)), UnsupportedRenderError)
  assert.throws(() => placeRaster(pixels(3, 3), area(0, 0, 2, 2), area(0, 0, 2, 2)), UnsupportedRenderError)
})
