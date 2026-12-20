// Fixed, independently constructed PNG samples shared by Node and the browser Worker.
// Pure ESM constants: no Node imports, no production writer/conversion/CRC reuse.

export const testCrc = (bytes, from, to) => {
  let c = 0xffffffff
  for (let i = from; i < to; i++) {
    c ^= bytes[i]
    for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}
export function chunk(type, data) {
  const bytes = new Uint8Array(12 + data.length)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) bytes[4 + i] = type.charCodeAt(i)
  bytes.set(data, 8)
  view.setUint32(8 + data.length, testCrc(bytes, 4, 8 + data.length))
  return bytes
}
export const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}
export const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)
export const ihdr = () => chunk('IHDR', Uint8Array.of(0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0))
export const iend = () => chunk('IEND', new Uint8Array(0))

// One real zlib stream from a 3x2 RGBA encode, split into consecutive IDAT chunks.
export const IDAT_STREAM = Uint8Array.of(
  120, 1, 1, 26, 0, 229, 255, 0, 220, 12, 50, 255, 11, 60, 200, 128, 7, 8, 9, 0, 0, 255,
  100, 0, 255, 3, 4, 5, 64, 9, 9, 9, 0, 107, 37, 6, 138,
)
export const EXPECTED_RGBA = [
  220, 12, 50, 255, 11, 60, 200, 128, 7, 8, 9, 0,
  255, 100, 0, 255, 3, 4, 5, 64, 9, 9, 9, 0,
]
export const idat = () => chunk('IDAT', IDAT_STREAM)
export const splitIdats = (count = 3) => {
  const size = Math.ceil(IDAT_STREAM.length / count)
  const parts = []
  for (let at = 0; at < IDAT_STREAM.length; at += size) parts.push(chunk('IDAT', IDAT_STREAM.subarray(at, at + size)))
  return parts
}

export const phys = (x, y, unit = 1, length = 9) => {
  const data = new Uint8Array(length)
  const view = new DataView(data.buffer)
  view.setUint32(0, x)
  view.setUint32(4, y)
  if (length >= 9) data[8] = unit
  return chunk('pHYs', data)
}
export const gama = () => chunk('gAMA', Uint8Array.of(0, 0, 0xaf, 0xc8))
export const chrm = () =>
  chunk('cHRM', Uint8Array.of(0, 0, 0x7a, 0x25, 0, 0, 0x80, 0x83, 0, 0, 0xf9, 0xff, 0, 0, 0x80, 0xe9, 0, 0, 0x75, 0x30, 0, 0, 0xea, 0x60, 0, 0, 0x3a, 0x98, 0, 0, 0x17, 0x6f))
export const srgb = () => chunk('sRGB', Uint8Array.of(0))
// A valid minimal sRGB ICC profile, zlib-compressed, with profile name and method byte.
export const ICC_ZLIB = Uint8Array.of(
  120, 218, 149, 145, 57, 75, 3, 81, 20, 133, 191, 36, 138, 65, 35, 226,
  82, 136, 88, 164, 136, 34, 162, 32, 10, 98, 41, 17, 76, 19, 45, 146,
  8, 70, 109, 38, 99, 22, 33, 203, 48, 147, 32, 193, 86, 176, 177, 8,
  88, 136, 54, 110, 133, 255, 64, 91, 193, 86, 65, 16, 20, 65, 196, 218,
  210, 173, 145, 48, 222, 231, 8, 9, 162, 133, 111, 120, 115, 63, 206, 204,
  185, 220, 119, 30, 184, 195, 89, 61, 103, 53, 76, 66, 46, 95, 52, 35,
  161, 160, 127, 62, 190, 224, 111, 122, 194, 71, 7, 94, 218, 25, 212, 116,
  203, 152, 137, 78, 199, 248, 115, 189, 223, 224, 82, 245, 122, 88, 245, 226,
  127, 171, 101, 57, 105, 233, 224, 242, 10, 143, 235, 134, 89, 20, 150, 105,
  8, 175, 22, 13, 197, 155, 194, 93, 122, 70, 91, 22, 222, 23, 30, 50,
  101, 64, 225, 11, 165, 39, 28, 126, 84, 156, 118, 248, 85, 177, 25, 139,
  76, 129, 91, 245, 244, 167, 235, 56, 81, 199, 122, 198, 204, 9, 15, 8,
  7, 114, 217, 146, 254, 61, 143, 58, 137, 47, 153, 159, 139, 74, 237, 145,
  221, 139, 69, 132, 16, 65, 252, 36, 40, 177, 66, 150, 34, 195, 82, 243,
  146, 217, 239, 190, 145, 47, 223, 44, 5, 241, 232, 242, 54, 40, 99, 138,
  35, 77, 70, 188, 67, 162, 150, 164, 107, 82, 106, 74, 244, 164, 60, 89,
  202, 42, 247, 159, 121, 90, 169, 177, 81, 167, 187, 47, 8, 141, 15, 182,
  253, 210, 7, 77, 91, 80, 173, 216, 246, 199, 129, 109, 87, 15, 193, 115,
  15, 103, 249, 154, 191, 32, 57, 77, 188, 137, 94, 169, 105, 129, 61, 104,
  91, 135, 147, 243, 154, 150, 216, 134, 211, 13, 232, 190, 51, 52, 83, 251,
  146, 60, 178, 221, 169, 20, 60, 31, 67, 107, 28, 58, 175, 160, 121, 209,
  201, 234, 251, 59, 71, 183, 16, 91, 147, 43, 186, 132, 157, 93, 232, 151,
  255, 219, 150, 62, 1, 40, 62, 104, 28,
)
export const iccp = () => chunk('iCCP', concat(Uint8Array.of(115, 82, 71, 66, 0, 0), ICC_ZLIB))
export const plte = () => chunk('PLTE', Uint8Array.of(1, 2, 3))
export const text = () => chunk('tEXt', Uint8Array.of(75, 101, 121, 0, 118))

/** The baseline is a fully decodable PNG with transparent RGB and no colour chunks. */
export const BASELINE = () => concat(sig, ihdr(), idat(), iend())

/** Fixed samples: [id, bytes, mode, requestDensity]; mode drives independent expectations. */
export function fixedSamples() {
  const brokenCrc = (() => {
    const bytes = BASELINE()
    bytes[20] ^= 1
    return bytes
  })()
  return [
    ['no-colour', BASELINE(), 'insert'],
    ['multi-idat', concat(sig, ihdr(), ...splitIdats(3), iend()), 'insert'],
    ['legal-icc', concat(sig, ihdr(), iccp(), idat(), iend()), 'insert'],
    ['legal-srgb', concat(sig, ihdr(), srgb(), idat(), iend()), 'insert'],
    ['gama-chrm', concat(sig, ihdr(), gama(), chrm(), idat(), iend()), 'insert'],
    ['colour-phys-replace', concat(sig, ihdr(), iccp(), phys(1, 2), plte(), ...splitIdats(2), iend()), 'replace'],
    ['plte-insert', concat(sig, ihdr(), iccp(), plte(), idat(), iend()), 'insert'],
    ['phys-unit0-replace', concat(sig, ihdr(), phys(1, 2, 0), idat(), iend()), 'replace'],
    ['phys-unit0-keep', concat(sig, ihdr(), phys(1, 2, 0), idat(), iend()), 'keep', false],
    ['phys-max', concat(sig, ihdr(), phys(2147483647, 2147483647), idat(), iend()), 'replace'],
    ['phys-x-overflow', concat(sig, ihdr(), phys(0x80000000, 1), idat(), iend()), 'reject'],
    ['phys-y-overflow', concat(sig, ihdr(), phys(1, 0x80000000), idat(), iend()), 'reject'],
    ['phys-unit2', concat(sig, ihdr(), phys(1, 1, 2), idat(), iend()), 'reject'],
    ['phys-short', concat(sig, ihdr(), phys(1, 1, 1, 8), idat(), iend()), 'reject'],
    ['phys-duplicate', concat(sig, ihdr(), phys(1, 1), phys(1, 1), idat(), iend()), 'reject'],
    ['phys-after-idat', concat(sig, ihdr(), idat(), phys(1, 1), iend()), 'reject'],
    ['bad-crc', brokenCrc, 'reject'],
    ['truncated', BASELINE().subarray(0, -3), 'reject'],
    ['no-iend', concat(sig, ihdr(), idat()), 'reject'],
    ['trailing', concat(BASELINE(), Uint8Array.of(1)), 'reject'],
    ['bad-signature', (() => { const b = BASELINE(); b[0] = 0; return b })(), 'reject'],
    ['no-ihdr', concat(sig, idat(), iend()), 'reject'],
    ['short-ihdr', concat(sig, chunk('IHDR', new Uint8Array(12)), idat(), iend()), 'reject'],
    ['duplicate-ihdr', concat(sig, ihdr(), ihdr(), idat(), iend()), 'reject'],
    ['no-idat', concat(sig, ihdr(), iend()), 'reject'],
    ['split-idat', concat(sig, ihdr(), ...splitIdats(2).flatMap((c, i) => i === 0 ? [c, text()] : [c]), iend()), 'reject'],
    ['duplicate-iend', concat(sig, ihdr(), idat(), iend(), iend()), 'reject'],
    ['nonempty-iend', concat(sig, ihdr(), idat(), chunk('IEND', Uint8Array.of(1))), 'reject'],
  ]
}

/** Independent parser returning chunk details plus pHYs fields and decoded RGBA dimensions. */
export function parsePng(bytes) {
  if (bytes.length < 8 || sig.some((b, i) => bytes[i] !== b)) throw new Error('Invalid PNG signature')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const list = []
  let at = 8
  while (at < bytes.length) {
    if (bytes.length - at < 12) throw new Error('Truncated chunk')
    const length = view.getUint32(at)
    const end = at + 12 + length
    if (length > 0x7fffffff || end > bytes.length) throw new Error('Truncated chunk')
    const crc = testCrc(bytes, at + 4, at + 8 + length)
    if (crc !== view.getUint32(at + 8 + length)) throw new Error('Bad chunk CRC')
    list.push({
      type: String.fromCharCode(...bytes.subarray(at + 4, at + 8)),
      length, at, crc,
      data: bytes.subarray(at + 8, at + 8 + length),
    })
    at = end
  }
  if (at !== bytes.length) throw new Error('Trailing bytes')
  return list
}
export const readPhys = (bytes) => {
  const items = parsePng(bytes).filter((c) => c.type === 'pHYs')
  if (items.length > 1) throw new Error('Duplicate pHYs')
  if (!items.length) return null
  if (items[0].length !== 9) throw new Error('Invalid pHYs length')
  const view = new DataView(items[0].data.buffer, items[0].data.byteOffset, 9)
  return { x: view.getUint32(0), y: view.getUint32(4), unit: items[0].data[8] }
}
export const stripPhys = (bytes) => {
  const list = parsePng(bytes)
  const item = list.find((c) => c.type === 'pHYs')
  if (!item) return bytes.slice()
  return concat(bytes.subarray(0, item.at), bytes.subarray(item.at + 12 + item.length))
}
