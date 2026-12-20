import type { Layer as PsdLayer, Psd } from 'ag-psd'
import type { IndexedDocument, LayerRef, Rect } from '@photoshop-pipeline/core'
import type { TextCandidate, TextLocation, TextRequest } from './text.js'

/** A request-wide result: candidates, their private locations and resource safety. */
export interface TextEnumeration {
  readonly request?: TextRequest
  readonly locations: ReadonlyMap<string, TextLocation>
  /** File ids that may be passed to the engine for this exact isolation tree. */
  readonly files: ReadonlySet<string>
  /** Prepared placement layers whose own embedded contents were admitted. */
  readonly admittedLayers: ReadonlySet<PsdLayer>
  /** Target-level refusal when rejected embedded bytes cannot be isolated. */
  readonly unavailable?: string
  /** The window cannot guarantee completeness of the planned frame. */
  readonly unsupported?: string
}

export interface TextEnumerationOptions {
  readonly document: IndexedDocument
  readonly inside: readonly LayerRef[]
  readonly via: readonly PsdLayer[]
  readonly window: Readonly<Rect>
  readonly area: Readonly<Rect>
  readonly prepared: Psd | PsdLayer
  readonly sourceOf: (layer: PsdLayer) => PsdLayer
  readonly covers: boolean
}

let keySequence = 0
const key = () => `text-${++keySequence}`

interface Scope {
  readonly document: IndexedDocument
  /** Complete original LayerRef chain to the document this scope reads. */
  readonly inside: readonly LayerRef[]
  /** Prepared placement objects from the engine target into this document. */
  readonly via: readonly PsdLayer[]
  readonly implicit: boolean
}

/**
 * Follow only the prepared placement path: an admitted instance has an indexed
 * `contents` on its original layer; a rejected one has none. Other instances
 * referencing the same file id never authorize this traversal.
 */
function admitted(original: PsdLayer, document: IndexedDocument): IndexedDocument | undefined {
  return document.layers.get(original)?.contents
}

/** Enumerate candidates from the actual prepared isolation tree, not the plan. */
export function collectTextCandidates(options: TextEnumerationOptions): TextEnumeration {
  const { document, inside, via, window, area, prepared, sourceOf, covers } = options
  const locations = new Map<string, TextLocation>()
  const candidates: TextCandidate[] = []
  const files = new Set<string>()
  const admittedLayers = new Set<PsdLayer>()
  const rejectedLayers = new Set<PsdLayer>()
  let unavailable: string | undefined
  const admittedIds = new Set<string>()
  const rejectedIds = new Set<string>()
  let nestedUnsafe = false

  // No global object-identity seen set: the same shared inner text object reached
  // through two admitted placements needs two keys with two different `inside` paths.
  function visit(layer: PsdLayer, scope: Scope, hidden: boolean): void {
    if (layer.placedLayer) files.add(layer.placedLayer.id)
    const shown = hidden || layer.hidden === true
    if (layer.text) {
      const original = sourceOf(layer)
      const item = scope.document.layers.get(original)
      if (item && !shown) {
        const candidateKey = key()
        candidates.push({
          key: candidateKey,
          source: original,
          input: layer,
          via: scope.implicit ? scope.via : [],
        })
        locations.set(candidateKey, {
          // `scope.inside` already carries one ref for every entered placement.
          inside: scope.inside,
          layer: item.ref,
        })
      }
    }
    if (shown) return
    for (const child of layer.children ?? []) visit(child, scope, false)
    // RFC 3.3: admission is decided by the ORIGINAL layer's own index entry
    // (contents or flat image), never by document.files or another instance
    // sharing the same file id. Only an admitted contents can expose inner text.
    const original = sourceOf(layer)
    const entry = scope.document.layers.get(original)
    if (layer.placedLayer) {
      // The intersection sets belong to one resource table: only top-level
      // placements share the owner's forwarded file ids. Nested placements are
      // judged by their own document's raw bytes below.
      if (entry?.contents || entry?.image || entry?.size) {
        admittedLayers.add(layer)
        if (!scope.implicit) admittedIds.add(layer.placedLayer.id)
      } else {
        rejectedLayers.add(layer)
        if (!scope.implicit) rejectedIds.add(layer.placedLayer.id)
        // Only this placement's id in the document we are currently reading:
        // a raw byte record or an external link record can be re-expanded by
        // the engine from the forwarded inner content.
        if (scope.implicit && (scope.document.psd.linkedFiles ?? []).some((file) =>
          file.id === layer.placedLayer!.id && (file.data instanceof Uint8Array || !!file.linkedFile)))
          nestedUnsafe = true
      }
    }
    const nested = admitted(original, scope.document)
    if (!nested) return
    const inner = nested.psd
    // Append this hop once to the original ref chain and once to the prepared
    // engine-input chain; both belong to the document we are entering.
    const innerScope: Scope = {
      document: nested,
      inside: entry?.ref ? [...scope.inside, entry.ref] : scope.inside,
      via: [...scope.via, layer],
      implicit: true,
    }
    for (const child of inner.children ?? []) visit(child, innerScope, child.hidden === true)
  }

  const scope: Scope = { document, inside, via, implicit: false }
  // Only a document root enumerates its children; a group/layer (including a
  // text leaf with an explicit `children: undefined`) is visited as one node.
  if (prepared.children !== undefined) for (const child of prepared.children) visit(child, scope, child.hidden === true)
  else visit(prepared, scope, false)

  // A prepared placement whose own contents were not admitted can still reach
  // the shared file id through the engine's per-document resource table. A
  // nested placement refused by depth/budget can also be re-expanded from the
  // original bytes forwarded for an admitted sibling. Neither can be isolated
  // safely by instance, so stop the whole target before any engine call.
  // A target made only of refused placements can safely use their appearance
  // bitmaps: no original bytes are forwarded. With any admitted placement in
  // the same tree, or a refusal inside an admitted nested document, the shared
  // resource table / nested original bytes cannot be isolated by instance.
  // Only an id that is BOTH admitted and refused inside this selected, forwardable
  // and visible isolation tree cannot be isolated by instance. The root document's
  // full file table merely says another instance exists; it is not evidence that
  // bytes for this placement were forwarded. Nested raw content is separate: a
  // forwarded inner PSD carrying a rejected id's original bytes (or an external
  // link record) can be re-expanded by the engine.
  for (const id of admittedIds) {
    if (rejectedIds.has(id)) unavailable = '目标级嵌入资源拒绝准入且无法按实例隔离'
  }
  if (nestedUnsafe) unavailable = '目标级嵌入资源拒绝准入且无法按实例隔离'
  if (!covers && candidates.length)
    return { request: { window: area, area, candidates }, locations, files, admittedLayers,
      unsupported: '渲染窗口不能覆盖规划画框', unavailable }
  if (!candidates.length) return { locations, files, admittedLayers, unavailable }
  return { request: { window, area, candidates }, locations, files, admittedLayers, unavailable }
}
