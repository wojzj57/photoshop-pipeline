import { readPsd, type Layer as PsdLayer, type LayerMaskData, type Psd } from 'ag-psd'
import {
  indexPsd,
  resolveLayer,
  watchDocument,
  MAX_SINGLE_EMBEDDED_BYTES,
  type Diagnostic,
  type IndexedDocument,
  type LayerRef,
  type Rect,
} from '@photoshop-pipeline/core'
import { assertRaster, decodeImage, validDimensions, type Raster } from '@photoshop-pipeline/image'
import {
  assertRenderArea,
  createRenderer,
  placeRaster,
  RenderDiagnosticError,
  UnsupportedRenderError,
  type Renderer,
  type RenderRequest,
} from '@photoshop-pipeline/runtime'
import {
  acceptTextReceipt,
  inspectTextReceipt,
  readTextReport,
  windowCovers,
  type TextEvidence,
  type TextLocation,
  type TextReceipt,
  type TextRequest,
  type TextState,
} from './text.js'
import { collectTextCandidates } from './text-candidates.js'

export * from './text.js'

/** Options passed to a host engine when rendering one isolated PSD target. */
export interface EngineRenderOptions {
  readonly document: Psd
  readonly crop: 'bounds'
  readonly format: 'raw'
  /** #5: the same isolated colour request runtime sent to the Renderer. */
  readonly color?: { readonly target: 'srgb' }
  /** #6: present only when the prepared target has text candidates. */
  readonly text?: TextRequest
}

/** Straight RGBA8 pixels returned by a host engine, without document coordinates. */
export interface EngineRaster {
  readonly width: number
  readonly height: number
  readonly data: Uint8ClampedArray
  /** #5: receipt bound to these exact pixels, before the next engine call. */
  readonly colorEvidence?: unknown
  /** #6: evidence bound to the same engine call, one conclusion per candidate key. */
  readonly text?: readonly TextEvidence[]
}

/** Host rendering contract implemented by an application's PhotoCraft, UXP or other PSD engine. */
export interface PsdEngine {
  render(target: Psd | PsdLayer, options: EngineRenderOptions): EngineRaster | Promise<EngineRaster>
}

function transparent(area: Rect): Raster {
  return { width: area.width, height: area.height, data: new Uint8ClampedArray(area.width * area.height * 4) }
}

/** A root document is the only value with `children`; an explicit
 * `children: undefined` on a text leaf is still a leaf, not a group. */
function isDocumentRoot(target: Psd | PsdLayer): target is Psd {
  return target.children !== undefined
}

/** The rectangle the engine actually renders for its `crop: 'bounds'` target. */
function engineWindowOf(target: Psd | PsdLayer, fallback: Rect): Rect {
  if (isDocumentRoot(target)) return fallback
  const layer: PsdLayer = target
  const { left, top, right, bottom } = layer
  return [left, top, right, bottom].every((n) => typeof n === 'number' && Number.isFinite(n)) && right! > left! && bottom! > top!
    ? { x: left!, y: top!, width: right! - left!, height: bottom! - top! }
    : fallback
}

function windowGroup(isolated: Psd, area: Rect): { owner: Psd; group: PsdLayer } {
  const group: PsdLayer = {
    name: 'Window',
    left: area.x,
    top: area.y,
    right: area.x + area.width,
    bottom: area.y + area.height,
    children: isolated.children ?? [],
  }
  return { owner: { ...isolated, children: [group] }, group }
}

function within(area: Rect, width: number, height: number): boolean {
  return area.x >= 0 && area.y >= 0 && area.x + area.width <= width && area.y + area.height <= height
}

function checkSurface(surface: LayerMaskData, origin: Rect): void {
  const { left = 0, top = 0, right = left, bottom = top, imageData, canvas } = surface
  // Host engines shift into window coordinates before writing signed PSD fields.
  const coordinates = [left - origin.x, top - origin.y, right - origin.x, bottom - origin.y]
  if (coordinates.some((n) => !Number.isInteger(n) || n < -0x80000000 || n > 0x7fffffff))
    throw new UnsupportedRenderError('Layer coordinates exceed the PSD range')
  if (right > left && bottom > top && !validDimensions(right - left, bottom - top))
    throw new UnsupportedRenderError('Oversized layer or mask')
  const pixels = imageData ?? canvas
  if (pixels && !validDimensions(pixels.width, pixels.height))
    throw new UnsupportedRenderError('Invalid pixel dimensions')
  if (imageData && imageData.data.length !== imageData.width * imageData.height * 4)
    throw new UnsupportedRenderError('Invalid layer pixel data')
}

function requirePixels(layer: PsdLayer, origin: Rect, visible = true): void {
  checkSurface(layer, origin)
  if (layer.mask) checkSurface(layer.mask, origin)
  if (layer.realMask) checkSurface(layer.realMask, origin)
  if (layer.children) {
    // Hidden layers are still serialized, so their dimensions also need checking.
    for (const child of layer.children) requirePixels(child, origin, visible && !child.hidden)
    return
  }
  if (
    !visible ||
    layer.rawData?.channels.some((channel) => channel.id >= 0 && channel.data?.length) ||
    layer.canvas ||
    layer.imageData ||
    layer.adjustment ||
    layer.vectorFill ||
    layer.vectorStroke ||
    layer.text
  )
    return
  if ((layer.right ?? 0) > (layer.left ?? 0) && (layer.bottom ?? 0) > (layer.top ?? 0))
    throw new UnsupportedRenderError(`No layer pixels for ${layer.name}, read the PSD with useRawData: true`)
}

function findDocument(root: IndexedDocument, inside: readonly LayerRef[]): IndexedDocument {
  let doc = root
  for (const ref of inside) {
    const child = resolveLayer(doc, ref).contents
    if (!child) throw new UnsupportedRenderError('Smart object contents unavailable')
    doc = child
  }
  return doc
}

function prepareChanges(document: IndexedDocument, target: RenderRequest): Map<PsdLayer, boolean> {
  const changes = new Map<PsdLayer, boolean>()
  for (const action of target.prepare) {
    if ('merge' in action) throw new UnsupportedRenderError('prepare.merge requires a PSD editing host')
    if ('convertToSmartObject' in action)
      throw new UnsupportedRenderError('prepare.convertToSmartObject requires a PSD editing host')
    const ref = 'show' in action ? action.show : action.hide
    const layer = resolveLayer(document, ref).layer
    changes.set(layer, 'show' in action)
  }
  return changes
}

function hasEffects(layer: PsdLayer): boolean {
  return !!layer.effects || !!layer.children?.some(hasEffects)
}

/** Keep untouched children by reference so the engine can recognize previously rendered text. */
type PreparedTarget = { readonly layer: PsdLayer; readonly identities: ReadonlyMap<PsdLayer, PsdLayer> }

/** Copy the target and record each prepared layer's original identity explicitly. */
function copyTarget(source: PsdLayer, changes: ReadonlyMap<PsdLayer, boolean>, root: boolean): PreparedTarget {
  const identities = new Map<PsdLayer, PsdLayer>()
  const copy = (original: PsdLayer, isRoot: boolean): PsdLayer => {
    const visible = changes.get(original)
    let children = original.children
    if (changes.size && children) {
      const originals = children
      const prepared = originals.map((child) => copy(child, false))
      if (prepared.some((child, i) => child !== originals[i])) children = prepared
    }
    if (!isRoot && children === original.children && visible === undefined) return original
    const result = { ...original }
    identities.set(result, original)
    if (children) result.children = children
    if (isRoot) {
      result.hidden = false
      result.clipping = false
    } else if (visible !== undefined) result.hidden = !visible
    return result
  }
  return { layer: copy(source, root), identities }
}

/** A file id is forwarded only when THIS prepared placement's original layer
 * was admitted by the index. Another placement of the same id in
 * document.files does not authorize the bytes for this isolation tree. */
function temporaryDocument(
  document: IndexedDocument,
  children: PsdLayer[],
  admitted?: ReadonlySet<PsdLayer>,
  sourceOf?: (layer: PsdLayer) => PsdLayer,
): { readonly owner: Psd; readonly admittedLayers: ReadonlySet<PsdLayer> } {
  const isolated = { ...document.psd, children }
  const originalOf = sourceOf ?? ((layer: PsdLayer) => layer)
  delete isolated.imageData
  delete isolated.canvas
  delete isolated.rawCompositeData
  delete isolated.rawCompositeDataInfo
  // The engine clones the owning document before serializing it. Do not forward
  // unrelated blobs, external paths or files rejected during indexing.
  delete isolated.linkedFiles
  const admittedLayers = new Set<PsdLayer>()
  const ids = new Set<string>()
  const collect = (layer: PsdLayer) => {
    // The engine's resource table cannot separate two instances of the same
    // id by itself; a placement bitmap whose file was never indexed has no
    // bytes to forward at all.
    if (layer.placedLayer && (!admitted || admitted.has(layer))) {
      const entry = document.layers.get(originalOf(layer))
      if (entry?.contents || entry?.image || entry?.size) {
        admittedLayers.add(layer)
        ids.add(layer.placedLayer.id)
      }
    }
    layer.children?.forEach(collect)
  }
  children.forEach(collect)
  for (const id of ids) {
    const file = document.files.get(id)
    if (file) (isolated.linkedFiles ??= []).push(file)
  }
  return { owner: isolated, admittedLayers }
}

function embeddedCanvas(document: IndexedDocument): Psd {
  if (document.flatSource) {
    // The engine discards rawCompositeData during serialization. Decode flat
    // documents lazily with the reader's strict bounds and memory checks.
    try {
      const flat = readPsd(document.flatSource, {
        strict: true,
        useImageData: true,
        skipThumbnail: true,
        skipLinkedFilesData: true,
        totalMemoryLimit: MAX_SINGLE_EMBEDDED_BYTES,
      })
      if (!flat.imageData) throw new Error('Missing composite data')
      delete flat.linkedFiles
      return flat
    } catch (error) {
      throw new UnsupportedRenderError(`Embedded PSD composite unavailable: ${String(error)}`)
    }
  }
  return temporaryDocument(document, document.psd.children ?? []).owner
}

// Engine limits and missing engine features are capabilities, not failed renders.
const unsupportedCodes: ReadonlySet<string> = new Set([
  'INVALID_LAYER_BOUNDS',
  'RENDER_LIMIT',
  'RENDER_EXTENT_UNCERTAIN',
  'UNSUPPORTED_GEOMETRY',
  'CLI_NOT_FOUND',
  'WASM_INIT_FAILED',
  'FONT_REGISTRATION_FAILED',
  'CANVAS_UNAVAILABLE',
])

function engineErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** Mirrors runtime's normalizeEvidence/decideColor invalid-receipt rules for
 * the adapter's pre-report branch, without importing runtime's private helpers. */
function isInvalidReceipt(receipt: unknown, owner: Psd): boolean {
  const resources = owner.imageResources as { iccProfile?: unknown } | undefined
  const sourceIcc = resources?.iccProfile instanceof Uint8Array && resources.iccProfile.length > 0
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return true
  const item = receipt as Record<string, unknown>
  const expected: Record<string, readonly string[]> = {
    converted: ['state', 'output'],
    'already-srgb': ['state', 'output'],
    untagged: ['state', 'basis'],
    unknown: ['state', 'reason', 'engineCode'],
    failed: ['state', 'reason', 'engineCode'],
  }
  const state = item.state
  if (typeof state !== 'string' || !Object.hasOwn(expected, state)) return true
  if (Object.keys(item).some((key) => !expected[state]!.includes(key) && key !== 'text')) return true
  if (state === 'converted' || state === 'already-srgb') return item.output !== 'srgb'
  if (state === 'untagged') return (item.basis !== 'source-bytes' && item.basis !== 'host-document') || sourceIcc
  return typeof item.reason !== 'string' || !item.reason ||
    (Object.hasOwn(item, 'engineCode') && (typeof item.engineCode !== 'string' ||
      !/^[A-Za-z0-9_.:-]{1,64}$/.test(item.engineCode) || item.engineCode === 'COLOR_CONVERSION_FAILED'))
}

async function renderWindow(
  engine: PsdEngine,
  target: Psd | PsdLayer,
  owner: Psd,
  window: Rect,
  area: Rect,
  color?: { readonly target: 'srgb' },
  bindingCheck?: () => boolean,
  text?: TextRequest,
  locations?: ReadonlyMap<string, TextLocation>,
): Promise<Raster> {
  assertRenderArea(window)
  const options: EngineRenderOptions = {
    document: owner, crop: 'bounds', format: 'raw',
    ...(color ? { color } : {}),
    ...(text ? { text } : {}),
  }
  /** The bound ICC resources must still match after this one engine call. */
  const checkBinding = (): boolean => bindingCheck === undefined || bindingCheck()
  const requireBinding = (): void => {
    if (!checkBinding()) {
      const error = new Error('Document changed during PSD rendering') as Error & { code?: string }
      error.code = 'DOCUMENT_CHANGED'
      throw error
    }
  }
  /** Wrap once, preserving the original message, engine code, code and raw
   * colour receipt so the runtime catch can normalize the joint failure. A pure
   * text verdict keeps its own status; only a real ICC failure/invalid receipt
   * makes the runtime promote it. */
  const withColor = (
    diagnostics: readonly Diagnostic[],
    source: unknown,
    status: 'failed' | 'unsupported' = 'unsupported',
  ): never => {
    const wrapped = new RenderDiagnosticError(status, diagnostics) as RenderDiagnosticError & {
      colorEvidence?: unknown; engineCode?: unknown; code?: unknown
    }
    const item = source as { colorEvidence?: unknown; engineCode?: unknown; code?: unknown; message?: unknown } | undefined
    if (item && 'colorEvidence' in item) wrapped.colorEvidence = item.colorEvidence
    if (item?.engineCode !== undefined) wrapped.engineCode = item.engineCode
    if (item?.code !== undefined) wrapped.code = item.code
    if (typeof item?.message === 'string') wrapped.message = item.message
    throw wrapped
  }
  /** One fixed boundary receipt per engine call: no raw `text` field, getter,
   * font property or clone is read a second time by any verdict or delivery. */
  const receiptOf = (carrier: unknown): TextReceipt =>
    readTextReport(carrier, text, locations)
  const conclusions = (receipt: TextReceipt, state: TextState): readonly Diagnostic[] =>
    text && locations ? inspectTextReceipt(receipt, state, text, locations).map((item) => item.diagnostic) : []
  let pixels: Raster
  try {
    pixels = await engine.render(target, options)
    requireBinding()
  } catch (error) {
    requireBinding()
    const code = engineErrorCode(error)
    // A same-call text error can carry a colour receipt; keep the raw fields
    // so runtime can normalize and classify the joint failure.
    if (code === 'TEXT_BLOCKED' && text && locations) {
      const items = conclusions(receiptOf(error), 'blocked')
      const evidence = (error as { colorEvidence?: unknown }).colorEvidence
      const textStatus = items.some((item) =>
        ['TEXT_FONT_MISSING', 'TEXT_FONT_SUBSTITUTED', 'TEXT_EVIDENCE_INVALID'].includes(item.code),
      ) ? 'failed' : 'unsupported'
      // Only a same-call colour field joins the runtime's colour classification;
      // a text error alone keeps its own #6 status rule.
      if (color !== undefined && evidence !== undefined) withColor([...items], error, textStatus)
      if (items.length) requireBinding()
      if (items.length) throw new RenderDiagnosticError(textStatus, [...items])
      throw error
    }
    if (code === 'COLOR_CONVERSION_FAILED') {
      // With no text report, keep the original structured error: the runtime's
      // RFC l.98 path derives a safe reason from its message and codes.
      const receipt = receiptOf(error)
      // An explicitly illegal report (null, non-array, duplicate or
      // out-of-range key) must keep its TEXT_EVIDENCE_INVALID alongside the
      // single colour failure. Only a genuinely absent report invents none.
      if (text && locations && (receipt.invalid || receipt.evidence !== undefined)) {
        withColor(conclusions(receipt, 'success'), error)
      }
      throw error
    }
    if (code === 'EMPTY_RENDER') {
      if (text && locations) acceptTextReceipt(receiptOf(error), 'empty', text, locations)
      // A legal text report and onEmpty: export must not release transparent
      // pixels when the engine changed the bound ICC bytes during this call.
      requireBinding()
      return transparent(area)
    }
    if (code && unsupportedCodes.has(code)) {
      const message = error instanceof Error ? error.message : String(error)
      throw new UnsupportedRenderError(`${code}: ${message}`)
    }
    throw error
  }
  assertRaster(pixels)
  // The engine's `crop: 'bounds'` window is a different rectangle from the
  // business frame (`area`). A wrong window is an invalid raster, not a colour
  // or text verdict: reject it before any receipt is purified (RFC l.90).
  const expectedWindow = text?.window ?? window
  const windowMatches = pixels.width === expectedWindow.width && pixels.height === expectedWindow.height
  // With colour off, any engine colourEvidence is ignored: the runtime does not
  // validate or deliver colour receipts for this call.
  const receipt = color === undefined ? undefined : (pixels as EngineRaster).colorEvidence
  // The one boundary read of the text report: both the colour-on verdict and
  // the later success verdict use this same fixed plain snapshot. No second
  // `inspectTextReport`, structuredClone or raw `text` field read follows.
  const textReceipt = receiptOf(pixels)
  const items = conclusions(textReceipt, 'success')
  if (color !== undefined && receipt !== undefined && windowMatches) {
    // #5 l.121/123: when this same call also has text evidence, keep every
    // locatable conclusion; a colour field alone must not invent a text error.
    const colorFailed = typeof receipt === 'object' && receipt !== null && (receipt as { state?: unknown }).state === 'failed'
    const textStatus = items.some((item) =>
      ['TEXT_FONT_MISSING', 'TEXT_FONT_SUBSTITUTED', 'TEXT_EVIDENCE_INVALID'].includes(item.code),
    ) ? 'failed' : 'unsupported'
    // A real text conclusion must not be swallowed by acceptTextReport: attach
    // the raw colour field and let the runtime promote invalid/failed ICC.
    // With no text field, an illegal receipt must still reach runtime
    // purification (RFC l.87/89/121-123): it becomes COLOR_INVALID_EVIDENCE
    // and blocked / failed, never a text-only verdict.
    if (items.length || colorFailed) withColor([...items], { colorEvidence: receipt }, textStatus)
    if (isInvalidReceipt(receipt, owner)) withColor([...items], { colorEvidence: receipt }, 'failed')
  }
  // A binding change detected inside the engine call outranks the report verdict.
  requireBinding()
  if (!windowMatches) throw new Error('Renderer did not return the requested dimensions')
  if (text && locations) acceptTextReceipt(textReceipt, 'success', text, locations)
  // Only colour-enabled calls own the isolation requirement. With colour off,
  // old engines may pass their exclusive result through unchanged.
  const stableEvidence = receipt === undefined ? undefined : structuredClone(receipt)
  // Delivery uses the already-fixed plain snapshot, never the raw `text` field.
  const stableText = color === undefined ? undefined : textReceipt.norm
  const stable: Raster = color === undefined
    ? pixels
    : { width: pixels.width, height: pixels.height, data: new Uint8ClampedArray(pixels.data) }
  const carry = () => color === undefined ? pixels : {
    ...stable,
    ...(stableEvidence === undefined ? {} : { colorEvidence: stableEvidence }),
    ...(stableText === undefined ? {} : { text: stableText }),
  }
  if (
    window.x === area.x &&
    window.y === area.y &&
    window.width === area.width &&
    window.height === area.height
  )
    return carry()
  const placed = placeRaster(stable, expectedWindow, area)
  if (color === undefined) return placed
  return {
    ...placed,
    ...(stableEvidence === undefined ? {} : { colorEvidence: stableEvidence }),
    ...(stableText === undefined ? {} : { text: stableText }),
  }
}

async function render(root: IndexedDocument, engine: PsdEngine, target: RenderRequest, bindingCheck?: () => boolean): Promise<Raster> {
  const { area } = target
  assertRenderArea(area)
  const document = findDocument(root, target.inside)
  const indexed = resolveLayer(document, target.layer)
  const { layer } = indexed
  const changes = prepareChanges(document, target)
  // Hiding the target or a group that contains it leaves nothing to render.
  const { indices } = target.layer
  const lineage = indices.map((_, i) => resolveLayer(document, { indices: indices.slice(0, i + 1) }).layer)
  if (indexed.empty === true || lineage.some((item) => changes.get(item) === false)) return transparent(area)

  /** Prepare candidates from the actual isolation tree and pass them with the one render call. */
  const textFor = (
    engineTarget: Psd | PsdLayer,
    prepared: Psd | PsdLayer,
    window: Rect,
    context: {
      readonly document: IndexedDocument
      readonly inside: readonly LayerRef[]
      readonly via: readonly PsdLayer[]
      readonly identities?: ReadonlyMap<PsdLayer, PsdLayer>
    },
  ): { request?: TextRequest; locations?: ReadonlyMap<string, TextLocation>; unsupported?: string; admittedLayers?: ReadonlySet<PsdLayer> } => {
    const enumeration = collectTextCandidates({
      document: context.document,
      inside: context.inside,
      via: context.via,
      window: engineWindowOf(engineTarget, window),
      area,
      prepared,
      sourceOf: (input) => context.identities?.get(input) ?? input,
      covers: windowCovers(engineWindowOf(engineTarget, window), area),
    })
    if (enumeration.unavailable) throw new RenderDiagnosticError('unsupported', [
      { severity: 'error', code: 'TEXT_EVIDENCE_UNAVAILABLE', message: enumeration.unavailable },
    ])
    return {
      request: enumeration.request,
      locations: enumeration.locations,
      unsupported: enumeration.unsupported,
      admittedLayers: enumeration.admittedLayers,
    }
  }

  if (target.source === 'smartObjectCanvas') {
    const size = indexed.contents?.psd ?? indexed.size
    if (area.x !== 0 || area.y !== 0 || size?.width !== area.width || size?.height !== area.height)
      throw new UnsupportedRenderError('Smart object canvas is unavailable or differs from the plan')
    if (indexed.image) {
      const source = await decodeImage(indexed.image).catch((error) => {
        throw new UnsupportedRenderError(`Embedded image unavailable: ${String(error)}`)
      })
      if (source.width !== area.width || source.height !== area.height)
        throw new Error('Embedded image dimensions differ from the smart object canvas')
      return source
    }
    if (!indexed.contents) throw new UnsupportedRenderError('Smart object canvas is unavailable')
    const inner = indexed.contents
    const canvas = embeddedCanvas(inner)
    for (const child of canvas.children ?? []) requirePixels(child, area, !child.hidden)
    // #6 §3.2(4): the engine root is already inside the placement, so the
    // inner document is the scope and the location chain already ends at it.
    // Implicit traversals append any further placements themselves.
    const innerContext = { document: inner, inside: [...target.inside, indexed.ref], via: [] as readonly PsdLayer[] }
    const { request, locations, admittedLayers, unsupported } = textFor(canvas, canvas, area, innerContext)
    // Forward only files admitted for this exact inner isolation tree.
    if (!inner.flatSource) {
      const { owner } = temporaryDocument(inner, canvas.children ?? [], admittedLayers)
      canvas.linkedFiles = owner.linkedFiles
    }
    if (unsupported && request) throw new UnsupportedRenderError(unsupported)
    return renderWindow(engine, canvas, canvas, area, area, target.color, bindingCheck, request, locations)
  }

  const { width, height } = document.psd
  const bounds = indexed.bounds
  const effects = hasEffects(layer)
  const direct = !layer.children && !layer.hidden && !changes.size && !effects
  if (bounds && direct && !document.psd.linkedFiles?.length) {
    requirePixels(layer, bounds)
    const directContext = { document, inside: target.inside, via: [] as readonly PsdLayer[] }
    const { request, locations, unsupported } = textFor(layer, layer, bounds, directContext)
    if (unsupported && request) {
      // Wrap only the isolated target, never the original document's siblings.
      const { owner: isolatedOwner } = temporaryDocument(document, [layer])
      const { owner, group } = windowGroup(isolatedOwner, area)
      const framed = textFor(group, group, area, directContext)
      assertRenderArea(area)
      requirePixels(group, area)
      return renderWindow(engine, group, owner, area, area, target.color, bindingCheck, framed.request, framed.locations)
    }
    return renderWindow(engine, layer, document.psd, bounds, area, target.color, bindingCheck, request, locations)
  }
  const prepared = copyTarget(layer, changes, true)
  const { layer: copy, identities } = prepared
  if (copy.children && bounds)
    Object.assign(copy, {
      left: bounds.x,
      top: bounds.y,
      right: bounds.x + bounds.width,
      bottom: bounds.y + bounds.height,
    })
  const context = { document, inside: target.inside, via: [] as readonly PsdLayer[], identities }
  const frame = bounds ?? area
  const originalOf = (input: PsdLayer): PsdLayer => identities.get(input) ?? input
  const initialOwner = temporaryDocument(document, [copy], undefined, originalOf).owner
  requirePixels(copy, frame)
  if (!bounds || (effects && !within(area, width, height))) {
    // The window group changes what the engine actually renders: enumerate on
    // that final tree and re-filter the owner's file table by its own result.
    const { owner: framedOwner } = temporaryDocument(document, [copy])
    const { group } = windowGroup(framedOwner, area)
    const initial = textFor(group, group, area, context)
    const { owner, group: framed } = windowGroup(
      temporaryDocument(document, [copy], initial.admittedLayers, originalOf).owner, area,
    )
    const final = textFor(framed, framed, area, context)
    return renderWindow(engine, framed, owner, area, area, target.color, bindingCheck, final.request, final.locations)
  }
  let window = effects ? { x: 0, y: 0, width, height } : frame
  // Enumerate from the actual engine target (including its owning document),
  // and use the geometry the engine really renders for the text window.
  const first = textFor(initialOwner, initialOwner, window, context)
  const { owner } = temporaryDocument(document, [copy], first.admittedLayers, originalOf)
  const engineTarget = effects ? owner : copy
  const { request, locations, unsupported } = textFor(engineTarget, owner, window, context)
  if (unsupported && request) {
    // #6 §3.3: an old bounds window cannot prove the planned frame. Wrap the
    // actual isolation tree in a group covering `area` before the single call,
    // so the engine really renders the whole frame that needs text evidence.
    const { group } = windowGroup(owner, area)
    // Re-enumerate on the group's actual children: the engine receives `group`,
    // whose prepared layers carry explicit source identities.
    const framed = textFor(group, group, area, context)
    assertRenderArea(area)
    requirePixels(group, area)
    const { owner: finalOwner } = temporaryDocument(document, [group], framed.admittedLayers, originalOf)
    return renderWindow(engine, group, finalOwner, area, area, target.color, bindingCheck, framed.request, framed.locations)
  }
  return renderWindow(engine, engineTarget, owner, window, area, target.color, bindingCheck, request, locations)
}

/** The adapter copies the engine result into an exclusive view before handing
 * it downstream; no engine-wide queue is imposed on ordinary parallel calls. */

/** Absent, legal and abnormal ICC values, and absent, boolean and abnormal
 * untagged flags, are distinct bound states. Each is optional so `undefined`
 * never doubles as a stored abnormal value. */
type ColorBinding = {
  readonly psd: Psd
  readonly profile?: Uint8Array
  readonly abnormal?: { readonly value: unknown }
  readonly untagged?: boolean
  readonly abnormalFlag?: { readonly value: unknown }
}

/** Snapshot the colour resources of every document reachable from the bound root. */
function colorBindings(root: IndexedDocument): ColorBinding[] {
  const seen = new Set<IndexedDocument>()
  const out: ColorBinding[] = []
  const visit = (document: IndexedDocument) => {
    if (seen.has(document)) return
    seen.add(document)
    const resources = document.psd.imageResources as { iccProfile?: unknown; iccUntaggedProfile?: unknown } | undefined
    const profile = resources?.iccProfile
    const flag = resources?.iccUntaggedProfile
    out.push({
      psd: document.psd,
      ...(profile instanceof Uint8Array ? { profile: new Uint8Array(profile) }
        : profile !== undefined ? { abnormal: { value: profile } } : {}),
      ...(typeof flag === 'boolean' ? { untagged: flag }
        : flag !== undefined ? { abnormalFlag: { value: flag } } : {}),
    })
    for (const layer of document.layers.values()) if (layer.contents) visit(layer.contents)
  }
  visit(root)
  return out
}

/** watchDocument does not hash ICC bytes; bound colour resources must not drift.
 * The untagged flag is an independent property: compare it for every document,
 * including one that has no ICC profile at all. */
function colorBindingUnchanged(bindings: readonly ColorBinding[]): boolean {
  return bindings.every(({ psd, profile, abnormal, untagged, abnormalFlag }) => {
    const resources = psd.imageResources as { iccProfile?: unknown; iccUntaggedProfile?: unknown } | undefined
    const flag = resources?.iccUntaggedProfile
    // A stable abnormal flag is bound by value (including null and wrong
    // types). Replacing, dropping or upgrading it to a boolean is a real change.
    if (untagged !== undefined) {
      if (flag !== untagged || typeof flag !== 'boolean') return false
    } else if (abnormalFlag !== undefined) {
      if (!Object.hasOwn(resources ?? {}, 'iccUntaggedProfile') || !Object.is(flag, abnormalFlag.value)) return false
    } else if (flag !== undefined) return false
    const current = resources?.iccProfile
    if (profile !== undefined) {
      if (!(current instanceof Uint8Array) || current.length !== profile.length) return false
      for (let i = 0; i < profile.length; i++) if (current[i] !== profile[i]) return false
      return true
    }
    // A pre-existing abnormal ICC value stays bound by value as well.
    if (abnormal === undefined) return current === undefined
    return Object.hasOwn(resources ?? {}, 'iccProfile') && Object.is(current, abnormal.value)
  })
}

/**
 * Bind a host PSD engine to the document that Pipeline plans. The instance
 * refuses to render after that document changes. Create a new one after edits.
 */
export function psdRenderer(psd: Psd, engine: PsdEngine): Renderer {
  const root = indexPsd(psd)
  const unchanged = watchDocument(psd)
  const bindings = colorBindings(root)
  return createRenderer({
    render(target) {
      if (!unchanged() || !colorBindingUnchanged(bindings)) {
        const error = new Error('Document changed after the PSD renderer was created') as Error & { code?: string }
        error.code = 'DOCUMENT_CHANGED'
        throw error
      }
      return render(root, engine, target, () => unchanged() && colorBindingUnchanged(bindings))
    },
  })
}
