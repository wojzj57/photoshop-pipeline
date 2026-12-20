export interface Raster {
  readonly width: number
  readonly height: number
  readonly data: Uint8ClampedArray
}

export function validDimensions(width: number, height: number): boolean {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width >= 1 &&
    height >= 1 &&
    width <= 32768 &&
    height <= 32768 &&
    width * height <= 100_000_000
  )
}

export function isRaster(input: Raster): boolean {
  return (
    validDimensions(input.width, input.height) &&
    input.data instanceof Uint8ClampedArray &&
    input.data.length === input.width * input.height * 4
  )
}

export function assertRaster(input: Raster): void {
  if (!isRaster(input)) throw new RangeError('Invalid RGBA image dimensions or data length')
}

export function cloneRaster(input: Raster): Raster {
  assertRaster(input)
  return { width: input.width, height: input.height, data: new Uint8ClampedArray(input.data) }
}

export function raster(width: number, height: number): Raster {
  if (!validDimensions(width, height)) throw new RangeError('Invalid output dimensions')
  return { width, height, data: new Uint8ClampedArray(width * height * 4) }
}
