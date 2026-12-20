// Shared, deterministic helpers for #4 Node and browser acceptance checks.
// No production chunk writer, conversion or CRC routine is used here.

export const testCrc = (bytes, from, to) => {
  let c = 0xffffffff
  for (let i = from; i < to; i++) {
    c ^= bytes[i]
    for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

/** Independently parse a PNG and return its pHYs integers, or null when absent. */
export function readPhys(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10]
  if (bytes.length < 8 || signature.some((b, i) => bytes[i] !== b)) throw new Error('Invalid PNG signature')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const list = []
  let at = 8
  while (at < bytes.length) {
    if (bytes.length - at < 12) throw new Error('Truncated chunk')
    const length = view.getUint32(at)
    const end = at + 12 + length
    if (length > 0x7fffffff || end > bytes.length) throw new Error('Truncated chunk')
    if (testCrc(bytes, at + 4, at + 8 + length) !== view.getUint32(at + 8 + length))
      throw new Error('Bad chunk CRC')
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8))
    list.push({ type, length, data: bytes.subarray(at + 8, at + 8 + length) })
    at = end
  }
  if (at !== bytes.length) throw new Error('Trailing bytes')
  const phys = list.filter((c) => c.type === 'pHYs')
  if (phys.length > 1) throw new Error('Duplicate pHYs')
  if (!phys.length) return null
  if (phys[0].length !== 9 || phys[0].data[8] !== 1) throw new Error('Invalid pHYs')
  const value = new DataView(phys[0].data.buffer, phys[0].data.byteOffset, 9)
  return { x: value.getUint32(0), y: value.getUint32(4), unit: 1, bytes: bytes.length }
}

export const solid = (width, height, color) => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(color, i)
  return { width, height, data }
}

/** Resource 1005 raw bytes: two 16.16 fixed-point values in PPI plus display flags. */
export function resolutionResource(x, y, xUnit = 1, yUnit = 2, widthUnit = 1, heightUnit = 1) {
  const bytes = new Uint8Array(16)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, Math.round(x * 65536))
  view.setUint16(4, xUnit)
  view.setUint16(6, widthUnit)
  view.setUint32(8, Math.round(y * 65536))
  view.setUint16(12, yUnit)
  view.setUint16(14, heightUnit)
  return bytes
}

/** A fixed PSD resource block with known raw bytes, independent of ag-psd's writer. */
export function psdWithResolution(x = 300, y = 300, flags = {}) {
  const resource = resolutionResource(x, y, flags.xUnit ?? 1, flags.yUnit ?? 2)
  const block = new Uint8Array(4 + 2 + 1 + 1 + 4 + resource.length + (resource.length % 2))
  const view = new DataView(block.buffer)
  block.set([56, 66, 73, 77], 0) // 8BIM
  view.setUint16(4, 1005)
  block[6] = 0 // Pascal string length
  block[7] = 0 // pad to even header
  view.setUint32(8, resource.length)
  block.set(resource, 12)
  const section = new Uint8Array(4 + block.length)
  new DataView(section.buffer).setUint32(0, block.length)
  section.set(block, 4)
  // Minimal PSD with one pixel layer, raw RGBA composite and the image resource section.
  const head = new Uint8Array(26)
  const h = new DataView(head.buffer)
  head.set([56, 66, 80, 83], 0)
  h.setUint16(4, 1)
  h.setUint16(12, 3) // RGB channels
  h.setUint32(14, 1) // height
  h.setUint32(18, 1) // width
  h.setUint16(22, 8)
  h.setUint16(24, 3) // RGB colour mode
  const colorMode = new Uint8Array(4)
  const layerInfo = new Uint8Array(4)
  const composite = (() => {
    const raw = Uint8Array.of(12, 34, 56)
    const out = new Uint8Array(2 + raw.length)
    out[0] = 0 // no compression
    out.set(raw, 2)
    return out
  })()
  return concatBytes(head, colorMode, section, layerInfo, composite)
}

const concatBytes = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** A deterministic RGBA frame for the acceptance renderer. */
export function acceptanceFrame({ width, height }) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4
      data[at] = (x * 37 + y * 11) % 256
      data[at + 1] = (x * 19 + y * 53) % 256
      data[at + 2] = 173
      data[at + 3] = x === 0 ? 0 : (x * 29 + y * 7) % 256
    }
  return { width, height, data }
}

export const ACCEPTANCE_YAML = `id: png-resolution-acceptance
outputs:
  - id: cover
    name: A
    preservePngResolution: true
    variants:
      - file: cover.png
      - file: preview.png
        edit: [{ resize: { scale: 0.5 } }]
      - file: preview.webp
  - id: plain
    name: A
    file: plain.png
`

/** Read the actual resource 1005 payload from the fixed PSD bytes, independently. */
export function resourceBytesFromPsd(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const sectionLength = view.getUint32(30)
  const sectionEnd = 34 + sectionLength
  let at = 34
  while (at + 12 <= sectionEnd) {
    const length = view.getUint32(at + 8)
    const id = view.getUint16(at + 4)
    if (id === 1005) return bytes.subarray(at + 12, at + 12 + length)
    at += 12 + length + (length % 2)
  }
  throw new Error('Resource 1005 not found')
}
