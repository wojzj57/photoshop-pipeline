// #5 fixed PNG samples, independently constructed. No production chunk writer,
// CRC routine, conversion helper or codec is imported here.
import {
  chunk, concat, sig, ihdr, idat, iend, phys, parsePng, stripPhys, readPhys,
  EXPECTED_RGBA, gama, chrm, srgb, iccp, plte, splitIdats, text,
} from '../../../scripts/resolution-samples.mjs'

export {
  chunk, concat, sig, ihdr, idat, iend, phys, parsePng, stripPhys, readPhys,
  EXPECTED_RGBA, gama, chrm, srgb, iccp, plte, splitIdats, text,
}

export const cICP = () => chunk('cICP', Uint8Array.of(1, 1, 1, 1))
export const mDCV = () => chunk('mDCV', new Uint8Array(24))
export const cLLI = () => chunk('cLLI', new Uint8Array(4))
export const srgbIntent = (byte = 0) => chunk('sRGB', Uint8Array.of(byte))

/** All seven declarations that must be cleared or replaced by a colour decision. */
export const allColourChunks = () => [
  srgb(), iccp(), gama(), chrm(), cICP(), mDCV(), cLLI(),
]

/** A non-colour ancillary chunk that must survive around the colour insertion point. */
export const tIME = () => chunk('tIME', Uint8Array.of(7, 232, 1, 2, 3, 4, 5))

/** Remove pHYs and every colour declaration, leaving every other byte unchanged. */
export const stripColourAndPhys = (bytes) => {
  let current = bytes
  for (;;) {
    const item = parsePng(current).find((c) => c.type === 'pHYs' ||
      ['sRGB', 'iCCP', 'gAMA', 'cHRM', 'cICP', 'mDCV', 'cLLI'].includes(c.type))
    if (!item) return current instanceof Uint8Array ? current.slice() : current
    current = concat(current.subarray(0, item.at), current.subarray(item.at + 12 + item.length))
  }
}

export const colourTypes = (bytes) => parsePng(bytes).map((c) => c.type)

/** Fixed samples: [id, bytes]; every sample is decodable unless its id says reject. */
export function colorSamples() {
  const badCrc = (() => {
    const bytes = concat(sig, ihdr(), idat(), iend())
    bytes[20] ^= 1
    return bytes
  })()
  return [
    ['plain', concat(sig, ihdr(), idat(), iend())],
    ['srgb-only', concat(sig, ihdr(), srgb(), idat(), iend())],
    ['icc-only', concat(sig, ihdr(), iccp(), idat(), iend())],
    ['all-conflict', concat(sig, ihdr(), ...allColourChunks(), phys(1, 2), plte(), ...splitIdats(2), iend())],
    ['all-conflict-no-phys', concat(sig, ihdr(), ...allColourChunks(), tIME(), plte(), idat(), iend())],
    // An existing legal colour declaration later in the pre-IDAT range must not
    // leave a newly published sRGB stuck behind it.
    ['late-icc', concat(sig, ihdr(), tIME(), plte(), iccp(), text(), phys(1, 2), idat(), iend())],
    ['late-srgb-intent-3', concat(sig, ihdr(), tIME(), plte(), srgbIntent(3), phys(1, 2), idat(), iend())],
    ['phys-only', concat(sig, ihdr(), phys(2835, 5669), idat(), iend())],
    ['icc-phys-plte', concat(sig, ihdr(), iccp(), phys(2835, 5669), plte(), ...splitIdats(2), iend())],
    ['srgb-intent-1', concat(sig, ihdr(), srgbIntent(1), idat(), iend())],
    ['srgb-intent-2', concat(sig, ihdr(), srgbIntent(2), idat(), iend())],
    ['srgb-intent-3', concat(sig, ihdr(), srgbIntent(3), idat(), iend())],
    ['srgb-empty', concat(sig, ihdr(), chunk('sRGB', new Uint8Array(0)), idat(), iend())],
    ['srgb-two-bytes', concat(sig, ihdr(), chunk('sRGB', Uint8Array.of(0, 0)), idat(), iend())],
    ['srgb-intent-4', concat(sig, ihdr(), srgbIntent(4), idat(), iend())],
    ['srgb-intent-255', concat(sig, ihdr(), srgbIntent(255), idat(), iend())],
    ['ancillary-then-idat', concat(sig, ihdr(), tIME(), text(), idat(), iend())],
    ['duplicate-srgb', concat(sig, ihdr(), srgb(), srgb(), idat(), iend())],
    ['reject-bad-crc', badCrc],
    ['reject-truncated', concat(sig, ihdr(), idat(), iend()).subarray(0, -3)],
    ['reject-no-iend', concat(sig, ihdr(), idat())],
    ['reject-duplicate-iend', concat(sig, ihdr(), idat(), iend(), iend())],
  ]
}

export const FIXED_PPM = { x: 2835, y: 5669 }
