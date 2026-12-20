import type { Rect } from '@photoshop-pipeline/core'
import { isRaster, validDimensions, type Raster } from '@photoshop-pipeline/image'

export class UnsupportedRenderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedRenderError'
  }
}

export function validRenderArea(area: Rect): boolean {
  return (
    validDimensions(area.width, area.height) &&
    Number.isSafeInteger(area.x) &&
    Number.isSafeInteger(area.y) &&
    Number.isSafeInteger(area.x + area.width) &&
    Number.isSafeInteger(area.y + area.height)
  )
}

export function assertRenderArea(area: Rect): void {
  if (!validRenderArea(area)) throw new UnsupportedRenderError('Invalid or oversized render area')
}

/** Place a raster with a known origin into a new frame, padding the intersection with transparency. */
export function placeRaster(pixels: Raster, bounds: Rect, area: Rect): Raster {
  assertRenderArea(area)
  assertRenderArea(bounds)
  if (!isRaster(pixels) || pixels.width !== bounds.width || pixels.height !== bounds.height)
    throw new UnsupportedRenderError('Layer pixels have a different size from layer bounds')

  const out = new Uint8ClampedArray(area.width * area.height * 4)
  const left = Math.max(area.x, bounds.x)
  const top = Math.max(area.y, bounds.y)
  const right = Math.min(area.x + area.width, bounds.x + bounds.width)
  const bottom = Math.min(area.y + area.height, bounds.y + bounds.height)
  if (left < right && top < bottom) {
    for (let y = top; y < bottom; y++) {
      const src = ((y - bounds.y) * bounds.width + (left - bounds.x)) * 4
      const dst = ((y - area.y) * area.width + (left - area.x)) * 4
      out.set(pixels.data.subarray(src, src + (right - left) * 4), dst)
    }
  }
  return { width: area.width, height: area.height, data: out }
}
