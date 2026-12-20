import { readPsd, type Layer as PsdLayer, type Psd, type LinkedFile } from 'ag-psd'
import type { LayerType, Rect } from './schema.js'
import { jpegSize, pngSize, psdData } from './headers.js'

/** Path from the document root, in top-to-bottom Layers panel order. */
export interface LayerRef {
  readonly indices: readonly number[]
  /** Present only when the source ID is unique in this document. */
  readonly id?: number
}

export interface IndexedLayer extends Embedded {
  layer: PsdLayer
  ref: LayerRef
  id: string
  name: string
  type: LayerType
  bounds?: Rect
  empty?: boolean
  locked: boolean
}

export interface IndexedDocument {
  psd: Psd
  layers: Map<PsdLayer, IndexedLayer>
  files: Map<string, LinkedFile>
  flatSource?: Uint8Array
}

interface Embedded {
  contents?: IndexedDocument
  image?: Uint8Array
  size?: { width: number; height: number }
}

const MAX_DEPTH = 8
const MAX_EXPANDED_LAYERS = 100_000
const MAX_EMBEDDED_BYTES = 256 * 1024 * 1024
export const MAX_SINGLE_EMBEDDED_BYTES = 64 * 1024 * 1024

interface IndexContext {
  bytes: number
  expandedLayers: number
  cache: Map<Uint8Array, { data: Embedded; layers: number }>
}

function validRect(left?: number, top?: number, right?: number, bottom?: number): Rect | undefined {
  if (left === undefined || top === undefined || right === undefined || bottom === undefined) return undefined
  if (![left, top, right, bottom].every(Number.isSafeInteger)) return undefined
  const width = right - left
  const height = bottom - top
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
    return undefined
  return { x: left, y: top, width, height }
}

function union(a: Rect | undefined, b: Rect | undefined): Rect | undefined {
  if (!a) return b
  if (!b) return a
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  const right = Math.max(a.x + a.width, b.x + b.width)
  const bottom = Math.max(a.y + a.height, b.y + b.height)
  return validRect(x, y, right, bottom)
}

function layerType(layer: PsdLayer): LayerType {
  if (layer.children) return 'group'
  if (layer.placedLayer) return 'smartObject'
  if (layer.text) return 'text'
  if (layer.vectorFill || layer.vectorStroke) return 'shape'
  if (layer.adjustment) return 'unknown'
  // Metadata-only reads still include the rectangle of a pixel layer.
  if (layer.rawData || layer.imageData || layer.canvas || layer.left !== undefined) return 'image'
  return 'unknown'
}

function locked(layer: PsdLayer): boolean {
  return !!(layer.transparencyProtected || Object.values(layer.protected ?? {}).some(Boolean))
}

function empty(layer: PsdLayer, type: LayerType, children: IndexedLayer[] | undefined): boolean | undefined {
  if (type === 'group') return children?.every((child) => child.empty === true) ? true : undefined
  if (type !== 'image' || layer.effects || layer.imageData || layer.canvas) return undefined
  const zeroArea =
    (layer.left !== undefined && layer.left === layer.right) ||
    (layer.top !== undefined && layer.top === layer.bottom)
  if (zeroArea && !layer.rawData?.channels.some((c) => c.data?.length)) return true
  return undefined
}

function indexDocument(psd: Psd, context: IndexContext, depth: number): IndexedDocument {
  if (![psd.width, psd.height].every((value) => Number.isSafeInteger(value) && value > 0))
    throw new RangeError('Invalid PSD dimensions')
  const layers = new Map<PsdLayer, IndexedLayer>()
  const ids = new Map<number, IndexedLayer>()
  const linkedFiles = new Map<string, LinkedFile | undefined>()
  for (const file of psd.linkedFiles ?? [])
    linkedFiles.set(file.id, linkedFiles.has(file.id) ? undefined : file)
  const files = new Map<string, LinkedFile>()
  const embedded = ({ data }: LinkedFile): Embedded => {
    if (
      depth >= MAX_DEPTH ||
      !(data instanceof Uint8Array) ||
      !data.length ||
      data.length > MAX_SINGLE_EMBEDDED_BYTES
    )
      return {}
    const cached = context.cache.get(data)
    if (cached) {
      // Each placement can expand independently during selection.
      if (context.expandedLayers + cached.layers > MAX_EXPANDED_LAYERS) return {}
      context.expandedLayers += cached.layers
      return cached.data
    }
    if (context.bytes + data.length > MAX_EMBEDDED_BYTES) return {}
    context.bytes += data.length
    const before = context.expandedLayers
    let result: Embedded = {}
    if (psdData(data) && context.expandedLayers < MAX_EXPANDED_LAYERS) {
      try {
        const nested = readPsd(data, {
          strict: true,
          useRawData: true,
          skipThumbnail: true,
          skipCompositeImageData: true,
          totalMemoryLimit: MAX_SINGLE_EMBEDDED_BYTES,
        })
        const contents = indexDocument(nested, context, depth + 1)
        if (!nested.children?.length) {
          if (!nested.rawCompositeData || nested.rawCompositeData.length < 3)
            throw new Error('Missing composite image data')
          contents.flatSource = data
        }
        result = { contents }
      } catch {
        // Keep the outer placed layer usable even if its contents cannot be read.
      }
    } else {
      const size = pngSize(data) ?? jpegSize(data)
      if (size) result = { image: data, size }
    }
    context.cache.set(data, { data: result, layers: context.expandedLayers - before })
    return result
  }
  const visit = (source: PsdLayer, indices: number[]): IndexedLayer => {
    if (!source || typeof source !== 'object' || layers.has(source))
      throw new TypeError('Each PSD layer must occur exactly once within its document')
    if (depth && ++context.expandedLayers > MAX_EXPANDED_LAYERS) throw new RangeError('Embedded layer limit')
    const ordinal = layers.size + 1
    const original = source.id
    const unique = original !== undefined && Number.isSafeInteger(original) && original >= 0
    const prior = unique ? ids.get(original) : undefined
    if (prior) prior.ref = { indices: prior.ref.indices }
    const id = unique && !prior ? String(original) : 'l' + ordinal
    const type = layerType(source)
    const file = type === 'smartObject' ? linkedFiles.get(source.placedLayer!.id) : undefined
    const linked = file && !file.linkedFile ? embedded(file) : {}
    if (file && (linked.contents || linked.image)) files.set(file.id, file)
    const item: IndexedLayer = {
      layer: source,
      ref: unique && !prior ? { indices, id: original } : { indices },
      id,
      name: source.name?.trim() ? source.name : 'Layer ' + id,
      type,
      locked: locked(source),
      ...linked,
    }
    layers.set(source, item)
    if (unique && !prior) ids.set(original, item)
    const children = source.children && visitChildren(source.children, indices)
    let bounds = validRect(source.left, source.top, source.right, source.bottom)
    if (type === 'group' && !bounds)
      bounds = children?.reduce<Rect | undefined>((area, child) => union(area, child.bounds), undefined)
    if (bounds) item.bounds = bounds
    const isEmpty = empty(source, type, children)
    if (isEmpty !== undefined) item.empty = isEmpty
    return item
  }
  function visitChildren(children: PsdLayer[], prefix: number[]) {
    if (!Array.isArray(children)) throw new TypeError('Expected PSD children')
    return [...children].reverse().map((layer, i) => visit(layer, [...prefix, i]))
  }
  visitChildren(psd.children ?? [], [])
  return { psd, layers, files }
}

/** Index original PSD objects without copying the document tree or its pixels. */
export function indexPsd(psd: Psd): IndexedDocument {
  if (!psd || typeof psd !== 'object' || ('layers' in psd && !('children' in psd)))
    throw new TypeError('Expected an ag-psd Psd document')
  return indexDocument(psd, { bytes: 0, expandedLayers: 0, cache: new Map() }, 0)
}

/** Never fall back to matching by name or an ID from another document. */
export function resolveLayer(document: IndexedDocument, ref: LayerRef): IndexedLayer {
  let children = document.psd.children
  let layer: PsdLayer | undefined
  for (const index of ref.indices) {
    if (!children || !Number.isSafeInteger(index) || index < 0 || index >= children.length)
      throw new RangeError('Invalid layer location')
    layer = children[children.length - 1 - index]
    children = layer.children
  }
  const found = layer && document.layers.get(layer)
  if (
    !found ||
    found.ref.indices.length !== ref.indices.length ||
    found.ref.indices.some((index, i) => index !== ref.indices[i]) ||
    (ref.id !== undefined && (found.ref.id !== ref.id || found.layer.id !== ref.id))
  )
    throw new Error('Layer location no longer matches the planned document')
  return found
}

/**
 * Detect structural edits made after this call without hashing image data.
 * Callers must still keep the underlying pixel buffers unchanged.
 */
export function watchDocument(psd: Psd): () => boolean {
  const { width, height, children, linkedFiles } = psd
  const files = linkedFiles?.map(({ id, data }) => ({ id, data }))
  const checks: (() => boolean)[] = []
  function visit(siblings: PsdLayer[]) {
    const count = siblings.length
    checks.push(() => siblings.length === count)
    siblings.forEach((layer, index) => {
      const { id, name, hidden, left, top, right, bottom, children, imageData, rawData, canvas } = layer
      const placed = layer.placedLayer?.id
      const text = layer.text?.text
      checks.push(
        () =>
          siblings[index] === layer &&
          layer.id === id &&
          layer.name === name &&
          layer.hidden === hidden &&
          layer.left === left &&
          layer.top === top &&
          layer.right === right &&
          layer.bottom === bottom &&
          layer.children === children &&
          layer.placedLayer?.id === placed &&
          layer.text?.text === text &&
          layer.imageData === imageData &&
          layer.rawData === rawData &&
          layer.canvas === canvas,
      )
      if (children) visit(children)
    })
  }
  if (children) visit(children)
  return () =>
    psd.width === width &&
    psd.height === height &&
    psd.children === children &&
    psd.linkedFiles === linkedFiles &&
    linkedFiles?.length === files?.length &&
    !files?.some(({ id, data }, i) => linkedFiles?.[i]?.id !== id || linkedFiles?.[i]?.data !== data) &&
    checks.every((check) => check())
}
