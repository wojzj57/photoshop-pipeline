import type { Psd } from 'ag-psd'
import type { IndexedLayer } from './document.js'
import type { Rect } from './schema.js'

/** First failure of an explicit `with.vectorRect` frame lookup. */
export interface VectorFrameIssue {
  code:
    | 'VECTOR_FRAME_MISSING'
    | 'VECTOR_FRAME_SHAPE'
    | 'VECTOR_FRAME_ORIGIN'
    | 'VECTOR_FRAME_FRACTIONAL'
    | 'VECTOR_FRAME_RANGE'
  message: string
}

export type VectorFrameResult = { area: Rect } | FrameIssue

type Canvas = Pick<Psd, 'width' | 'height'>
type Side = 'left' | 'top' | 'right' | 'bottom'
type Edges = Record<Side, number>
type FrameIssue = VectorFrameIssue
type Failure = (code: VectorFrameIssue['code'], message: string) => FrameIssue

const SIDES: readonly Side[] = ['left', 'top', 'right', 'bottom']
/** ag-psd reads a plain rectangle's radii as four zero Pixels unit values. */
const RADII_SIDES = ['topRight', 'topLeft', 'bottomLeft', 'bottomRight'] as const
const ZERO_FIELDS = [
  'keyOriginPolySides',
  'keyOriginPolyCornerRadius',
  'keyOriginPolyStarRatio',
  'keyOriginPolyPreviousTightBoxCorners',
  'keyOriginPolyTrueRectCorners',
  'keyOriginPolyPixelHSF',
  'keyOriginLineStart',
  'keyOriginLineEnd',
  'keyOriginLineWeight',
  'keyOriginLineArrowStart',
  'keyOriginLineArrowEnd',
  'keyOriginLineArrowWidth',
  'keyOriginLineArrowLength',
  'keyOriginLineArrowConcavity',
] as const
const IDENTITY = [1, 0, 0, 1, 0, 0]
const INT32_MIN = -(2 ** 31)
const INT32_MAX = 2 ** 31 - 1
const FIXED = 2 ** 24

const issue: Failure = (code, message) => ({ code, message })
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const value = (input: unknown): string => (typeof input === 'number' ? String(input) : JSON.stringify(input))
const describe = (v: number) => String(v)
/** ag-psd's reader: a signed 8.24 normalized integer times the owning axis. */
const decodeFixed = (k: number, size: number) => (k / FIXED) * size

/** Validate one closed four-knot axis-aligned path and return its four edges. */
function pathEdges(mask: unknown): Edges | FrameIssue {
  if (!mask || typeof mask !== 'object') return issue('VECTOR_FRAME_MISSING', 'vectorMask is missing')
  const vector = mask as Record<string, unknown>
  if (vector.invert === true || vector.disable === true || vector.notLink === true)
    return issue('VECTOR_FRAME_SHAPE', 'vectorMask must be enabled, not inverted and linked')
  if (vector.fillStartsWithAllPixels === true)
    return issue('VECTOR_FRAME_SHAPE', 'vectorMask.fillStartsWithAllPixels must be false')
  if (!Array.isArray(vector.paths)) return issue('VECTOR_FRAME_MISSING', 'vectorMask.paths is missing')
  if (vector.paths.length === 0) return issue('VECTOR_FRAME_MISSING', 'vectorMask.paths is empty')
  if (vector.paths.length !== 1)
    return issue('VECTOR_FRAME_SHAPE', `vectorMask.paths must hold exactly one subpath, got ${vector.paths.length}`)
  const path = vector.paths[0]
  if (!path || typeof path !== 'object')
    return issue('VECTOR_FRAME_SHAPE', 'vectorMask.paths[0] is not a path')
  const single = path as Record<string, unknown>
  if (single.open !== false)
    return issue('VECTOR_FRAME_SHAPE', `vectorMask.paths[0].open must be false, got ${value(single.open)}`)
  if (single.operation !== undefined && single.operation !== 'combine')
    return issue('VECTOR_FRAME_SHAPE', `vectorMask.paths[0].operation must be combine, got ${value(single.operation)}`)
  if (!Array.isArray(single.knots) || single.knots.length !== 4)
    return issue('VECTOR_FRAME_SHAPE', `vectorMask.paths[0].knots must hold 4 knots, got ${Array.isArray(single.knots) ? single.knots.length : value(single.knots)}`)
  const points: [number, number][] = []
  for (const [i, knot] of single.knots.entries()) {
    const where = `vectorMask.paths[0].knots[${i}].points`
    if (!knot || typeof knot !== 'object' || !Array.isArray((knot as Record<string, unknown>).points))
      return issue('VECTOR_FRAME_SHAPE', `${where} must be an array of 6 finite numbers`)
    const knots = (knot as { points: unknown[] }).points
    if (knots.length !== 6 || !knots.every(finite))
      return issue('VECTOR_FRAME_SHAPE', `${where} must be an array of 6 finite numbers, got ${value(knots)}`)
    const [x0, y0, x1, y1, x2, y2] = knots as number[]
    if (x0 !== x1 || y0 !== y1 || x1 !== x2 || y1 !== y2)
      return issue('VECTOR_FRAME_SHAPE', `${where} control points must coincide with anchor (${x1}, ${y1})`)
    points.push([x1, y1])
  }
  const anchors = new Set(points.map(([x, y]) => `${x},${y}`))
  if (anchors.size !== 4)
    return issue('VECTOR_FRAME_SHAPE', 'path anchors must hold 4 distinct corners, got a duplicate or zero-length edge')
  for (let i = 0; i < 4; i++) {
    const a = points[i]!
    const b = points[(i + 1) % 4]!
    const changedX = a[0] !== b[0]
    const changedY = a[1] !== b[1]
    if (changedX === changedY)
      return issue('VECTOR_FRAME_SHAPE', `edge ${i} must change exactly one axis between (${a}) and (${b})`)
  }
  for (let i = 0; i < 4; i++) {
    const a = points[i]!
    const b = points[(i + 1) % 4]!
    const c = points[(i + 2) % 4]!
    if ((a[0] !== b[0]) === (b[0] !== c[0]))
      return issue('VECTOR_FRAME_SHAPE', `edges ${i} and ${i + 1} must alternate between horizontal and vertical`)
  }
  const xs = points.map((p) => p[0])
  const ys = points.map((p) => p[1])
  const edges: Edges = {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  }
  const expected = new Set([
    `${edges.left},${edges.top}`, `${edges.right},${edges.top}`,
    `${edges.right},${edges.bottom}`, `${edges.left},${edges.bottom}`,
  ])
  if (expected.size !== 4)
    return issue('VECTOR_FRAME_SHAPE', 'degenerate rectangle from path anchors')
  for (const [x, y] of points)
    if (!expected.has(`${x},${y}`))
      return issue('VECTOR_FRAME_SHAPE', `knot (${x}, ${y}) is not a corner of the axis-aligned rectangle`)
  return edges
}

function units(input: unknown, side: Side): number | FrameIssue {
  if (!input || typeof input !== 'object')
    return issue('VECTOR_FRAME_ORIGIN', `keyOriginShapeBoundingBox.${side} is missing`)
  const unit = input as Record<string, unknown>
  if (unit.units !== 'Pixels')
    return issue('VECTOR_FRAME_ORIGIN', `keyOriginShapeBoundingBox.${side}.units must be Pixels, got ${value(unit.units)}`)
  if (!finite(unit.value))
    return issue('VECTOR_FRAME_ORIGIN', `keyOriginShapeBoundingBox.${side}.value must be finite, got ${value(unit.value)}`)
  return unit.value
}

function boxCorners(input: unknown): Edges | FrameIssue {
  if (!Array.isArray(input) || input.length !== 4)
    return issue('VECTOR_FRAME_ORIGIN', `keyOriginBoxCorners must hold 4 points, got ${Array.isArray(input) ? input.length : value(input)}`)
  const points: [number, number][] = []
  for (const [i, corner] of input.entries()) {
    if (
      !corner || typeof corner !== 'object' ||
      !finite((corner as Record<string, unknown>).x) || !finite((corner as Record<string, unknown>).y)
    )
      return issue('VECTOR_FRAME_ORIGIN', `keyOriginBoxCorners[${i}] must be a finite document point`)
    const { x, y } = corner as { x: number; y: number }
    points.push([x, y])
  }
  const xs = points.map((p) => p[0])
  const ys = points.map((p) => p[1])
  const edges: Edges = {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  }
  if (edges.left === edges.right || edges.top === edges.bottom)
    return issue('VECTOR_FRAME_ORIGIN', 'keyOriginBoxCorners is degenerate')
  const corners = new Set(points.map(([x, y]) => `${x},${y}`))
  if (corners.size !== 4)
    return issue('VECTOR_FRAME_ORIGIN', 'keyOriginBoxCorners must hold 4 distinct corners')
  for (const [x, y] of points)
    if ((x !== edges.left && x !== edges.right) || (y !== edges.top && y !== edges.bottom))
      return issue('VECTOR_FRAME_ORIGIN', `keyOriginBoxCorners point (${x}, ${y}) is not a rectangle corner`)
  return edges
}

/** Read original geometry. An absent description leaves the path as the only evidence. */
function originalEdges(layer: Record<string, unknown>): Edges | undefined | FrameIssue {
  const origin = layer.vectorOrigination
  if (origin === undefined) return undefined
  if (!origin || typeof origin !== 'object' || !Array.isArray((origin as Record<string, unknown>).keyDescriptorList))
    return issue('VECTOR_FRAME_ORIGIN', 'vectorOrigination.keyDescriptorList must be an array')
  const list = (origin as { keyDescriptorList: unknown[] }).keyDescriptorList
  if (list.length !== 1)
    return issue('VECTOR_FRAME_ORIGIN', `vectorOrigination.keyDescriptorList must hold exactly 1 item, got ${list.length}`)
  const item = list[0]
  if (!item || typeof item !== 'object')
    return issue('VECTOR_FRAME_ORIGIN', 'vectorOrigination.keyDescriptorList[0] must be an object')
  const descriptor = item as Record<string, unknown>
  if (descriptor.keyShapeInvalidated === true)
    return issue('VECTOR_FRAME_ORIGIN', 'keyShapeInvalidated must be false')
  if (descriptor.keyOriginType !== undefined && descriptor.keyOriginType !== 1)
    return issue('VECTOR_FRAME_ORIGIN', `keyOriginType must be rectangle 1, got ${value(descriptor.keyOriginType)}`)
  if (descriptor.keyOriginRRectRadii !== undefined) {
    const radii = descriptor.keyOriginRRectRadii
    if (!radii || typeof radii !== 'object' || Array.isArray(radii))
      return issue('VECTOR_FRAME_ORIGIN', `keyOriginRRectRadii must hold 4 zero Pixels radii, got ${value(radii)}`)
    const sides = radii as Record<string, unknown>
    for (const side of RADII_SIDES) {
      const radius = sides[side]
      if (!radius || typeof radius !== 'object' || Array.isArray(radius))
        return issue('VECTOR_FRAME_ORIGIN', `keyOriginRRectRadii.${side} must be a zero Pixels UnitsValue, got ${value(radius)}`)
      const unit = radius as Record<string, unknown>
      if (unit.units !== 'Pixels' || unit.value !== 0)
        return issue('VECTOR_FRAME_ORIGIN', `keyOriginRRectRadii.${side} must be a zero Pixels UnitsValue, got ${value(radius)}`)
    }
  }
  for (const field of ZERO_FIELDS) {
    const present = descriptor[field]
    if (present === undefined) continue
    const nonZero = typeof present === 'number' ? present !== 0 : present !== false && present !== null
    if (nonZero)
      return issue('VECTOR_FRAME_ORIGIN', `${field} must be absent or zero for a rectangle, got ${value(present)}`)
  }
  if (descriptor.transform !== undefined) {
    const transform = descriptor.transform
    // `every` skips holes in a sparse array; check all six positions explicitly.
    if (
      !Array.isArray(transform) || transform.length !== 6 ||
      !IDENTITY.every((expected, i) => finite(transform[i]) && transform[i] === expected)
    )
      return issue('VECTOR_FRAME_ORIGIN', `transform must be exactly [1,0,0,1,0,0], got ${value(transform)}`)
  }
  let box: Edges | undefined
  if (descriptor.keyOriginShapeBoundingBox !== undefined) {
    const source = descriptor.keyOriginShapeBoundingBox as Record<string, unknown>
    if (!source || typeof source !== 'object')
      return issue('VECTOR_FRAME_ORIGIN', 'keyOriginShapeBoundingBox must be an object')
    const result: Partial<Edges> = {}
    for (const side of SIDES) {
      const edge = units(source[side], side)
      if (typeof edge !== 'number') return edge
      result[side] = edge
    }
    box = result as Edges
    if (box.left >= box.right || box.top >= box.bottom)
      return issue('VECTOR_FRAME_ORIGIN', `keyOriginShapeBoundingBox must increase on both axes, got [${box.left}, ${box.top}, ${box.right}, ${box.bottom}]`)
  }
  let corners: Edges | undefined
  if (descriptor.keyOriginBoxCorners !== undefined) {
    const result = boxCorners(descriptor.keyOriginBoxCorners)
    if ('code' in result) return result
    corners = result
  }
  if (box && corners) {
    for (const side of SIDES)
      if (box[side] !== corners[side])
        return issue('VECTOR_FRAME_ORIGIN', `keyOriginShapeBoundingBox.${side} (${box[side]}) conflicts with keyOriginBoxCorners (${corners[side]})`)
  }
  return box ?? corners
}

/**
 * Accept only encodings a real 8.24 PSD writer could have produced for an
 * integer edge: trunc(e / q), or round(e / q) when |k - e / q| <= 0.5.
 * The decoded pixel value k * q is compared exactly, one candidate at a time.
 */
function matchEdge(v: number, e: number, q: number, size: number): boolean {
  if (v === e) return true
  if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(v)) return false
  const scaled = e / q
  if (!Number.isFinite(scaled)) return false
  const truncated = Math.trunc(scaled)
  const rounded = Math.round(scaled)
  const candidates = new Set<number>([truncated])
  if (Math.abs(rounded - scaled) <= 0.5) candidates.add(rounded)
  for (const k of candidates)
    if (Number.isSafeInteger(k) && k >= INT32_MIN && k <= INT32_MAX && decodeFixed(k, size) === v)
      return true
  return false
}

const ax = (side: Side): 'width' | 'height' =>
  side === 'left' || side === 'right' ? 'width' : 'height'
const axisName = (side: Side): string =>
  ax(side) === 'width' ? 'horizontal' : 'vertical'

function quantizeEdges(
  path: Edges,
  original: Edges | undefined,
  canvas: Canvas,
): Edges | FrameIssue {
  if (!Number.isSafeInteger(canvas.width) || !Number.isSafeInteger(canvas.height) || canvas.width <= 0 || canvas.height <= 0)
    return issue('VECTOR_FRAME_RANGE', `canvas dimensions must be positive safe integers, got ${canvas.width} x ${canvas.height}`)
  const result: Partial<Edges> = {}
  for (const side of SIDES) {
    const v = path[side]
    const size = ax(side) === 'width' ? canvas.width : canvas.height
    const q = size / FIXED
    if (original) {
      const e = original[side]
      if (!matchEdge(v, e, q, size))
        return issue('VECTOR_FRAME_ORIGIN', `${side} path value ${describe(v)} cannot originate from ${axisName(side)} edge ${describe(e)} (step ${q})`)
      if (!Number.isSafeInteger(e))
        return issue('VECTOR_FRAME_FRACTIONAL', `${side} original edge ${describe(e)} is not a safe integer`)
      result[side] = e
    } else {
      if (Number.isSafeInteger(v)) {
        result[side] = v
        continue
      }
      if (q >= 0.5)
        return issue('VECTOR_FRAME_RANGE', `${axisName(side)} quantization step ${q} cannot uniquely determine an integer from ${describe(v)}`)
      const e = Math.round(v)
      if (!Number.isSafeInteger(e) || !matchEdge(v, e, q, size))
        return issue('VECTOR_FRAME_FRACTIONAL', `${side} path value ${describe(v)} cannot be restored to integer ${describe(e)} at step ${q}`)
      result[side] = e
    }
  }
  return result as Edges
}

function asRect(edges: Edges): Rect | FrameIssue {
  const width = edges.right - edges.left
  const height = edges.bottom - edges.top
  for (const [name, number] of [['width', width], ['height', height]] as const)
    if (!Number.isSafeInteger(number) || number <= 0)
      return issue('VECTOR_FRAME_RANGE', `${name} ${describe(number)} is not a positive safe integer`)
  for (const [name, number] of Object.entries(edges))
    if (!Number.isSafeInteger(number))
      return issue('VECTOR_FRAME_RANGE', `${name} edge ${describe(number)} is not a safe integer`)
  if (![edges.left, edges.top, edges.right, edges.bottom, width, height].every(Number.isSafeInteger))
    return issue('VECTOR_FRAME_RANGE', 'frame exceeds the safe integer range')
  return { x: edges.left, y: edges.top, width, height }
}

/**
 * core-internal geometry only: read the located shape layer's vector path and
 * optional original description, returning an integer frame or one failure.
 */
export function resolveVectorRect(marker: IndexedLayer, canvas: Canvas): VectorFrameResult {
  const layer = marker.layer as unknown as Record<string, unknown>
  if (marker.type !== 'shape' || layer.vectorFill === undefined)
    return issue('VECTOR_FRAME_SHAPE', `marker type must be shape with vectorFill, got ${marker.type}`)
  if (!layer.vectorMask || typeof layer.vectorMask !== 'object')
    return issue('VECTOR_FRAME_MISSING', 'shape layer is missing vectorMask')
  const mask = layer.vectorMask as Record<string, unknown>
  if (!Array.isArray(mask.paths) || mask.paths.length === 0)
    return issue('VECTOR_FRAME_MISSING', 'shape layer vectorMask has no paths')
  const path = pathEdges(mask)
  if ('code' in path) return path
  const original = originalEdges(layer)
  if (original && 'code' in original) return original
  const edges = quantizeEdges(path, original, canvas)
  if ('code' in edges) return edges
  const area = asRect(edges)
  if ('code' in area) return area
  return { area }
}
