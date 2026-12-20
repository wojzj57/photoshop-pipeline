import type { Layer as PsdLayer } from 'ag-psd'
import type { Diagnostic, LayerRef, Rect } from '@photoshop-pipeline/core'
import { RenderDiagnosticError } from '@photoshop-pipeline/runtime'

/** Font-face use reported by the engine for glyphs that actually took part in a redraw. */
export type FontUse =
  | { readonly state: 'exact'; readonly requested: string; readonly actual: string }
  | { readonly state: 'missing'; readonly requested: string }
  | { readonly state: 'substituted'; readonly requested: string; readonly actual: string }
  | { readonly state: 'unknown'; readonly requested?: string }

/** One conclusion per candidate key, bound to the very render call that produced the pixels. */
export type TextEvidence = { readonly key: string } & (
  | { readonly state: 'skipped' | 'cached' }
  | { readonly state: 'redrawn'; readonly complete: boolean; readonly fonts: readonly FontUse[] }
  | { readonly state: 'unknown'; readonly reason: 'scope' | 'cache' }
)

export interface TextCandidate {
  readonly key: string
  readonly source: Readonly<PsdLayer>
  readonly input: Readonly<PsdLayer>
  readonly via: readonly Readonly<PsdLayer>[]
}

/** Optional per-call request; absent when the prepared target has no text candidates. */
export interface TextRequest {
  readonly window: Readonly<Rect>
  readonly area: Readonly<Rect>
  readonly candidates: readonly TextCandidate[]
}

/** Private adapter record used to locate a candidate in the original LayerRef space. */
export interface TextLocation {
  readonly inside: readonly LayerRef[]
  readonly layer: LayerRef
}

export type TextState = 'blocked' | 'empty' | 'success'

export interface TextReport {
  /** Raw JSON-shaped values from the engine; field validity is checked here. */
  readonly reported: unknown
  readonly state: TextState
}

export interface TextConclusion {
  readonly code: string
  readonly status: 'failed' | 'unsupported'
  readonly diagnostic: Diagnostic
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Read one own field at the boundary: an accessor's fixed value is used from
 * then on, and a throwing accessor cannot escape the validator. */
function readField(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (!descriptor) return undefined
  if ('value' in descriptor) return descriptor.value
  return (descriptor.get as (() => unknown) | undefined)?.call(value)
}

/** Read the private report attached to an engine error or a returned raster.
 * An explicit non-array `text` field is kept so the validator can reject it;
 * only a missing or undefined field means no receipt at all.
 * @deprecated Use readTextReport, which fixes the whole raw receipt once. */
export function textReportOf(value: unknown): unknown {
  if (!isRecord(value) || !('text' in value)) return undefined
  try { return (value as { text?: unknown }).text } catch { return undefined }
}

/** Reject malformed reports before trusting any font assertion they contain.
 * The raw JS receipt is untrusted: read each own field exactly once, including
 * the fonts array and every font property, and keep fixed plain values. A
 * getter or a mutation can no longer change the report between validation,
 * location lookup, conclusion building and delivery. */
function parseEvidence(value: unknown, keys: ReadonlySet<string>): TextEvidence | undefined {
  if (!isRecord(value)) return undefined
  let key: unknown
  let state: unknown
  let reason: unknown
  let complete: unknown
  let fonts: unknown
  try {
    key = readField(value, 'key')
    state = readField(value, 'state')
    reason = readField(value, 'reason')
    complete = readField(value, 'complete')
    fonts = readField(value, 'fonts')
  } catch (error) {
    return undefined
  }
  if (!nonEmpty(key) || !keys.has(key)) return undefined
  // Unknown keys (other than the recognised `text` extension of another
  // feature) make the whole entry malformed.
  const allowed = new Set(['key', 'state', 'reason', 'complete', 'fonts', 'text'])
  if (Reflect.ownKeys(value).some((field) => typeof field !== 'string' || !allowed.has(field))) return undefined
  const font = (entry: unknown): FontUse | undefined => {
    if (!isRecord(entry)) return undefined
    let fontState: unknown
    let requested: unknown
    let actual: unknown
    try {
      fontState = readField(entry, 'state')
      requested = readField(entry, 'requested')
      actual = readField(entry, 'actual')
    } catch (error) {
      return undefined
    }
    const hasRequested = Object.hasOwn(entry, 'requested')
    const hasActual = Object.hasOwn(entry, 'actual')
    if (fontState === 'exact') {
      if (!nonEmpty(requested) || !nonEmpty(actual)) return undefined
      return { state: 'exact', requested, actual }
    }
    if (fontState === 'missing') {
      if (!nonEmpty(requested) || hasActual) return undefined
      return { state: 'missing', requested }
    }
    if (fontState === 'substituted') {
      if (!nonEmpty(requested) || !nonEmpty(actual)) return undefined
      return { state: 'substituted', requested, actual }
    }
    if (fontState === 'unknown') {
      if (hasRequested && !nonEmpty(requested)) return undefined
      if (hasActual) return undefined
      return hasRequested ? { state: 'unknown', requested: requested as string } : { state: 'unknown' }
    }
    return undefined
  }
  if (state === 'skipped' || state === 'cached') {
    if (fonts !== undefined || complete !== undefined || reason !== undefined) return undefined
    return { key, state }
  }
  if (state === 'unknown') {
    if (reason !== 'scope' && reason !== 'cache') return undefined
    if (fonts !== undefined || complete !== undefined) return undefined
    return { key, state: 'unknown', reason }
  }
  if (state === 'redrawn') {
    if (typeof complete !== 'boolean' || !Array.isArray(fonts) || reason !== undefined)
      return undefined
    const parsedFonts: FontUse[] = []
    for (const entry of fonts) {
      const parsed = font(entry)
      if (!parsed) return undefined
      parsedFonts.push(parsed)
    }
    return { key, state: 'redrawn', complete, fonts: parsedFonts }
  }
  return undefined
}

/** The one boundary read of the external report: norm is the only value later
 * validation, location and delivery use; no raw field is read a second time. */
export interface TextReceipt {
  /** Fixed outer `text` field, or undefined when it was absent. When a text
   * request exists, this is the validated plain-data evidence snapshot. */
  readonly norm: unknown
  /** Already validated, plain-data evidence entries, or undefined when there
   * was no text request, no report, or a malformed report. */
  readonly evidence?: readonly TextEvidence[]
  /** True when a text request existed but its raw report was malformed. */
  readonly invalid: boolean
}

/** Read and normalize the whole raw report once at the adapter boundary. */
export function readTextReport(
  carrier: unknown,
  request: TextRequest | undefined,
  locations: ReadonlyMap<string, TextLocation> | undefined,
): TextReceipt {
  let raw: unknown
  try {
    // The outer carrier is a real EngineRaster or Error subclass: its `text`
    // accessor may live on a prototype. One ordinary, exception-guarded read
    // fixes it; inner entries and fonts keep their own single snapshot.
    raw = isRecord(carrier) && 'text' in carrier
      ? (carrier as { text?: unknown }).text : undefined
  } catch (error) {
    return { norm: undefined, invalid: !!request }
  }
  if (raw === undefined) return { norm: undefined, invalid: false }
  // Without a text request the field belongs to no candidate set: keep one
  // plain snapshot for delivery but never validate it as a #6 report.
  if (!request || !locations) return { norm: raw, invalid: false }
  if (!Array.isArray(raw)) return { norm: undefined, invalid: true }
  const keys = new Set(request.candidates.map((candidate) => candidate.key))
  const seen = new Set<string>()
  const evidence: TextEvidence[] = []
  try {
    for (const entry of raw) {
      const parsed = parseEvidence(entry, keys)
      if (!parsed || seen.has(parsed.key) || !locations.has(parsed.key))
        return { norm: undefined, invalid: true }
      seen.add(parsed.key)
      evidence.push(parsed)
    }
  } catch (error) {
    return { norm: undefined, invalid: true }
  }
  return { norm: evidence, evidence, invalid: false }
}

/** A locatable conclusion is one whose text location is in the private request
 * map. Both a TEXT_BLOCKED refusal and a successful report use this same rule,
 * so legal candidates cannot be downgraded to unsupported / unavailable in one
 * state and accepted in the other. */
function hasLocation(item: TextEvidence, locations: ReadonlyMap<string, TextLocation>): boolean {
  return locations.has(item.key)
}

/** Unknown font faces carry an optional requested identifier. Keep one
 * diagnostic per distinct font conclusion within one candidate key, preserving
 * the requested face for each of them. */
function unknownFontConclusions(
  item: Extract<TextEvidence, { state: 'redrawn' }>,
  location: TextLocation,
): TextConclusion[] {
  const seen = new Set<string>()
  const results: TextConclusion[] = []
  for (const font of item.fonts) {
    if (font.state !== 'unknown') continue
    const key = fontKey(font)
    if (seen.has(key)) continue
    seen.add(key)
    results.push(conclusion('TEXT_FONT_UNVERIFIED', '重绘缺少完整选字证据或含未知字体', location,
      'requested' in font ? { requested: font.requested } : undefined))
  }
  return results
}

function diagnostic(code: string, message: string, location?: TextLocation, font?: { requested?: string; actual?: string }): Diagnostic {
  return {
    severity: 'error',
    code,
    message,
    ...(location ? { text: { inside: location.inside, layer: location.layer, ...font } } : {}),
  }
}

function conclusion(code: string, message: string, location?: TextLocation, font?: { requested?: string; actual?: string }): TextConclusion {
  return {
    code,
    status: code === 'TEXT_FONT_MISSING' || code === 'TEXT_FONT_SUBSTITUTED' || code === 'TEXT_EVIDENCE_INVALID' ? 'failed' : 'unsupported',
    diagnostic: diagnostic(code, message, location, font),
  }
}

/** Deduplicate identical font conclusions within one candidate key only. */
function fontKey(font: FontUse): string {
  const requested = 'requested' in font ? font.requested : ''
  const actual = 'actual' in font ? font.actual : ''
  return `${font.state}|${requested}|${actual}`
}

/**
 * Validate the per-call report against the private request record and turn it
 * into all locatable diagnostics for this target. Nothing here renders again.
 * The private locations are the authority for locatability; request keys and
 * each raw receipt key are read once and fixed before any conclusion is built.
 */
export function inspectTextReport(
  report: TextReport,
  request: TextRequest,
  locations: ReadonlyMap<string, TextLocation>,
): TextConclusion[] {
  const keys = new Set(request.candidates.map((candidate) => candidate.key))
  // One boundary read fixes the whole raw report; all later steps use `norm`.
  const receipt = readTextReport({ text: report.reported }, request, locations)
  if (receipt.invalid) {
    return [conclusion('TEXT_EVIDENCE_INVALID', '文字证据含重复键、越界键、丢定位、矛盾状态或非法字段')]
  }
  const reported = receipt.norm
  if (reported === undefined) {
    return [conclusion('TEXT_EVIDENCE_UNAVAILABLE', '引擎未返回本次渲染的文字证据')]
  }
  const seen = new Set<string>()
  const evidence: TextEvidence[] = []
  for (const item of receipt.evidence!) {
    // An out-of-range key, a missing private location or a duplicate cannot be
    // silently ignored: a legal-looking font assertion must never be dropped by
    // a late getter value. Invalid reports carry no trusted font conclusion.
    if (seen.has(item.key) || !hasLocation(item, locations)) {
      return [conclusion('TEXT_EVIDENCE_INVALID', '文字证据含重复键、越界键、丢定位、矛盾状态或非法字段')]
    }
    seen.add(item.key)
    evidence.push(item)
  }
  if (report.state === 'blocked') {
    // TEXT_BLOCKED may list only the confirmed blocking items, or a complete
    // legal report. state:unknown,reason:scope is not a blocking error: it is
    // an unsupported / TEXT_EVIDENCE_UNAVAILABLE conclusion, exactly as in a
    // successful report carrying the same entries. What makes a refusal illegal
    // is a legal report with no locatable conclusion at all (all cached or all
    // exact), not the absence of a confirmed font error.
    if (!evidence.some((item) => hasLocation(item, locations) && conclusionsFor(item, locations).length)) {
      return [conclusion('TEXT_EVIDENCE_INVALID', 'TEXT_BLOCKED 至少要含一个可定位的阻断结论')]
    }
  } else if (seen.size !== keys.size) {
    return [
      conclusion('TEXT_EVIDENCE_UNAVAILABLE', '文字证据漏键，无法核验本次渲染'),
      ...evidence
        .filter((item) => item.state === 'redrawn' || item.state === 'unknown')
        .flatMap((item) => conclusionsFor(item, locations)),
    ]
  }

  const results = evidence.flatMap((item) => conclusionsFor(item, locations))
  return results.length ? results : []
}

function conclusionsFor(item: TextEvidence, locations: ReadonlyMap<string, TextLocation>): TextConclusion[] {
  // Only locatable conclusions are reported: legal candidates must produce the
  // same report in TEXT_BLOCKED and success states.
  if (!hasLocation(item, locations)) return []
  const location = locations.get(item.key)!
  if (item.state === 'skipped' || item.state === 'cached' || item.state === 'unknown') {
    if (item.state === 'unknown') {
      if (item.reason === 'scope') {
        return [conclusion('TEXT_EVIDENCE_UNAVAILABLE', '引擎无法证明候选的实际参与范围', location)]
      }
      return [conclusion('TEXT_EVIDENCE_UNAVAILABLE', '引擎无法核验候选的缓存来源', location)]
    }
    return []
  }
  if (item.state !== 'redrawn') return []
  const seen = new Set<string>()
  const results: TextConclusion[] = []
  // An empty list, incomplete coverage or unknown faces fail unverified, but
  // they do not erase confirmed errors from other faces of the same redraw.
  const unverified = !item.complete || !item.fonts.length || item.fonts.some((font) => font.state === 'unknown')
  for (const font of item.fonts) {
    const key = fontKey(font)
    if (seen.has(key)) continue
    seen.add(key)
    if (font.state === 'missing') {
      results.push(
        conclusion('TEXT_FONT_MISSING', `缺少所需字体 ${font.requested}`, location, {
          requested: font.requested,
        }),
      )
    } else if (font.state === 'substituted') {
      results.push(
        conclusion(
          'TEXT_FONT_SUBSTITUTED',
          `需要 ${font.requested}，实际使用 ${font.actual}`,
          location,
          { requested: font.requested, actual: font.actual },
        ),
      )
    }
  }
  if (unverified) {
    const unknown = unknownFontConclusions(item, location)
    // Preserve one requested identifier per distinct unknown face; dedupe by
    // the same key within this candidate. Only when no unknown face is known
    // does the generic unverified conclusion stand in.
    results.push(...(unknown.length ? unknown : [
      conclusion('TEXT_FONT_UNVERIFIED', '重绘缺少完整选字证据或含未知字体', location),
    ]))
  }
  return results
}

/** Throw the runtime's generic diagnostic error, preserving an already-locatable report. */
export function throwTextDiagnostics(conclusions: readonly TextConclusion[]): never {
  const status = conclusions.some((item) => item.status === 'failed') ? 'failed' : 'unsupported'
  throw new RenderDiagnosticError(status, conclusions.map((item) => item.diagnostic))
}

export function acceptTextReport(
  report: TextReport,
  request: TextRequest,
  locations: ReadonlyMap<string, TextLocation>,
): void {
  const conclusions = inspectTextReport(report, request, locations)
  if (conclusions.length) throwTextDiagnostics(conclusions)
}

/** Diagnostics from one already-fixed boundary receipt; the raw report is
 * never read or cloned again, whichever state the adapter is in. */
export function inspectTextReceipt(
  receipt: TextReceipt,
  state: TextState,
  request: TextRequest,
  locations: ReadonlyMap<string, TextLocation>,
): TextConclusion[] {
  if (receipt.invalid)
    return [conclusion('TEXT_EVIDENCE_INVALID', '文字证据含重复键、越界键、丢定位、矛盾状态或非法字段')]
  if (receipt.evidence === undefined)
    return [conclusion('TEXT_EVIDENCE_UNAVAILABLE', '引擎未返回本次渲染的文字证据')]
  // The fixed plain array is the only report value; inspectTextReport sees no
  // raw accessors and therefore performs no second read of the boundary data.
  return inspectTextReport({ reported: [...receipt.evidence], state }, request, locations)
}

/** Throw the conclusions of one already-fixed boundary receipt. */
export function acceptTextReceipt(
  receipt: TextReceipt,
  state: TextState,
  request: TextRequest,
  locations: ReadonlyMap<string, TextLocation>,
): void {
  const conclusions = inspectTextReceipt(receipt, state, request, locations)
  if (conclusions.length) throwTextDiagnostics(conclusions)
}

/** A window that does not contain the whole frame cannot prove completeness. */
export function windowCovers(window: Rect, area: Rect): boolean {
  return (
    window.x <= area.x &&
    window.y <= area.y &&
    window.x + window.width >= area.x + area.width &&
    window.y + window.height >= area.y + area.height
  )
}
