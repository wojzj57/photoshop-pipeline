import type { Psd } from 'ag-psd'
import { densityIssues, type PixelResolution } from '@photoshop-pipeline/image/schema'
import type {
  Diagnostic,
  LayerType,
  Locator,
  Output,
  Pipeline,
  Rect,
  SelectionCandidate,
  SelectionInfo,
  Selector,
} from './schema.js'
import {
  indexPsd,
  resolveLayer,
  type IndexedDocument,
  type IndexedLayer,
  type LayerRef,
} from './document.js'
import { compilePattern } from './pattern.js'
import { resolveVectorRect } from './vector-frame.js'

export type RenderAction =
  | { readonly show: LayerRef }
  | { readonly hide: LayerRef }
  | { readonly merge: true }
  | { readonly convertToSmartObject: true }

export interface PlannedTarget {
  output: Output
  layer: LayerRef
  name: string
  layerId: string
  inside: LayerRef[]
  source: 'layer' | 'smartObjectCanvas'
  area: Rect
  marker?: LayerRef
  index: number
  prepare: RenderAction[]
  /** Physical density of the original pixels, unit always PPI. */
  sourceResolution?: PixelResolution
  /** #5 source hint from the document that actually owns this target. */
  colorSource?: 'icc' | 'absent' | 'unknown' | 'invalid'
}

export interface ColorPlanOptions {
  readonly colorSource?: boolean
}

/** #5: inspect one Psd's colour resources without rereading any file bytes. */
export function colorSourceOf(psd: Psd): PlannedTarget['colorSource'] {
  const resources = psd.imageResources as { iccProfile?: unknown; iccUntaggedProfile?: unknown } | undefined
  // A missing imageResources block means no ICC was seen in this Psd; only an
  // unreadable resource block (or a direct image decode) is 'unknown'.
  if (resources === undefined || resources === null) return 'absent'
  if (typeof resources !== 'object') return 'invalid'
  const profile = resources.iccProfile
  if (profile !== undefined) {
    if (!(profile instanceof Uint8Array) || profile.length === 0 || resources.iccUntaggedProfile === true)
      return 'invalid'
    return 'icc'
  }
  return 'absent'
}

/** Resolve the owning document for a source hint, including inner smart-object canvases. */
function colorOwner(
  scope: Scope,
  layer: IndexedLayer,
  source: PlannedTarget['source'],
): IndexedDocument | undefined {
  if (source === 'layer') return scope.document
  return layer.contents?.psd ? layer.contents : undefined
}

function applyColorSource(
  target: PlannedTarget,
  scope: Scope,
  layer: IndexedLayer,
  enabled: boolean,
): void {
  if (!enabled) return
  // An embedded PNG/JPEG canvas is decoded without the engine: no trustworthy source.
  if (target.source === 'smartObjectCanvas' && (layer.image || !layer.contents)) {
    target.colorSource = 'unknown'
    return
  }
  const owner = colorOwner(scope, layer, target.source)
  target.colorSource = owner ? colorSourceOf(owner.psd as Psd) : 'unknown'
}

export interface Plan {
  diagnostics: Diagnostic[]
  targets: PlannedTarget[]
}

interface Located {
  layer: IndexedLayer
  path: string
  segments: string[]
  effectiveVisible: boolean
  /** First closed switch (self or an ancestor), in the current document. */
  hiddenBy?: Located
}
type Scope = { document: IndexedDocument; inside: LayerRef[] }
interface ScopeBounds {
  within?: LayerRef
  exclude: LayerRef[]
  effectiveVisibleOnly: boolean
}
const NO_BOUNDS: ScopeBounds = { exclude: [], effectiveVisibleOnly: false }
type SelectResult = { match?: Located; missing: boolean; bounds?: ScopeBounds; stop?: boolean }
/**
 * Per-output, per-instance result of a repeated selection. The query is cached
 * by its interpolated selector MINUS the fixed boundaries, so fixed markers and
 * repeated interpolation results report their full candidate set only once. A
 * boundary failure is fatal; a marker query failure only blocks dependent frame
 * lookups.
 */
interface QueryCacheEntry {
  result: SelectResult
  failed: boolean
  fatal: boolean
}
type QueryCache = Map<string, QueryCacheEntry>
/**
 * The one resolved boundary set of a `with` selector, kept once for all its
 * interpolations. Its identity is the isolation token for a query cache: a
 * cache never outlives the scope object it was created for.
 */
interface ScopeCache {
  /** Identity of the fixed boundary declaration, serialized only once. */
  key: string
  bounds?: ScopeBounds
  failed: boolean
}
type LayerIndex = {
  byName: Map<string, Located[]>
  byPath: Map<string, Located[]>
  byLayer: Map<IndexedLayer, Located>
}
type IndexCache = WeakMap<IndexedDocument, LayerIndex>
/** Where a selection was declared and the instance chain it was resolved in. */
interface SelectionContext {
  at: string
  inside: LayerRef[]
  outputId?: string
  /** Cache of repeated selections for one output/instance; scoped outputs use
   * one cache per resolved boundary set so no result crosses a scope change. */
  queries?: QueryCache
  /** Fixed boundary resolution shared by interpolations of the same `with`. */
  scope?: ScopeCache
}

function indexFor(document: IndexedDocument, cache: IndexCache): LayerIndex {
  const previous = cache.get(document)
  if (previous) return previous
  const index: LayerIndex = { byName: new Map(), byPath: new Map(), byLayer: new Map() }
  // The document index already visits parents before their children in panel order.
  const path: string[] = []
  const hiddenAt: (Located | undefined)[] = []
  for (const layer of document.layers.values()) {
    const depth = layer.ref.indices.length - 1
    path.length = depth
    path.push(layer.name)
    const segments = [...path]
    // Root starts open; a child inherits the first closed switch of its parent.
    const inherited = depth > 0 ? hiddenAt[depth - 1] : undefined
    const entry: Located = {
      layer,
      path: segments.join('/'),
      segments,
      effectiveVisible: !inherited && !layer.layer.hidden,
    }
    // Keep the first closed switch at each depth while descending in panel order.
    const closure = inherited ?? (layer.layer.hidden ? entry : undefined)
    hiddenAt[depth] = closure
    if (closure) entry.hiddenBy = closure
    index.byLayer.set(layer, entry)
    const add = (map: Map<string, Located[]>, key: string) => {
      const list = map.get(key)
      if (list) list.push(entry)
      else map.set(key, [entry])
    }
    add(index.byName, layer.name)
    add(index.byPath, JSON.stringify(segments))
  }
  cache.set(document, index)
  return index
}

function types(type: Selector['type'] | undefined): readonly LayerType[] | undefined {
  return type === undefined ? undefined : Array.isArray(type) ? type : [type]
}

function selectorDescription(selector: Selector | Locator): string {
  return selector.path ?? selector.name ?? '<missing selector>'
}

/** Escape literal slashes in a layer name so a displayed path stays unambiguous. */
function readablePath(segments: readonly string[]): string {
  return segments.map((name) => name.replaceAll('/', '\\/')).join('/')
}

function readable(entry: Located): string {
  return `${readablePath(entry.segments)} [${entry.layer.ref.indices.join(',')}]`
}

function describeCandidates(entries: readonly Located[], hiddenBy = false): string {
  return entries
    .map((entry) =>
      hiddenBy && entry.hiddenBy
        ? `${readable(entry)} (hidden by ${readable(entry.hiddenBy)})`
        : readable(entry),
    )
    .join(', ')
}

function candidate(entry: Located, hiddenBy = false): SelectionCandidate {
  return {
    path: [...entry.segments],
    ref: entry.layer.ref,
    ...(hiddenBy && entry.hiddenBy ? { hiddenBy: entry.hiddenBy.layer.ref } : {}),
  }
}

function selectionInfo(context: SelectionContext, entries: readonly Located[], hiddenBy = false): SelectionInfo {
  return {
    at: context.at,
    inside: [...context.inside],
    candidates: entries.map((entry) => candidate(entry, hiddenBy)),
  }
}

function report(
  diagnostics: Diagnostic[],
  severity: Diagnostic['severity'],
  code: string,
  message: string,
  outputId?: string,
  layerId?: string,
  path?: string,
  selection?: SelectionInfo,
): void {
  diagnostics.push({
    severity,
    code,
    message,
    ...(outputId ? { outputId } : {}),
    ...(layerId ? { layerId } : {}),
    ...(path ? { path } : {}),
    ...(selection ? { selection } : {}),
  })
}

/** Report a selection failure with its config location, instance chain and candidates. */
function selectionError(
  diagnostics: Diagnostic[],
  code: string,
  message: string,
  entries: readonly Located[],
  context: SelectionContext,
  extra: { layerId?: string; path?: string; hiddenBy?: boolean } = {},
): void {
  const details = describeCandidates(entries, extra.hiddenBy)
  report(
    diagnostics,
    'error',
    code,
    details ? `${message}: ${details}` : message,
    context.outputId,
    extra.layerId,
    extra.path,
    selectionInfo(context, entries, extra.hiddenBy),
  )
}

/** True when indices are inside root's subtree, optionally requiring a strict descendant. */
function inSubtree(indices: readonly number[], root: LayerRef, strict = false): boolean {
  const { indices: prefix } = root
  if (strict ? indices.length <= prefix.length : indices.length < prefix.length) return false
  return prefix.every((index, i) => indices[i] === index)
}

interface Query {
  kind: 'layer' | 'scope'
  description: string
  name?: string
  path?: string
  /** Only for scope boundaries: an authoritative position constraint. */
  ref?: LayerRef
  type?: readonly LayerType[]
  unique: boolean
  required: boolean
  effectiveVisibleOnly: boolean
  within?: LayerRef
  exclude: readonly LayerRef[]
  /** The raw selector path, kept in diagnostics for compatibility. */
  rawPath?: string
}

/** Position, identity, type, switches and uniqueness, in that order. */
function queryDocument(
  document: IndexedDocument,
  index: LayerIndex,
  q: Query,
  diagnostics: Diagnostic[],
  context: SelectionContext,
): SelectResult {
  const locations =
    q.path !== undefined
      ? (index.byPath.get(JSON.stringify(q.path.split('/'))) ?? [])
      : (index.byName.get(q.name!) ?? [])
  const hits =
    q.within || q.exclude.length
      ? locations.filter(
          (entry) =>
            (!q.within || inSubtree(entry.layer.ref.indices, q.within, true)) &&
            !q.exclude.some((root) => inSubtree(entry.layer.ref.indices, root)),
        )
      : locations
  const label = q.kind === 'scope' ? 'Scope' : 'Layer'
  const common = { path: q.rawPath }
  if (!hits.length) {
    if (q.required)
      selectionError(diagnostics, 'LAYER_NOT_FOUND', `${label} not found: ${q.description}`, [], context, common)
    return { missing: true }
  }
  let candidates = hits
  if (q.ref) {
    // Reuse document.ts for complete indices and unique-ID validation; never locate by ID alone.
    let resolved: IndexedLayer | undefined
    try {
      resolved = resolveLayer(document, q.ref)
    } catch {
      // Out of range or a stale ID is a mismatch, not a fresh name lookup.
    }
    candidates = resolved ? hits.filter((entry) => entry.layer === resolved) : []
    if (!candidates.length) {
      selectionError(
        diagnostics,
        'SCOPE_REF_MISMATCH',
        `Scope reference mismatch: ${q.description}`,
        hits,
        context,
        common,
      )
      return { missing: false }
    }
  }
  const typed = q.type ? candidates.filter((entry) => q.type!.includes(entry.layer.type)) : candidates
  if (!typed.length) {
    selectionError(
      diagnostics,
      'TYPE_MISMATCH',
      `Layer type mismatch: ${q.description}`,
      candidates,
      context,
      { ...common, layerId: candidates[0]!.layer.id },
    )
    return { missing: false }
  }
  const visible = q.effectiveVisibleOnly ? typed.filter((entry) => entry.effectiveVisible) : typed
  if (!visible.length) {
    selectionError(diagnostics, 'LAYER_HIDDEN', `Layer hidden: ${q.description}`, typed, context, {
      ...common,
      hiddenBy: true,
    })
    return { missing: false }
  }
  if (q.unique && visible.length > 1) {
    selectionError(diagnostics, 'AMBIGUOUS_LAYER', `Layer is not unique: ${q.description}`, visible, context, common)
    return { missing: false }
  }
  return { match: visible[0], missing: false }
}

/** Resolve within and each declared exclusion root independently in the current document. */
function resolveScope(
  document: IndexedDocument,
  selector: Selector,
  diagnostics: Diagnostic[],
  cache: IndexCache,
  context: SelectionContext,
): ScopeBounds | undefined {
  const index = indexFor(document, cache)
  const boundaries: { locator: Locator; at: string; type?: readonly LayerType[] }[] = []
  if (selector.within) boundaries.push({ locator: selector.within, at: context.at + '.within', type: ['group'] })
  selector.excludeSubtrees?.forEach((locator, i) =>
    boundaries.push({ locator, at: `${context.at}.excludeSubtrees[${i}]` }),
  )
  let within: LayerRef | undefined
  const exclude: LayerRef[] = []
  for (const { locator, at, type } of boundaries) {
    const boundary: SelectionContext = { ...context, at }
    const boundaryStart = diagnostics.length
    const result = queryDocument(
      document,
      index,
      {
        kind: 'scope',
        description: selectorDescription(locator),
        name: locator.name,
        path: locator.path,
        ref: locator.ref,
        type,
        unique: true,
        required: true,
        effectiveVisibleOnly: false,
        exclude: [],
        rawPath: locator.path,
      },
      diagnostics,
      boundary,
    )
    if (!result.match || diagnostics.length > boundaryStart) return undefined
    if (type) within = result.match.layer.ref
    else exclude.push(result.match.layer.ref)
  }
  return { ...(within ? { within } : {}), exclude, effectiveVisibleOnly: selector.effectiveVisibleOnly === true }
}

function assertStates(
  match: Located,
  selector: Selector,
  diagnostics: Diagnostic[],
  context: SelectionContext,
): void {
  const { layer } = match
  const where = match.path
  const shown = readablePath(match.segments)
  const states = [
    [selector.visible, !layer.layer.hidden, 'VISIBLE_MISMATCH', 'Visibility'],
    [selector.locked, layer.locked, 'LOCKED_MISMATCH', 'Lock state'],
    [selector.empty, layer.empty, 'EMPTY_MISMATCH', 'Empty state'],
  ] as const
  for (const [expected, actual, code, label] of states) {
    if (expected === undefined) continue
    if (actual === undefined)
      selectionError(diagnostics, 'UNSUPPORTED', `${label} unavailable: ${shown}`, [match], context, {
        layerId: layer.id,
        path: where,
      })
    else if (expected !== actual)
      selectionError(diagnostics, code, `${label} mismatch: ${shown}`, [match], context, {
        layerId: layer.id,
        path: where,
      })
  }
}

function runSelect(
  document: IndexedDocument,
  selector: Selector,
  diagnostics: Diagnostic[],
  cache: IndexCache,
  context: SelectionContext,
): SelectResult {
  const name = selector.name
  const path = selector.path
  if ((name === undefined && path === undefined) || (name !== undefined && path !== undefined)) {
    selectionError(diagnostics, 'INVALID_SELECTOR', 'Exactly one of name or path is required', [], context)
    return { missing: false }
  }
  const before = diagnostics.length
  let bounds: ScopeBounds | undefined
  let boundaryFailed = false
  const scope = context.scope
  // Each output/instance owns ONE scope object, so the fixed boundary identity
  // is compared by object reference. Serializing the declaration on every query
  // would repeat the O(M) exclusion list N times.
  if (scope && scope.key === context.at) {
    bounds = scope.bounds
    boundaryFailed = scope.failed
  } else {
    bounds = resolveScope(document, selector, diagnostics, cache, context)
    boundaryFailed = !bounds || diagnostics.length > before
    if (scope) {
      scope.key = context.at
      scope.bounds = bounds
      scope.failed = boundaryFailed
      // A different boundary set starts a fresh query cache, so cached results
      // can never carry an earlier scope's exclusions.
      if (context.queries) context.queries = new Map<string, QueryCacheEntry>()
    }
  }
  // A boundary error stops this selection, even when the selector itself is optional.
  if (boundaryFailed || !bounds) return { missing: false, bounds, stop: true }
  const result = queryDocument(
    document,
    indexFor(document, cache),
    {
      kind: 'layer',
      description: selectorDescription(selector),
      name,
      path,
      type: types(selector.type),
      unique: selector.unique !== false,
      required: selector.required !== false,
      effectiveVisibleOnly: bounds.effectiveVisibleOnly,
      ...(bounds.within ? { within: bounds.within } : {}),
      exclude: bounds.exclude,
      rawPath: path,
    },
    diagnostics,
    context,
  )
  if (result.match) assertStates(result.match, selector, diagnostics, context)
  return { ...result, bounds }
}

/** Cache repeated queries of one output/instance; report each public failure once. */
function select(
  document: IndexedDocument,
  selector: Selector,
  diagnostics: Diagnostic[],
  cache: IndexCache,
  context: SelectionContext,
): SelectResult {
  const queries = context.queries
  if (!queries) return runSelect(document, selector, diagnostics, cache, context)
  // Fixed boundaries are resolved and stored once in `context.scope`; each new
  // resolution replaces `context.queries`, so the cache identity already encodes
  // the full exclusion list. The key only holds the varying selector. Otherwise
  // N interpolations x M exclusion roots would serialize and store a
  // product-sized string once per distinct query.
  const { within, excludeSubtrees, effectiveVisibleOnly, ...varying } = selector
  const key = JSON.stringify([context.at, varying])
  const entry = queries.get(key)
  // A repeated query never allocates candidates again. A failed one only blocks
  // its dependent item; an earlier successful result can still be used.
  if (entry) return entry.failed ? { missing: false, stop: entry.fatal } : entry.result
  const before = diagnostics.length
  const result = runSelect(document, selector, diagnostics, cache, context)
  queries.set(key, {
    result,
    failed: diagnostics.length > before,
    fatal: !!result.stop,
  })
  return result
}

function enter(
  root: IndexedDocument,
  selectors: Selector | Selector[] | undefined,
  diagnostics: Diagnostic[],
  cache: IndexCache,
  base: string,
  outputId?: string,
): Scope | undefined {
  let document = root
  const inside: LayerRef[] = []
  const steps = selectors === undefined ? [] : Array.isArray(selectors) ? selectors : [selectors]
  for (const [i, selector] of steps.entries()) {
    const at = Array.isArray(selectors) ? `${base}.inside[${i}]` : `${base}.inside`
    const context: SelectionContext = { at, inside: [...inside], outputId }
    const before = diagnostics.length
    const result = select(document, selector, diagnostics, cache, context)
    if (!result.match || diagnostics.length > before) return undefined
    const { layer } = result.match
    const path = result.match.path
    const shown = readablePath(result.match.segments)
    if (layer.type !== 'smartObject') {
      selectionError(diagnostics, 'INVALID_INSIDE', `Expected a smart object: ${shown}`, [result.match], context, {
        layerId: layer.id,
        path,
      })
      return undefined
    }
    if (!layer.contents) {
      selectionError(
        diagnostics,
        'UNSUPPORTED',
        `Smart object contents unavailable: ${shown}`,
        [result.match],
        context,
        { layerId: layer.id, path },
      )
      return undefined
    }
    inside.push(layer.ref)
    document = layer.contents
  }
  return { document, inside }
}

function selectedChildren(
  container: IndexedLayer,
  document: IndexedDocument,
  each: NonNullable<Output['each']>,
  bounds: ScopeBounds,
  diagnostics: Diagnostic[],
  cache: IndexCache,
  outputId: string,
): IndexedLayer[] {
  const index = indexFor(document, cache)
  const mode = each.mode ?? 'children'
  const candidates: IndexedLayer[] = []
  function visit(group: IndexedLayer): void {
    if (!group.layer.children) {
      report(diagnostics, 'error', 'UNSUPPORTED', 'Children unavailable: ' + group.name, outputId, group.id)
      return
    }
    for (const raw of [...group.layer.children].reverse()) {
      const layer = document.layers.get(raw)!
      if (each.visibleOnly && layer.layer.hidden) continue
      // Output exclusions prune whole branches; effective visibility includes ancestors.
      if (bounds.exclude.some((root) => inSubtree(layer.ref.indices, root))) continue
      if (bounds.effectiveVisibleOnly && !index.byLayer.get(layer)?.effectiveVisible) continue
      candidates.push(layer)
      if (mode !== 'children' && layer.type === 'group') visit(layer)
    }
  }
  visit(container)
  const allowed = types(each.type)
  const pattern = each.match ?? each.include
  const include = pattern ? compilePattern(pattern) : undefined
  const exclude = each.exclude ? compilePattern(each.exclude) : undefined
  return candidates.filter((layer) => {
    if (mode === 'leaves' && layer.type === 'group') return false
    if (allowed && !allowed.includes(layer.type)) return false
    if (include && !include(layer.name)) return false
    if (exclude?.(layer.name)) return false
    return true
  })
}

function validRect(rect: Rect): boolean {
  return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0
}

/**
 * One marker selection, shared with #2's explicit vector frame branch.
 * #2 can compare target.ref with match.layer.ref (and their paths) in the same
 * instance before checking pixel bounds; no new public query service is needed.
 */
interface MarkerSelection {
  scope: Scope
  target: IndexedLayer
  match: Located
}

/** Resolve a `with` marker independently of the target's scope, type or switches. */
function selectMarker(
  withValue: string | Selector,
  vectorRect: boolean,
  target: IndexedLayer,
  scope: Scope,
  diagnostics: Diagnostic[],
  cache: IndexCache,
  context: SelectionContext,
): MarkerSelection | null | undefined {
  let markerSelector: Selector
  if (typeof withValue === 'string') {
    const value = withValue.replaceAll('{name}', () => target.name)
    markerSelector = value.includes('/') ? { path: value } : { name: value }
  } else
    markerSelector = {
      ...withValue,
      ...(withValue.name ? { name: withValue.name.replaceAll('{name}', () => target.name) } : {}),
      ...(withValue.path ? { path: withValue.path.replaceAll('{name}', () => target.name) } : {}),
    }
  const before = diagnostics.length
  // Cache by the interpolated selector minus its fixed boundaries, so repeated
  // interpolation results are also shared while distinct queries stay independent.
  // `context.queries` is replaced whenever the resolved boundary set changes.
  const markerContext: SelectionContext = {
    ...context,
    at: context.at + (vectorRect ? '.with.vectorRect' : '.with'),
  }
  const result = select(scope.document, markerSelector, diagnostics, cache, markerContext)
  if (result.stop) return null
  if (!result.match || diagnostics.length > before) return undefined
  return { scope, target, match: result.match }
}

/** #2: refuse to composite a marker that is the target or lives inside it. */
function overlapsTarget({ target, match }: MarkerSelection): boolean {
  const { indices } = target.ref
  const marker = match.layer.ref.indices
  return indices.length <= marker.length && indices.every((index, i) => index === marker[i])
}

/** Locatable detail for a frame failure: inside chain, target identity and marker panel order. */
function vectorFrameContext(selection: MarkerSelection, context: SelectionContext): string {
  const { target, match } = selection
  const chain = [...context.inside, target.ref].map((ref) => ref.indices.join('.')).join(' > ')
  return ` inside [${chain}]; target ${target.name} [${target.ref.indices.join(',')}]` +
    `; marker ${readablePath(match.segments)} panel #${match.layer.ref.indices.at(-1)}`
}

/** Ordinary frame: the selected marker's bounds. #2 branches here for vector geometry. */
function frameFromMarker(
  { target, match }: MarkerSelection,
  diagnostics: Diagnostic[],
  context: SelectionContext,
): { area?: Rect; marker?: IndexedLayer } {
  if (match.layer.bounds && validRect(match.layer.bounds))
    return { area: match.layer.bounds, marker: match.layer }
  // The marker was already selected; this is a frame failure, not a selection failure.
  // Keep the baseline's top-level target identity, and express the marker via candidates.
  selectionError(
    diagnostics,
    'UNSUPPORTED',
    `Marker bounds unavailable for ${readablePath(match.segments)}`,
    [match],
    { ...context, at: context.at + '.with' },
    { layerId: target.id, path: match.path },
  )
  return {}
}

/** #2: report the first geometry/identity failure against the marker's indexed layer. */
function vectorFrameIssue(
  code: string,
  message: string,
  selection: MarkerSelection,
  context: SelectionContext,
  diagnostics: Diagnostic[],
): void {
  const { match } = selection
  report(
    diagnostics,
    'error',
    code,
    `${message}; marker ${readablePath(match.segments)}${vectorFrameContext(selection, context)}`,
    context.outputId,
    match.layer.id,
    match.path,
  )
}

/** #2: explicit vector frame branch, before any pixel bounds are consulted. */
function frameFromVectorRect(
  selection: MarkerSelection,
  diagnostics: Diagnostic[],
  context: SelectionContext,
): { area?: Rect; marker?: IndexedLayer } {
  if (overlapsTarget(selection)) {
    vectorFrameIssue(
      'VECTOR_FRAME_OVERLAP',
      `target ${readablePath(selection.match.segments)} would composite its own marker`,
      selection,
      context,
      diagnostics,
    )
    return {}
  }
  const result = resolveVectorRect(selection.match.layer, selection.scope.document.psd)
  if ('area' in result) return { area: result.area, marker: selection.match.layer }
  vectorFrameIssue(result.code, result.message, selection, context, diagnostics)
  return {}
}

function resolveArea(
  withValue: Output['with'],
  layer: IndexedLayer,
  scope: Scope,
  diagnostics: Diagnostic[],
  cache: IndexCache,
  context: SelectionContext,
): { area?: Rect; marker?: IndexedLayer; stop?: boolean } {
  const { document } = scope
  const outputId = context.outputId!
  const unsupported = (description: string): { area?: Rect; marker?: IndexedLayer } => {
    report(diagnostics, 'error', 'UNSUPPORTED', description, outputId, layer.id)
    return {}
  }
  const stop = () => ({ stop: true })
  if (withValue === undefined || withValue === 'bounds')
    return layer.bounds && validRect(layer.bounds)
      ? { area: layer.bounds }
      : unsupported(`Bounds unavailable for ${layer.name}`)
  if (withValue === 'document')
    return { area: { x: 0, y: 0, width: document.psd.width, height: document.psd.height } }
  if (withValue === 'smartObjectCanvas') {
    const canvas = layer.contents?.psd ?? layer.size
    if (layer.type !== 'smartObject' || !canvas)
      return unsupported(`Smart object canvas unavailable for ${layer.name}`)
    return { area: { x: 0, y: 0, width: canvas.width, height: canvas.height } }
  }
  if (typeof withValue === 'object' && 'x' in withValue)
    return validRect(withValue) ? { area: withValue } : unsupported(`Invalid export area for ${layer.name}`)
  // The outer key only expresses which frame lookup to use; the inner value is
  // still a #1 selector with the same interpolation, scope and candidate rules.
  const vectorRect = !!withValue && typeof withValue === 'object' && 'vectorRect' in withValue
  const marker = selectMarker(
    vectorRect ? withValue.vectorRect : withValue as string | Selector,
    vectorRect,
    layer,
    scope,
    diagnostics,
    cache,
    context,
  )
  // A cached public-boundary failure stops every item depending on that boundary.
  if (marker === null) return stop()
  // No successful marker selection means no frame lookup at all.
  if (!marker) return {}
  return vectorRect
    ? frameFromVectorRect(marker, diagnostics, context)
    : frameFromMarker(marker, diagnostics, context)
}

const PHYSICAL_PNG = /\.png$/i

/** Resolve the source document for a planned target without rereading the index asynchronously. */
function resolutionSource(
  scope: Scope,
  layer: IndexedLayer,
  source: PlannedTarget['source'],
): IndexedDocument | undefined {
  if (source === 'layer') return scope.document
  const contents = layer.contents?.psd
  return contents ? layer.contents : undefined
}

function pngResolution(
  output: Output,
  target: PlannedTarget,
  scope: Scope,
  layer: IndexedLayer,
  diagnostics: Diagnostic[],
): void {
  const files = output.variants ? output.variants.map((v) => v.file) : [output.file!]
  if (!files.some((file) => PHYSICAL_PNG.test(file))) return
  // Distinguish same-ID layers in different documents by the inside/target index chain.
  const where =
    [...target.inside, layer.ref].map((ref) => ref.indices.join('.')).join(' > ') +
    ' (' + layer.name + ')'
  const location = (reason: string) => reason + ' at ' + where
  const document = resolutionSource(scope, layer, target.source)
  if (!document) {
    report(
      diagnostics,
      'warning',
      'PNG_RESOLUTION_MISSING',
      location('Resolution source document unavailable'),
      output.id,
      layer.id,
    )
    return
  }
  const info = document.psd.imageResources?.resolutionInfo
  if (info === undefined) {
    report(
      diagnostics,
      'warning',
      'PNG_RESOLUTION_MISSING',
      location('No PSD resolution resource'),
      output.id,
      layer.id,
    )
    return
  }
  if (info === null) {
    report(
      diagnostics,
      'error',
      'PNG_RESOLUTION_INVALID',
      location('Invalid PSD resolution (resolution resource is null; x, y densities missing)'),
      output.id,
      layer.id,
    )
    return
  }
  // Display-unit flags are ignored: ag-psd always reports both numbers in PPI.
  const resolution: PixelResolution = {
    x: { value: info.horizontalResolution as number, unit: 'PPI' },
    y: { value: info.verticalResolution as number, unit: 'PPI' },
  }
  // One diagnostic lists every affected axis, including PNG-range conversion errors.
  const issues = densityIssues(resolution)
  if (issues.length) {
    report(
      diagnostics, 'error', 'PNG_RESOLUTION_INVALID',
      location('Invalid PSD resolution (' + issues.join('; ') + ')'),
      output.id, layer.id,
    )
    return
  }
  target.sourceResolution = resolution
}

function prepareFor(
  output: Output,
  document: IndexedDocument,
  diagnostics: Diagnostic[],
  cache: IndexCache,
  context: SelectionContext,
): RenderAction[] | undefined {
  const actions: RenderAction[] = []
  for (const [i, action] of (output.prepare ?? []).entries()) {
    if ('show' in action || 'hide' in action) {
      const kind = 'show' in action ? 'show' : 'hide'
      const selector = 'show' in action ? action.show : action.hide
      const at = `${context.at}.prepare[${i}].${kind}`
      const before = diagnostics.length
      const result = select(document, selector, diagnostics, cache, { ...context, at })
      if (result.missing && selector.required === false) continue
      const target = result.match
      if (!target || diagnostics.length > before) return undefined
      actions.push(kind === 'show' ? { show: target.layer.ref } : { hide: target.layer.ref })
    } else if ('merge' in action) actions.push({ merge: true })
    else if ('convertToSmartObject' in action) actions.push({ convertToSmartObject: true })
  }
  return actions
}

export function planPipeline(pipeline: Pipeline, psd: Psd, options: ColorPlanOptions = {}): Plan {
  const diagnostics: Diagnostic[] = []
  const targets: PlannedTarget[] = []
  const cache: IndexCache = new WeakMap()
  const root = indexPsd(psd)
  if (pipeline.rules?.canvas?.width !== undefined && pipeline.rules.canvas.width !== psd.width)
    report(
      diagnostics,
      'error',
      'CANVAS_WIDTH',
      `Expected canvas width ${pipeline.rules.canvas.width}, got ${psd.width}`,
    )
  if (pipeline.rules?.canvas?.height !== undefined && pipeline.rules.canvas.height !== psd.height)
    report(
      diagnostics,
      'error',
      'CANVAS_HEIGHT',
      `Expected canvas height ${pipeline.rules.canvas.height}, got ${psd.height}`,
    )
  for (const [i, rule] of (pipeline.rules?.layers ?? []).entries()) {
    const base = `rules.layers[${i}]`
    const scope = enter(root, rule.inside, diagnostics, cache, base)
    if (scope) select(scope.document, rule, diagnostics, cache, { at: base, inside: scope.inside })
  }
  for (const [i, output] of pipeline.outputs.entries()) {
    const base = `outputs[${i}]`
    const scope = enter(root, output.inside, diagnostics, cache, base, output.id)
    if (!scope) continue
    const context: SelectionContext = {
      at: base,
      inside: scope.inside,
      outputId: output.id,
      ...(output.with && (typeof output.with === 'string' || !('x' in output.with))
        ? { queries: new Map<string, QueryCacheEntry>() }
        : {}),
      ...(output.with && typeof output.with === 'object' && !('x' in output.with)
        ? { scope: { key: '', failed: false } }
        : {}),
    }
    const before = diagnostics.length
    const target = select(scope.document, output, diagnostics, cache, context)
    if (target.missing || !target.match || diagnostics.length > before) continue
    if (output.each && target.match.layer.type !== 'group') {
      report(
        diagnostics,
        'error',
        'INVALID_EACH',
        `Expected a group for each: ${readablePath(target.match.segments)}`,
        output.id,
        target.match.layer.id,
      )
      continue
    }
    const layers = output.each
      ? selectedChildren(
          target.match.layer,
          scope.document,
          output.each,
          target.bounds ?? NO_BOUNDS,
          diagnostics,
          cache,
          output.id,
        )
      : [target.match.layer]
    if (diagnostics.length > before) continue
    const prepare = prepareFor(output, scope.document, diagnostics, cache, context)
    if (!prepare) continue
    // Only hiding layers is guaranteed to leave a known-empty target empty.
    const canSkipEmpty = output.onEmpty !== 'export' && prepare.every((item) => 'hide' in item)
    let stopped = false
    let index = 0
    for (const layer of layers) {
      index++
      if (layer.empty === true && canSkipEmpty) {
        report(
          diagnostics,
          output.onEmpty === 'error' ? 'error' : 'warning',
          'EMPTY_LAYER',
          `Layer has no visible pixels: ${layer.name}`,
          output.id,
          layer.id,
        )
        continue
      }
      const count = diagnostics.length
      // A fatal public boundary has already been reported once. Keep enumerating
      // so later independently known-empty layers still emit their diagnostics;
      // only frame lookup for this item is stopped.
      const resolved = stopped
        ? { area: undefined, marker: undefined, stop: false }
        : resolveArea(output.with, layer, scope, diagnostics, cache, context)
      const { area, marker } = resolved
      if (resolved.stop) stopped = true
      if (stopped) continue
      if (!area || diagnostics.length > count) continue
      const target: PlannedTarget = {
        output,
        layer: layer.ref,
        name: layer.name,
        layerId: layer.id,
        inside: [...scope.inside],
        source: output.with === 'smartObjectCanvas' ? 'smartObjectCanvas' : 'layer',
        area,
        ...(marker ? { marker: marker.ref } : {}),
        index,
        prepare,
      }
      targets.push(target)
      applyColorSource(target, scope, layer, options.colorSource === true)
      if (output.preservePngResolution === true)
        pngResolution(output, target, scope, layer, diagnostics)
    }
  }
  return { diagnostics, targets }
}
