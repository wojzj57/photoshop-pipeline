/**
 * #5 colour contract, isolated for merging. runtime and the adapter only import
 * these types and pure helpers; nothing here reads a Psd, calls an engine or
 * writes a PNG chunk.
 */

export type ColorEvidence =
  | { readonly state: 'converted' | 'already-srgb'; readonly output: 'srgb' }
  | { readonly state: 'untagged'; readonly basis: 'source-bytes' | 'host-document' }
  | { readonly state: 'unknown' | 'failed'; readonly reason: string; readonly engineCode?: string }

export type ColorPolicy = { readonly mode: 'strict' | 'report'; readonly untagged?: 'assume-srgb' }
export type ColorDecision = 'srgb' | 'assumed-srgb' | 'unmarked' | 'blocked' | 'skipped'
export type ColorSource = 'icc' | 'absent' | 'unknown' | 'invalid'

export interface ColorRecord {
  readonly targetIndex: number
  readonly evidence: ColorEvidence
  readonly decision: ColorDecision
}

export const COLOR_INVALID_EVIDENCE = 'COLOR_INVALID_EVIDENCE'
export const COLOR_INVALID_PROFILE = 'COLOR_INVALID_PROFILE'
export const COLOR_CONVERSION_FAILED = 'COLOR_CONVERSION_FAILED'
export const COLOR_ASSUMED_SRGB = 'COLOR_ASSUMED_SRGB'
export const COLOR_UNTAGGED = 'COLOR_UNTAGGED'
export const COLOR_UNCONFIRMED = 'COLOR_UNCONFIRMED'
export const COLOR_UNMARKED = 'unmarked' as const
export const INVALID_COLOR_POLICY = 'INVALID_COLOR_POLICY'
export const MISSING_EVIDENCE = { state: 'unknown', reason: 'missing-evidence' } as const satisfies ColorEvidence

export interface ColorDiagnostic {
  readonly code: string
  readonly severity: 'info' | 'warning' | 'error'
}

/** Validate the whole raw public policy structure and freeze its plain values
 * into one immutable snapshot. Accessor fields are read exactly once, in the
 * same pass that checks the structure, so a getter cannot change the verdict
 * between validation and use (or across an await). */
export function snapshotColorPolicy(value: unknown):
  { readonly policy: ColorPolicy | undefined; readonly issue: string | null } {
  // An omitted run option is colour-off, not an invalid policy.
  if (value === undefined) return { policy: undefined, issue: null }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { policy: undefined, issue: 'Color policy must be an object' }
  // A plain object from another realm (same-origin iframe, Node vm) has that
  // realm's Object.prototype, which is not ours. Accept a null prototype or the
  // genuine Object.prototype of any realm, but reject class instances and
  // caller-forged look-alike prototypes. All prototype checks stay inside the
  // same exception protection as the value reads, so a hostile accessor or
  // Proxy cannot escape as an exception.
  let keys: (string | symbol)[]
  try {
    const prototype = Object.getPrototypeOf(value as object)
    if (prototype !== null && !isPlainPrototype(prototype))
      return { policy: undefined, issue: 'Color policy must be a plain object' }
    keys = Reflect.ownKeys(value as object)
  } catch {
    return { policy: undefined, issue: 'Color policy must be a plain object' }
  }
  if (keys.some((key) => !['mode', 'untagged'].includes(String(key))))
    return { policy: undefined, issue: 'Unknown color policy field' }
  let mode: unknown
  let untagged: unknown
  try {
    for (const key of ['mode', 'untagged'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor) continue
      // Read a getter once here, then use its fixed value everywhere below.
      if (!('value' in descriptor)) {
        if (typeof descriptor.get !== 'function') return { policy: undefined, issue: 'Color policy fields must be plain values' }
        if (key === 'mode') mode = (descriptor.get as () => unknown).call(value)
        else untagged = (descriptor.get as () => unknown).call(value)
      } else if (key === 'mode') mode = descriptor.value
      else untagged = descriptor.value
    }
  } catch (error) {
    return { policy: undefined, issue: 'Color policy could not be read' }
  }
  if (mode !== 'strict' && mode !== 'report')
    return { policy: undefined, issue: "Color mode must be 'strict' or 'report'" }
  if (untagged !== undefined && untagged !== 'assume-srgb')
    return { policy: undefined, issue: "Color untagged must be 'assume-srgb'" }
  return {
    policy: untagged === 'assume-srgb' ? { mode, untagged } : { mode },
    issue: null,
  }
}

/** Native code signature shared by the `Object` constructor of every realm. */
const NATIVE_OBJECT_SOURCE = Function.prototype.toString.call(Object)

/**
 * A native realm's `Object.prototype` is recognisable from the constructor it
 * owns: the realm's own `Object` function, whose own `prototype` is that very
 * object and whose native code signature is the same as our `Object`. Frozen
 * realms only change writable/configurable flags on static methods, so those
 * mutable flags are deliberately not compared. A caller-made function can
 * point `prototype` back at a copied look-alike but cannot be native code.
 * Only OUR descriptors and native `Function.prototype.toString` are used: no
 * untrusted accessor or function is read or called; caller wraps this in
 * exception protection.
 */
function isPlainPrototype(prototype: object): boolean {
  if (Object.getPrototypeOf(prototype) !== null) return false
  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value
  if (typeof constructor !== 'function') return false
  const ownPrototype = Object.getOwnPropertyDescriptor(constructor, 'prototype')
  if (!ownPrototype || ownPrototype.value !== prototype ||
      ownPrototype.writable !== false || ownPrototype.enumerable !== false ||
      ownPrototype.configurable !== false) return false
  return Function.prototype.toString.call(constructor) === NATIVE_OBJECT_SOURCE
}

/** Compatible pure check: absence is only valid at the public run option, not
 * as a policy value itself. */
export function checkColorPolicy(value: unknown): string | null {
  return value === undefined ? 'Color policy must be an object' : snapshotColorPolicy(value).issue
}

/** Document-change reasons are untrusted free-form external text: they can
 * name a local PSD file anywhere in the string, in a drive-relative, UNC,
 * Windows or POSIX form. Only one fixed, safe summary is ever reported back. */
export function safeDocumentChangeReason(_value: unknown): string {
  return 'Document changed during pipeline execution'
}

const own = (value: object, key: string): boolean => Object.hasOwn(value, key)

/** Keep only contract fields, rejecting malformed and contradictory receipts. */
export function normalizeEvidence(value: unknown): ColorEvidence {
  // Only absence (or undefined) means a legacy renderer brought no receipt.
  // An explicit null is a malformed receipt, not a missing one (RFC l.89).
  if (value === undefined) return { ...MISSING_EVIDENCE }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidEvidence()
  const item = value as Record<string, unknown>
  const state = item.state
  // A foreign feature (for example #6 text) may attach its own receipt to the
  // same raster. Recognised extension fields are ignored; unknown keys are
  // rejected so a contradictory or malformed colour receipt cannot pass.
  const expected: Record<string, readonly string[]> = {
    converted: ['state', 'output'],
    'already-srgb': ['state', 'output'],
    untagged: ['state', 'basis'],
    unknown: ['state', 'reason', 'engineCode'],
    failed: ['state', 'reason', 'engineCode'],
  }
  if (typeof state !== 'string' || !own(expected, state)) return invalidEvidence()
  if (Object.keys(item).some((key) => !expected[state]!.includes(key) && key !== 'text')) return invalidEvidence()
  if (state === 'converted' || state === 'already-srgb') {
    if (item.output !== 'srgb') return invalidEvidence()
    return { state, output: 'srgb' }
  }
  if (state === 'untagged') {
    if (item.basis !== 'source-bytes' && item.basis !== 'host-document') return invalidEvidence()
    return { state, basis: item.basis }
  }
  if (state === 'unknown' || state === 'failed') {
    if (typeof item.reason !== 'string' || !item.reason) return invalidEvidence()
    if (own(item, 'engineCode') && engineCodeOf(item.engineCode) === undefined)
      return invalidEvidence()
    const engineCode = own(item, 'engineCode') ? engineCodeOf(item.engineCode) : undefined
    // Receipt reasons are untrusted free-form engine text: keep only a short
    // plain reason, never a host path or raw error message (RFC l.91/98).
    const reason = safeReason(item.reason, engineCode)
    return engineCode ? { state, reason, engineCode } : { state, reason }
  }
  return invalidEvidence()
}

function invalidEvidence(): ColorEvidence {
  return { state: 'unknown', reason: COLOR_INVALID_EVIDENCE }
}

export interface ColorVerdict {
  readonly decision: ColorDecision
  readonly diagnostic?: ColorDiagnostic
  readonly blocked: boolean
  /** Result status when a strict or hard failure blocks this target. */
  readonly status?: 'rejected' | 'failed'
}

/** One target's colour admission, applied before any common edit or encode. */
export function decideColor(
  policy: ColorPolicy,
  value: ColorEvidence,
  source: ColorSource | undefined,
): ColorVerdict {
  if (source === 'invalid') return blocked(COLOR_INVALID_PROFILE, 'failed')
  if ('reason' in value && value.reason === COLOR_INVALID_EVIDENCE) return blocked(COLOR_INVALID_EVIDENCE, 'failed')
  if (value.state === 'untagged' && source === 'icc') return blocked(COLOR_INVALID_EVIDENCE, 'failed')
  if (value.state === 'failed') return blocked(COLOR_CONVERSION_FAILED, 'failed')
  if (value.state === 'converted' || value.state === 'already-srgb') return { decision: 'srgb', blocked: false }
  if (value.state === 'untagged') {
    if (policy.untagged === 'assume-srgb')
      return { decision: 'assumed-srgb', diagnostic: { code: COLOR_ASSUMED_SRGB, severity: 'info' }, blocked: false }
    return policy.mode === 'strict'
      ? blocked(COLOR_UNTAGGED, 'rejected')
      : { decision: 'unmarked', diagnostic: { code: COLOR_UNTAGGED, severity: 'warning' }, blocked: false }
  }
  return policy.mode === 'strict'
    ? blocked(COLOR_UNCONFIRMED, 'rejected')
    : { decision: 'unmarked', diagnostic: { code: COLOR_UNCONFIRMED, severity: 'warning' }, blocked: false }
}

function blocked(code: string, status: 'rejected' | 'failed'): ColorVerdict {
  return { decision: 'blocked', diagnostic: { code, severity: 'error' }, blocked: true, status }
}

/** Source hint from the current Psd's image resources, only when colour is enabled. */
export function colorSourceOf(psd: unknown): ColorSource {
  if (!psd || typeof psd !== 'object') return 'unknown'
  const resources = (psd as { imageResources?: unknown }).imageResources
  if (resources === undefined || resources === null) return 'absent'
  if (typeof resources !== 'object') return 'invalid'
  const item = resources as { iccProfile?: unknown; iccUntaggedProfile?: unknown }
  const profile = item.iccProfile
  if (profile !== undefined) {
    if (!(profile instanceof Uint8Array) || profile.length === 0 || item.iccUntaggedProfile === true)
      return 'invalid'
    return 'icc'
  }
  return 'absent'
}

/** Structured engine failure codes that carry a partial colour receipt. */
export const COLOR_FAILURE_CODES: readonly string[] = ['COLOR_CONVERSION_FAILED']
/** A valid engine code is one opaque token, so it cannot smuggle host paths or raw reasons. */
const ENGINE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/

/** Keep a valid opaque engine error code; never replace it with the generic code (RFC l.91/94/98). */
export function engineCodeOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || !ENGINE_CODE.test(value)) return undefined
  return value === COLOR_CONVERSION_FAILED ? undefined : value
}

/** Free-form engine text is untrusted: it can contain host paths or raw reasons.
 * Short plain text such as "ICC matrix singular" is safe to keep; anything with
 * path separators, control characters or unusual punctuation is dropped. */
const looksUntrusted = (text: string): boolean => !/^[A-Za-z0-9 _.,:;'()+=~-]{1,80}$/.test(text)

/** Human-readable reason without ICC bytes, pixels or host paths. */
export function sanitizeReason(value: unknown): string {
  const text = typeof value === 'string' ? value : 'Color conversion failed'
  return text.replace(/[\r\n\t]+/g, ' ').slice(0, 200) || 'Color conversion failed'
}

/** One short, safe reason shared by a receipt, its record and its diagnostic. */
export function safeReason(value: unknown, engineCode: string | undefined): string {
  const reason = sanitizeReason(value)
  return looksUntrusted(reason) ? engineCode ?? COLOR_CONVERSION_FAILED : reason
}

/** Extract a failed colour receipt from a structured render error, if one exists. */
export function failedEvidenceFrom(error: unknown): ColorEvidence | undefined {
  if (!error || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  if (typeof code !== 'string' || !COLOR_FAILURE_CODES.includes(code)) return undefined
  const value = (error as { colorEvidence?: unknown }).colorEvidence
  const normalized = normalizeEvidence(value)
  return normalized.state === 'failed'
    ? normalized
    : { state: 'failed', reason: safeFailureReason(error, undefined), ...withCode(engineCodeOf((error as { engineCode?: unknown }).engineCode)) }
}

const withCode = (engineCode: string | undefined) => engineCode ? { engineCode } : {}

/** Only an opaque engine code or a short, plain reason is trusted; a raw engine
 * message can hold a local PSD path and never crosses this boundary. RFC l.98
 * requires the sanitized message as the reason even when an engine code is
 * available: keep the code in engineCode and take a trusted non-empty message
 * first, falling back to the code or generic code only when it is unsafe. */
export function safeFailureReason(error: unknown, evidence: ColorEvidence | undefined): string {
  const engineCode = engineCodeOf((error as { engineCode?: unknown })?.engineCode) ??
    engineCodeOf(evidence && 'engineCode' in evidence ? evidence.engineCode : undefined)
  if (evidence && 'reason' in evidence) return safeReason(evidence.reason, engineCode)
  const message = (error as { message?: unknown })?.message
  if (typeof message === 'string' && message.trim()) return safeReason(message, engineCode)
  return engineCode ?? COLOR_CONVERSION_FAILED
}

/** One safe reason for both the failed record and its diagnostic: a generic
 * placeholder never hides a valid opaque engine code (RFC l.91/94/98). */
export function safeFailureReasonFor(error: unknown, evidence: ColorEvidence | undefined): string {
  const reason = safeFailureReason(error, evidence)
  if (reason !== COLOR_CONVERSION_FAILED) return reason
  return engineCodeOf((error as { engineCode?: unknown })?.engineCode) ??
    (evidence && 'engineCode' in evidence ? engineCodeOf(evidence.engineCode) : undefined) ?? reason
}


/** Append exactly one failed record for the current target, never a duplicate. */
export function appendFailedRecord(
  records: ColorRecord[],
  targetIndex: number,
  evidence: ColorEvidence,
): ColorRecord[] {
  if (records.some((record) => record.targetIndex === targetIndex)) return records
  return [...records, { targetIndex, evidence, decision: 'blocked' }]
}

export const SKIPPED_RECORD = (targetIndex: number, value: ColorEvidence): ColorRecord =>
  ({ targetIndex, evidence: value, decision: 'skipped' })
