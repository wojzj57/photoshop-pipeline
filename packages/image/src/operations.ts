import { cloneRaster, raster, type Raster } from './raster.js'
import { resizePixels } from './codecs.js'
import { editSchema, type Edit } from './schema.js'

type Measure = number | string
type Position = { x?: 'left' | 'center' | 'right'; y?: 'top' | 'center' | 'bottom' }

function px(value: Measure | undefined, axis: number): number {
  if (value === undefined) return 0
  const n = typeof value === 'string' ? (axis * Number(value.slice(0, -1))) / 100 : value
  if (!Number.isFinite(n) || n < 0) throw new RangeError('Invalid dimension')
  return Math.round(n)
}

function xy(position: Position | undefined, freeX: number, freeY: number): [number, number] {
  const x = position?.x === 'left' ? 0 : position?.x === 'right' ? freeX : Math.floor(freeX / 2)
  const y = position?.y === 'top' ? 0 : position?.y === 'bottom' ? freeY : Math.floor(freeY / 2)
  return [x, y]
}

function crop(input: Raster, x: number, y: number, width: number, height: number): Raster {
  if (x < 0 || y < 0 || x + width > input.width || y + height > input.height)
    throw new RangeError('Crop exceeds image bounds')
  const output = raster(width, height)
  for (let row = 0; row < height; row++)
    output.data.set(
      input.data.subarray(((row + y) * input.width + x) * 4, ((row + y) * input.width + x + width) * 4),
      row * width * 4,
    )
  return output
}

function place(input: Raster, width: number, height: number, x: number, y: number): Raster {
  const output = raster(width, height)
  const left = Math.max(0, x),
    top = Math.max(0, y)
  const right = Math.min(width, x + input.width),
    bottom = Math.min(height, y + input.height)
  for (let row = top; row < bottom; row++)
    output.data.set(
      input.data.subarray(
        ((row - y) * input.width + left - x) * 4,
        ((row - y) * input.width + right - x) * 4,
      ),
      (row * width + left) * 4,
    )
  return output
}

function trim(input: Raster, options: Extract<Edit, { trim: unknown }>['trim']): Raster {
  let xmin = input.width,
    ymin = input.height,
    xmax = -1,
    ymax = -1
  for (let y = 0; y < input.height; y++)
    for (let x = 0; x < input.width; x++)
      if (input.data[(y * input.width + x) * 4 + 3] !== 0) {
        xmin = Math.min(xmin, x)
        ymin = Math.min(ymin, y)
        xmax = Math.max(xmax, x)
        ymax = Math.max(ymax, y)
      }
  // An entirely transparent input has no non-empty bounding box.
  if (xmax < xmin) return cloneRaster(input)
  const all = options === true
  const left = all || options.left ? xmin : 0
  const top = all || options.top ? ymin : 0
  const right = all || options.right ? xmax + 1 : input.width
  const bottom = all || options.bottom ? ymax + 1 : input.height
  return crop(input, left, top, right - left, bottom - top)
}

async function resize(input: Raster, options: Extract<Edit, { resize: unknown }>['resize']): Promise<Raster> {
  const targetW =
    options.scale === undefined
      ? (options.width ?? Math.max(1, Math.round(input.width * (options.height! / input.height))))
      : Math.round(input.width * options.scale)
  const targetH =
    options.scale === undefined
      ? (options.height ?? Math.max(1, Math.round(input.height * (options.width! / input.width))))
      : Math.round(input.height * options.scale)
  if (targetW < 1 || targetH < 1) throw new RangeError('Resize produced an empty image')
  const fit = options.fit ?? 'contain'
  if (fit === 'stretch' || options.width === undefined || options.height === undefined)
    return resizePixels(input, targetW, targetH)
  const factor =
    fit === 'cover' || fit === 'outside'
      ? Math.max(targetW / input.width, targetH / input.height)
      : Math.min(targetW / input.width, targetH / input.height)
  const width = Math.max(1, Math.round(input.width * factor))
  const height = Math.max(1, Math.round(input.height * factor))
  const scaled = await resizePixels(input, width, height)
  if (fit === 'inside' || fit === 'outside') return scaled
  const [x, y] = xy(options.position, targetW - width, targetH - height)
  return place(scaled, targetW, targetH, x, y)
}

function rotate(input: Raster, degrees: 90 | 180 | 270): Raster {
  const output = raster(
    degrees === 180 ? input.width : input.height,
    degrees === 180 ? input.height : input.width,
  )
  for (let y = 0; y < input.height; y++)
    for (let x = 0; x < input.width; x++) {
      const dx = degrees === 90 ? input.height - 1 - y : degrees === 180 ? input.width - 1 - x : y
      const dy = degrees === 90 ? x : degrees === 180 ? input.height - 1 - y : input.width - 1 - x
      output.data.set(
        input.data.subarray((y * input.width + x) * 4, (y * input.width + x + 1) * 4),
        (dy * output.width + dx) * 4,
      )
    }
  return output
}

function flip(input: Raster, axis: 'horizontal' | 'vertical'): Raster {
  const output = raster(input.width, input.height)
  for (let y = 0; y < input.height; y++)
    for (let x = 0; x < input.width; x++) {
      const dx = axis === 'horizontal' ? input.width - 1 - x : x
      const dy = axis === 'vertical' ? input.height - 1 - y : y
      output.data.set(
        input.data.subarray((y * input.width + x) * 4, (y * input.width + x + 1) * 4),
        (dy * output.width + dx) * 4,
      )
    }
  return output
}

function background(input: Raster, hex: string): Raster {
  const digits = hex.slice(1)
  const color = [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16))
  const bgAlpha = digits.length === 8 ? parseInt(digits.slice(6), 16) / 255 : 1
  const output = cloneRaster(input)
  for (let i = 0; i < output.data.length; i += 4) {
    const alpha = output.data[i + 3] / 255
    const resultAlpha = alpha + bgAlpha * (1 - alpha)
    for (let c = 0; c < 3; c++)
      output.data[i + c] =
        resultAlpha === 0
          ? 0
          : Math.round((output.data[i + c] * alpha + color[c]! * bgAlpha * (1 - alpha)) / resultAlpha)
    output.data[i + 3] = Math.round(resultAlpha * 255)
  }
  return output
}

function split(input: Raster, rows: number, columns: number): Raster[] {
  if (rows > input.height || columns > input.width || rows * columns > 10_000)
    throw new RangeError('Split exceeds image dimensions or output limit')
  const result: Raster[] = []
  for (let row = 0; row < rows; row++)
    for (let col = 0; col < columns; col++) {
      const x = Math.floor((input.width * col) / columns),
        y = Math.floor((input.height * row) / rows)
      result.push(
        crop(
          input,
          x,
          y,
          Math.floor((input.width * (col + 1)) / columns) - x,
          Math.floor((input.height * (row + 1)) / rows) - y,
        ),
      )
    }
  return result
}

async function applyOne(input: Raster, edit: Edit): Promise<Raster[]> {
  if ('crop' in edit) {
    const v = edit.crop
    if ('x' in v)
      return [
        crop(
          input,
          px(v.x, input.width),
          px(v.y, input.height),
          px(v.width, input.width),
          px(v.height, input.height),
        ),
      ]
    const l = px(v.left, input.width),
      r = px(v.right, input.width),
      t = px(v.top, input.height),
      b = px(v.bottom, input.height)
    return [crop(input, l, t, input.width - l - r, input.height - t - b)]
  }
  if ('resize' in edit) return [await resize(input, edit.resize)]
  if ('canvas' in edit) {
    const [x, y] = xy(
      edit.canvas.position,
      edit.canvas.width - input.width,
      edit.canvas.height - input.height,
    )
    return [place(input, edit.canvas.width, edit.canvas.height, x, y)]
  }
  if ('trim' in edit) return [trim(input, edit.trim)]
  if ('padding' in edit) {
    const p = edit.padding
    const l = px(typeof p === 'object' ? p.left : p, input.width),
      r = px(typeof p === 'object' ? p.right : p, input.width)
    const t = px(typeof p === 'object' ? p.top : p, input.height),
      b = px(typeof p === 'object' ? p.bottom : p, input.height)
    return [place(input, input.width + l + r, input.height + t + b, l, t)]
  }
  if ('rotate' in edit) return [rotate(input, edit.rotate)]
  if ('flip' in edit) return [flip(input, edit.flip)]
  if ('background' in edit) return [background(input, edit.background)]
  if ('opacity' in edit) {
    const output = cloneRaster(input)
    for (let i = 3; i < output.data.length; i += 4)
      output.data[i] = Math.round(output.data[i]! * edit.opacity)
    return [output]
  }
  return split(input, edit.split.rows ?? 1, edit.split.columns ?? 1)
}

export async function applyEdits(input: Raster, edits: readonly Edit[]): Promise<Raster[]> {
  let outputs = [cloneRaster(input)]
  for (const edit of edits) {
    const checked = editSchema.parse(edit)
    const next: Raster[] = []
    for (const output of outputs) {
      next.push(...(await applyOne(output, checked)))
      if (next.length > 10_000) throw new RangeError('Too many image outputs')
    }
    outputs = next
  }
  return outputs
}
