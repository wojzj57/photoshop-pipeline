import type { PngEncodeOptions, PixelsPerMetre } from './resolution.js'

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]
const MAX_CHUNK_LENGTH = 2 ** 31 - 1
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

interface Chunk {
  start: number
  end: number
  data: number
  dataEnd: number
  length: number
  type: string
}

function chunkType(view: DataView, offset: number): string {
  let name = ''
  for (let i = 0; i < 4; i++) name += String.fromCharCode(view.getUint8(offset + i))
  return name
}

/** Scan the encoded PNG once, checking the structure this entry point may rewrite. */
function scan(bytes: Uint8Array): Chunk[] {
  const end = bytes.byteLength
  if (end < 8 || SIGNATURE.some((byte, i) => bytes[i] !== byte))
    throw new Error('Invalid PNG signature')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunks: Chunk[] = []
  let offset = 8
  let idatCount = 0
  let idatDone = false
  let ihdrCount = 0
  let iendCount = 0
  while (offset < end) {
    if (end - offset < 12) throw new Error('Truncated PNG chunk header')
    const length = view.getUint32(offset)
    if (length > MAX_CHUNK_LENGTH) throw new Error('PNG chunk length exceeds the four-byte integer limit')
    const data = offset + 8
    const dataEnd = data + length
    const chunkEnd = dataEnd + 4
    if (chunkEnd > end) throw new Error('Truncated PNG chunk')
    const type = chunkType(view, offset + 4)
    if (crc32(bytes, offset + 4, dataEnd) !== view.getUint32(dataEnd))
      throw new Error('PNG chunk CRC mismatch: ' + type)
    const chunk: Chunk = { start: offset, end: chunkEnd, data, dataEnd, length, type }
    chunks.push(chunk)
    if (type === 'IHDR') {
      ihdrCount++
      if (ihdrCount > 1 || chunks.length !== 1 || length !== 13)
        throw new Error('PNG requires exactly one 13-byte IHDR first')
    }
    if (type === 'IDAT') {
      if (idatDone) throw new Error('PNG IDAT chunks must be consecutive')
      idatCount++
    } else if (idatCount) idatDone = true
    if (type === 'IEND') {
      iendCount++
      if (iendCount > 1 || length !== 0 || chunkEnd !== end)
        throw new Error('PNG requires exactly one empty IEND at the end')
    }
    offset = chunkEnd
  }
  if (ihdrCount !== 1 || idatCount < 1 || iendCount !== 1)
    throw new Error('PNG is missing IHDR, IDAT or IEND')
  return chunks
}

/** Every chunk whose meaning conflicts with an explicit sRGB or unmarked decision. */
const COLOR_CHUNKS: readonly string[] = [
  'sRGB', 'iCCP', 'gAMA', 'cHRM', 'cICP', 'mDCV', 'cLLI',
]

function physChunk(ppm: PixelsPerMetre): Uint8Array {
  const chunk = new Uint8Array(21)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, 9)
  chunk.set([112, 72, 89, 115], 4) // pHYs
  view.setUint32(8, ppm.x)
  view.setUint32(12, ppm.y)
  chunk[16] = 1 // metre
  view.setUint32(17, crc32(chunk, 4, 17))
  return chunk
}

function srgbChunk(): Uint8Array {
  // One-byte perceptual rendering intent, independent of the engine's conversion intent.
  const chunk = new Uint8Array(13)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, 1)
  chunk.set([115, 82, 71, 66], 4) // sRGB
  chunk[8] = 0
  view.setUint32(9, crc32(chunk, 4, 9))
  return chunk
}

function checkColorChunks(bytes: Uint8Array, chunks: readonly Chunk[]): void {
  const firstIdat = chunks.find((chunk) => chunk.type === 'IDAT')!.start
  const seen = new Set<string>()
  for (const chunk of chunks) {
    if (!COLOR_CHUNKS.includes(chunk.type)) continue
    if (chunk.start > firstIdat) throw new Error('Colour declaration after IDAT')
    if (seen.has(chunk.type)) throw new Error('Duplicate ' + chunk.type + ' chunk')
    seen.add(chunk.type)
    // PNG rendering intent is a single byte with four defined values (§11.3.2).
    if (chunk.type === 'sRGB' && (chunk.length !== 1 || bytes[chunk.data]! > 3))
      throw new Error('Invalid sRGB rendering intent')
  }
}

/**
 * The single PNG chunk-writing entry point for #4 and #5. One scan verifies
 * every chunk and its CRC against the original view; its verified offsets then
 * drive one removal plan and one assembly. Without either request the encoded
 * bytes are returned unchanged.
 */
export function writePngOptions(bytes: Uint8Array, options: PngEncodeOptions & { readonly ppm?: PixelsPerMetre }): Uint8Array {
  // The caller resolves densities once, before its first asynchronous step.
  const ppm = options.ppm
  const color = options.color
  if (color !== undefined && color !== 'srgb' && color !== 'unmarked')
    throw new TypeError('Invalid PNG colour declaration')
  if (ppm === undefined && color === undefined && Object.keys(options).length === 0) return bytes
  const chunks = scan(bytes)
  checkColorChunks(bytes, chunks)
  const before = chunks.filter((chunk) => chunk.type === 'pHYs')
  if (before.length > 1) throw new Error('Duplicate pHYs chunk')
  const existing = before[0]
  if (existing) {
    const firstIdat = chunks.find((chunk) => chunk.type === 'IDAT')!.start
    if (existing.length !== 9) throw new Error('Invalid pHYs length')
    const unit = bytes[existing.data + 8]!
    if (unit !== 0 && unit !== 1) throw new Error('Invalid pHYs unit')
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const x = view.getUint32(existing.data)
    const y = view.getUint32(existing.data + 4)
    if (x > MAX_CHUNK_LENGTH || y > MAX_CHUNK_LENGTH) throw new Error('pHYs integer exceeds PNG limit')
    if (existing.start > firstIdat) throw new Error('pHYs after IDAT')
  }
  if (ppm === undefined && color === undefined) return bytes

  const ihdr = chunks[0]! // scan guarantees exactly one IHDR first
  const removed = new Set<number>()
  if (color !== undefined) {
    for (const chunk of chunks) if (COLOR_CHUNKS.includes(chunk.type)) removed.add(chunk.start)
  }
  const additions: Uint8Array[] = []
  // A colour decision publishes its new chunks immediately after IHDR, colour
  // first, pHYs second; all other chunks keep their original order and bytes.
  let insertAt = ihdr.end
  if (color === 'srgb') additions.push(srgbChunk())
  if (ppm !== undefined) {
    additions.push(physChunk(ppm))
    if (existing) {
      // Without a colour decision an existing pHYs is replaced in place; with
      // one it is replaced at the IHDR insertion point instead.
      removed.add(existing.start)
      if (color === undefined) insertAt = existing.start
    } else if (color === undefined) {
      // A density-only pHYs follows the leading colour declarations.
      let at = ihdr.end
      for (;;) {
        const next = chunks.find((chunk) => chunk.start === at)
        if (!next || !COLOR_CHUNKS.includes(next.type)) break
        at = next.end
      }
      insertAt = at
    }
  }
  if (!additions.length && !removed.size) return bytes

  let size = bytes.byteLength
  for (const chunk of chunks) if (removed.has(chunk.start)) size -= chunk.end - chunk.start
  for (const addition of additions) size += addition.length
  const output = new Uint8Array(size)
  let at = 0
  const put = (piece: Uint8Array) => { output.set(piece, at); at += piece.length }
  let cursor = 0
  if (additions.length) {
    put(bytes.subarray(0, insertAt))
    for (const addition of additions) put(addition)
    cursor = insertAt
  }
  for (const chunk of chunks) {
    if (!removed.has(chunk.start)) continue
    put(bytes.subarray(cursor, chunk.start))
    cursor = chunk.end
  }
  put(bytes.subarray(cursor))
  return output
}
