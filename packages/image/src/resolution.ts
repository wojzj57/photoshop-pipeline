/** A physical pixel density, independent of any document or image metadata. */
export type Density = { readonly value: number; readonly unit: 'PPI' | 'PPCM' }
export type PixelResolution = { readonly x: Density; readonly y: Density }
export type PixelsPerMetre = { readonly x: number; readonly y: number }

/** The only declarations the PNG writer may publish for a #5 colour decision. */
export type PngColorDeclaration = 'srgb' | 'unmarked'

/** Options shared by PNG encoding and the colour-declaration work in #5. */
export interface PngEncodeOptions {
  readonly resolution?: PixelResolution
  readonly color?: PngColorDeclaration
}

const MAX_PNG_UINT32 = 2 ** 31 - 1
const DENSITY_UNITS = ['PPI', 'PPCM'] as const

export interface ResolutionCheck {
  readonly issues: readonly string[]
  readonly ppm?: PixelsPerMetre
}

/**
 * Read each axis exactly once, validate it and convert it in the same pass.
 * The returned integer pair has already been checked against PNG's range.
 */
export function checkPixelResolution(resolution: unknown, label = 'resolution'): ResolutionCheck {
  if (!resolution || typeof resolution !== 'object') return { issues: [label + ' is missing'] }
  const value = resolution as Record<string, unknown>
  const issues: string[] = []
  const integers: Partial<Record<'x' | 'y', number>> = {}
  for (const axis of ['x', 'y'] as const) {
    const density = value[axis]
    if (!density || typeof density !== 'object') {
      issues.push(axis + ' density is missing')
      continue
    }
    const item = density as Record<string, unknown>
    const number = item.value
    const unit = item.unit
    const valid =
      typeof number === 'number' && Number.isFinite(number) && number > 0 &&
      DENSITY_UNITS.includes(unit as (typeof DENSITY_UNITS)[number])
    if (!valid) {
      issues.push(axis + ' density must be a finite positive number with a PPI or PPCM unit')
      continue
    }
    // number and unit are locals: no second getter read can change this conversion.
    const ideal = unit === 'PPI' ? (number * 5000) / 127 : number * 100
    const rounded = Math.round(ideal)
    if (!Number.isSafeInteger(rounded) || rounded < 1 || rounded > MAX_PNG_UINT32) {
      issues.push(`${axis} pixels per metre is out of PNG range: ${ideal}`)
      continue
    }
    integers[axis] = rounded
  }
  return issues.length || integers.x === undefined || integers.y === undefined
    ? { issues }
    : { issues, ppm: { x: integers.x, y: integers.y } }
}

/** Reasons why one axis cannot be represented, including PNG's integer range. */
export function densityIssues(resolution: unknown, label = 'resolution'): readonly string[] {
  return checkPixelResolution(resolution, label).issues
}

export function densityIssue(resolution: unknown, label: string): string | undefined {
  const issues = densityIssues(resolution, label)
  return issues.length ? issues.join('; ') : undefined
}

/** Convert final-output densities to the integer pair stored by PNG's pHYs chunk. */
export function pixelsPerMetre(resolution: PixelResolution): PixelsPerMetre {
  const checked = checkPixelResolution(resolution)
  if (checked.issues.length || !checked.ppm)
    throw new RangeError('Invalid pixel resolution: ' + checked.issues.join('; '))
  return checked.ppm
}
