// Shared, hand-specified sample for directional trim checks.
// 10x8 frame with three visible points and two transparent-RGB points.
export const WIDTH = 10
export const HEIGHT = 8
export const VISIBLE = [
  [2, 2, [211, 17, 33, 255]],
  [6, 1, [19, 97, 233, 1]],
  [3, 5, [71, 149, 13, 128]],
]
export const TRANSPARENT_RGB = [
  [1, 0, [123, 45, 67, 0]],
  [9, 7, [200, 100, 50, 0]],
]
export const EDGES = { left: 2, top: 1, right: 7, bottom: 6 }

export function sample() {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4)
  for (const [x, y, rgba] of [...VISIBLE, ...TRANSPARENT_RGB])
    data.set(rgba, (y * WIDTH + x) * 4)
  return { width: WIDTH, height: HEIGHT, data }
}

/** Copy [left,right) x [top,bottom) from a source raster, computed by hand. */
export function expectRect(source, left, top, right, bottom) {
  const width = right - left
  const height = bottom - top
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++)
    data.set(
      source.data.subarray(((top + y) * source.width + left) * 4, ((top + y) * source.width + right) * 4),
      y * width * 4,
    )
  return { width, height, data }
}

export function compareRaster(assertModule, actual, expected) {
  assertModule.deepEqual([actual.width, actual.height], [expected.width, expected.height])
  assertModule.deepEqual([...actual.data], [...expected.data])
}
