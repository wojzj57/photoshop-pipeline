import type { Psd } from '@photoshop-pipeline/core'

export type ReadonlyDocument<T = Psd> = { readonly [K in keyof T]: ReadonlyDocument<T[K]> }

/** Give trusted business hooks immutable metadata without duplicating pixel or linked file buffers. */
export function scriptDocument(psd: Psd): ReadonlyDocument {
  const seen = new WeakMap<object, object>()
  function copy(value: unknown): unknown {
    if (value === null || typeof value !== 'object') return value
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return undefined
    const previous = seen.get(value)
    if (previous) return previous
    const out: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : Object.create(null)
    seen.set(value, out)
    for (const key of Object.keys(value)) {
      if (key === 'canvas' || key === 'thumbnail' || key === 'rawData' || key === 'imageData') continue
      const item: unknown = Reflect.get(value, key)
      if (typeof item === 'function') continue
      const result = copy(item)
      if (result !== undefined) Reflect.set(out, key, result)
    }
    return Object.freeze(out)
  }
  return copy(psd) as ReadonlyDocument
}
