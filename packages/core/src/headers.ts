import { validDimensions } from '@photoshop-pipeline/image'

type Size = { width: number; height: number }

const IHDR = 0x49484452
const IDAT = 0x49444154
const IEND = 0x49454e44

function same(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.length >= prefix.length && prefix.every((value, i) => bytes[i] === value)
}

// The decoder accepts PNGs with corrupt chunk checksums. Check the encoded
// bytes before they reach WASM, without allocating a decoded image in validate.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  return value
})

export function pngSize(bytes: Uint8Array): Size | undefined {
  if (bytes.length < 45 || !same(bytes, [137, 80, 78, 71, 13, 10, 26, 10])) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== IHDR) return undefined
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  if (!validDimensions(width, height)) return undefined
  let hasData = false
  let position = 8
  while (position + 12 <= bytes.length) {
    const length = view.getUint32(position)
    const end = position + length + 12
    if (end > bytes.length) return undefined
    let crc = 0xffffffff
    for (let i = position + 4; i < end - 4; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255]
    if (~crc >>> 0 !== view.getUint32(end - 4)) return undefined
    const kind = view.getUint32(position + 4)
    if (kind === IHDR && position !== 8) return undefined
    if (kind === IDAT && length > 0) hasData = true
    if (kind === IEND)
      return length === 0 && hasData && end === bytes.length ? { width, height } : undefined
    position = end
  }
  return undefined
}

export function jpegSize(bytes: Uint8Array): Size | undefined {
  if (
    !same(bytes, [255, 216]) ||
    bytes.length < 6 ||
    bytes[bytes.length - 2] !== 255 ||
    bytes[bytes.length - 1] !== 217
  )
    return undefined
  let position = 2
  let size: Size | undefined
  while (position + 4 <= bytes.length) {
    if (bytes[position++] !== 255) return undefined
    while (bytes[position] === 255) position++
    const marker = bytes[position++]
    if (marker === undefined || marker === 217) break
    if (marker === 1 || (marker >= 208 && marker <= 215)) continue
    if (position + 2 > bytes.length) break
    const length = bytes[position]! * 256 + bytes[position + 1]!
    if (length < 2 || position + length > bytes.length) break
    if (marker === 218) {
      // A frame alone is insufficient. Require an SOS header and scan data before EOI.
      if (length < 8 || length !== 6 + 2 * bytes[position + 2]! || position + length >= bytes.length - 2)
        return undefined
      return size
    }
    if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
      if (size || length < 11 || length !== 8 + 3 * bytes[position + 7]!) return undefined
      const height = bytes[position + 3]! * 256 + bytes[position + 4]!
      const width = bytes[position + 5]! * 256 + bytes[position + 6]!
      if (!validDimensions(width, height)) return undefined
      size = { width, height }
    }
    position += length
  }
  return undefined
}

export function psdData(bytes: Uint8Array): boolean {
  if (bytes.length < 26 || !same(bytes, [56, 66, 80, 83, 0]) || (bytes[5] !== 1 && bytes[5] !== 2))
    return false
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return validDimensions(view.getUint32(18), view.getUint32(14))
}
