import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeImage, decodeImage } from '../dist/codecs.js'
import { writePngOptions } from '../dist/png-chunks.js'
import {
  colorSamples, colourTypes, stripColourAndPhys, parsePng, readPhys, EXPECTED_RGBA, FIXED_PPM,
  chunk, concat, sig, ihdr, idat, iend, srgb, iccp, plte, text, tIME, phys,
} from './color-samples.mjs'

const samples = new Map(colorSamples().map(([id, bytes]) => [id, bytes]))
const types = (bytes) => colourTypes(bytes)
const COLORS = ['sRGB', 'iCCP', 'gAMA', 'cHRM', 'cICP', 'mDCV', 'cLLI']
const coloursOf = (bytes) => types(bytes).filter((t) => COLORS.includes(t))

test('color sRGB writes exactly one sRGB intent byte 0 after IHDR and clears all conflicts', () => {
  const input = samples.get('all-conflict')
  const before = input.slice()
  const out = writePngOptions(input, { color: 'srgb' })
  const list = parsePng(out)
  assert.deepEqual(coloursOf(out), ['sRGB'])
  const item = list.find((c) => c.type === 'sRGB')
  assert.deepEqual([...item.data], [0], 'perceptual rendering intent')
  assert.equal(item.at, list[0].at + 12 + list[0].length, 'sRGB starts immediately after IHDR')
  assert.equal(list[1].type, 'sRGB', 'colour chunk precedes PLTE and IDAT')
  assert.ok(types(out).indexOf('sRGB') < types(out).indexOf('PLTE'))
  assert.ok(types(out).indexOf('sRGB') < types(out).indexOf('IDAT'))
  assert.deepEqual([...stripColourAndPhys(out)], [...stripColourAndPhys(before)], 'all other bytes identical')
  assert.deepEqual([...input], [...before], 'input view unchanged')
  assert.equal(list.find((c) => c.type === 'pHYs').length, 9)
  assert.deepEqual([readPhys(out).x, readPhys(out).y, readPhys(out).unit], [1, 2, 1])
})

test('color unmarked strips every declaration without adding one', () => {
  const input = samples.get('all-conflict')
  const out = writePngOptions(input, { color: 'unmarked' })
  assert.deepEqual(coloursOf(out), [])
  assert.deepEqual([...stripColourAndPhys(out)], [...stripColourAndPhys(input)])
  assert.deepEqual([readPhys(out).x, readPhys(out).y], [1, 2], 'pHYs survives')
})

test('resolution and color in the same single pass keep both results', () => {
  const input = samples.get('all-conflict')
  const out = writePngOptions(input, { color: 'srgb', ppm: FIXED_PPM })
  const order = types(out)
  assert.deepEqual(coloursOf(out), ['sRGB'])
  assert.equal(order.filter((t) => t === 'pHYs').length, 1)
  assert.ok(order.indexOf('sRGB') < order.indexOf('pHYs'))
  assert.ok(order.indexOf('pHYs') < order.indexOf('PLTE'))
  assert.ok(order.indexOf('pHYs') < order.indexOf('IDAT'))
  assert.deepEqual([readPhys(out).x, readPhys(out).y], [2835, 5669])
  assert.deepEqual([...stripColourAndPhys(out)], [...stripColourAndPhys(input)])
})

test('public encodeImage fourth argument sends color without disturbing resolution or RGBA', async () => {
  const image = { width: 1, height: 1, data: new Uint8ClampedArray([1, 2, 3, 255]) }
  const resolution = { x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } }
  const encoded = await encodeImage(image, 'png', undefined, { resolution, color: 'srgb' })
  const list = parsePng(encoded)
  assert.deepEqual(coloursOf(encoded), ['sRGB'])
  assert.deepEqual([...list.find((c) => c.type === 'sRGB').data], [0])
  assert.deepEqual([readPhys(encoded).x, readPhys(encoded).y], [2835, 5669])
  assert.deepEqual([...(await decodeImage(encoded)).data], [...image.data])
  const plain = await encodeImage(image, 'png', undefined, {})
  assert.deepEqual(coloursOf(plain), [], 'no inferred sRGB')
  const unmarked = await encodeImage(image, 'png', undefined, { color: 'unmarked' })
  assert.deepEqual(coloursOf(unmarked), [])
  for (const format of ['jpeg', 'webp'])
    await assert.rejects(encodeImage(image, format, 90, { color: 'srgb' }), TypeError)
})

test('legal sRGB intents 0-3 are accepted and every out-of-range intent is rejected', () => {
  for (const id of ['srgb-only', 'srgb-intent-1', 'srgb-intent-2', 'srgb-intent-3', 'late-srgb-intent-3'])
    assert.doesNotThrow(() => writePngOptions(samples.get(id), { color: 'srgb' }), id)
  for (const id of ['srgb-intent-4', 'srgb-intent-255'])
    assert.throws(() => writePngOptions(samples.get(id), { color: 'srgb' }), undefined, id)
  // A legal old intent is cleared, and the newly written declaration is always intent 0.
  for (const id of ['srgb-only', 'srgb-intent-1', 'srgb-intent-2', 'srgb-intent-3', 'late-srgb-intent-3']) {
    const out = writePngOptions(samples.get(id), { color: 'srgb' })
    assert.deepEqual([...parsePng(out).find((c) => c.type === 'sRGB').data], [0], id + ' new intent')
  }
})

test('the new sRGB and pHYs go immediately after IHDR even when the old declaration came later', () => {
  for (const id of ['late-icc', 'late-srgb-intent-3']) {
    const input = samples.get(id)
    const before = input.slice()
    for (const options of [{ color: 'srgb' }, { color: 'srgb', ppm: FIXED_PPM }]) {
      const out = writePngOptions(input, options)
      const list = parsePng(out)
      const order = types(out)
      assert.deepEqual(coloursOf(out), ['sRGB'], id + ' exactly one declaration')
      assert.equal(list[1].type, 'sRGB', id + ' sRGB immediately after IHDR')
      assert.equal(list[1].at, list[0].at + 12 + list[0].length, id + ' sRGB offset')
      assert.deepEqual([...list[1].data], [0], id + ' new intent 0')
      assert.deepEqual([...stripColourAndPhys(out)], [...stripColourAndPhys(before)], id + ' all other bytes identical')
      assert.deepEqual([...input], [...before], id + ' input view unchanged')
      const expectedPhys = options.ppm ? [FIXED_PPM.x, FIXED_PPM.y] : [1, 2]
      assert.deepEqual([readPhys(out).x, readPhys(out).y], expectedPhys, id + ' pHYs value')
      if (options.ppm) {
        assert.equal(list[2].type, 'pHYs', id + ' pHYs immediately after sRGB')
        assert.deepEqual(order.slice(0, 3), ['IHDR', 'sRGB', 'pHYs'], id + ' leading chunk order')
        assert.ok(order.indexOf('pHYs') < order.indexOf('tIME'))
        assert.ok(order.indexOf('pHYs') < order.indexOf('PLTE'))
        assert.ok(order.indexOf('pHYs') < order.indexOf('IDAT'))
      } else {
        assert.equal(list[2].type, 'tIME', id + ' surviving chunk follows the new sRGB')
        assert.ok(order.indexOf('sRGB') < order.indexOf('pHYs'))
        assert.deepEqual(order.filter((t) => t === 'pHYs'), ['pHYs'])
      }
    }
    assert.doesNotThrow(() => writePngOptions(input, { color: 'unmarked' }), id + ' unmarked')
    assert.deepEqual(coloursOf(writePngOptions(input, { color: 'unmarked' })), [], id + ' unmarked clears all')
  }
})

test('written bytes, input immutability and offset safety cover the public combination and extreme synthetic layouts', async () => {
  // Scope of this case: the independent assembly, input snapshot and offset
  // sentinels below prove WHICH bytes the writer produces and that it does not
  // mutate its input. They do NOT prove how many times the writer scans or
  // assembles: a DataView, a bound subarray and a typed-array .set() bypass any
  // input Proxy, and this test has no instrumented build of png-chunks.ts.
  // The RFC asks for a single scan and a single assembly; pass counts are left
  // to the source-level implementation, not claimed here.
  // Take a byte snapshot before the operation and compare the whole input
  // afterwards, so any in-place mutation is visible.
  const check = (input, options, label) => {
    const snapshot = input.slice()
    const out = writePngOptions(input, options)
    assert.deepEqual([...out], [...expectedOutput(input, options)], label + ' identical to the independent assembly')
    assert.deepEqual([...input], [...snapshot], label + ' input unchanged')
    // A no-op decision may legitimately return the same view; any mutation of
    // the original bytes is still caught by the snapshot above.
    if (out.buffer === input.buffer)
      assert.deepEqual([...input], [...snapshot], label + ' aliased output left the input unchanged')
  }
  // Independent assembly: only the declared removals and insertions, recomputed
  // with the test-side CRC and parser, with no production writer reuse.
  const expectedOutput = (input, options) => {
    const list = parsePng(input)
    const ihdrEnd = list[0].at + 12 + list[0].length
    const removed = options.color === undefined ? [] : list.filter((c) => COLORS.includes(c.type))
    const insertionAt = (() => {
      if (options.ppm === undefined) return ihdrEnd
      if (options.color !== undefined) return ihdrEnd
      const phys = list.find((c) => c.type === 'pHYs')
      if (phys) return phys.at
      let at = ihdrEnd
      for (;;) {
        const next = list.find((c) => c.at === at)
        if (!next || !COLORS.includes(next.type)) break
        at += 12 + next.length
      }
      return at
    })()
    const phys = list.find((c) => c.type === 'pHYs')
    if (options.ppm !== undefined && phys) removed.push(phys)
    const parts = []
    let cursor = 0
    const additions = [
      ...(options.color === 'srgb' ? [chunk('sRGB', Uint8Array.of(0))] : []),
      ...(options.ppm !== undefined ? [chunk('pHYs', Uint8Array.of(
        options.ppm.x >>> 24, options.ppm.x >>> 16, options.ppm.x >>> 8, options.ppm.x,
        options.ppm.y >>> 24, options.ppm.y >>> 16, options.ppm.y >>> 8, options.ppm.y, 1,
      ))] : []),
    ]
    if (additions.length) { parts.push(input.subarray(0, insertionAt)); parts.push(...additions); cursor = insertionAt }
    for (const item of removed.sort((a, b) => a.at - b.at)) {
      parts.push(input.subarray(cursor, item.at))
      cursor = item.at + 12 + item.length
    }
    parts.push(input.subarray(cursor))
    return concat(...parts)
  }
  for (const [id, input] of samples) {
    if (id.startsWith('reject-')) continue
    for (const options of [{ color: 'srgb' }, { color: 'unmarked' }, { color: 'srgb', ppm: FIXED_PPM }, { ppm: FIXED_PPM }]) {
      const legal = !['srgb-empty', 'srgb-two-bytes', 'duplicate-srgb', 'srgb-intent-4', 'srgb-intent-255'].includes(id)
      if (!legal) assert.throws(() => writePngOptions(input, options), undefined, id)
      else check(input, options, id + ' ' + JSON.stringify(options))
    }
  }
  // Extreme distributions: many leading declarations, many trailing ancillary
  // chunks, many consecutive IDATs and a late declaration after PLTE.
  const extreme = (colourAtEnd) => {
    const leading = Array.from({ length: 12 }, () => text())
    const trailing = Array.from({ length: 12 }, () => tIME())
    const declarations = [iccp(), srgb(), chunk('gAMA', Uint8Array.of(0, 0, 0xaf, 0xc8))]
    return concat(sig, ihdr(), ...(colourAtEnd ? [] : declarations), ...leading, plte(),
      ...(colourAtEnd ? declarations : []), ...trailing, ...Array.from({ length: 16 }, (_, i) => chunk('IDAT', Uint8Array.of(i))), iend())
  }
  for (const input of [extreme(false), extreme(true)])
    for (const options of [{ color: 'srgb' }, { color: 'srgb', ppm: FIXED_PPM }])
      check(input, options, 'extreme ' + JSON.stringify(options))
  // Trusted-boundary negative control: a non-zero byteOffset subarray with
  // front/back sentinels. A DataView built on bytes.buffer without the view's
  // byteOffset, or a write into the wrong view, must be caught by the snapshot.
  for (const options of [{ color: 'srgb', ppm: FIXED_PPM }, { ppm: FIXED_PPM }, { color: 'unmarked' }]) {
    const original = samples.get('all-conflict')
    const backing = new Uint8Array(original.length + 10).fill(77)
    backing.set(original, 5)
    const view = backing.subarray(5, 5 + original.length)
    const beforeView = view.slice()
    const beforeBacking = backing.slice()
    const out = writePngOptions(view, options)
    assert.deepEqual([...out], [...expectedOutput(original, options)], 'offset view matches the independent assembly')
    assert.deepEqual([...view], [...beforeView], 'offset input view unchanged')
    assert.deepEqual([...backing], [...beforeBacking], 'sentinels and offset view unchanged in the backing store')
    assert.equal(readPhys(out).unit, 1, 'offset view still gets a valid pHYs')
  }
  // The real public combination: jSquash output plus both options.
  const image = { width: 2, height: 1, data: new Uint8ClampedArray([220, 12, 50, 255, 11, 60, 200, 128]) }
  const resolution = { x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } }
  const encoded = await encodeImage(image, 'png', undefined, { resolution, color: 'srgb' })
  assert.deepEqual(types(encoded).slice(0, 3), ['IHDR', 'sRGB', 'pHYs'])
  assert.deepEqual([...parsePng(encoded).find((c) => c.type === 'sRGB').data], [0])
  assert.deepEqual([readPhys(encoded).x, readPhys(encoded).y], [2835, 5669])
  assert.deepEqual([...(await decodeImage(encoded)).data], [...image.data])
})

test('malformed samples and illegal colour options are rejected', () => {
  for (const [id, bytes] of samples) {
    if (id.startsWith('reject-')) assert.throws(() => writePngOptions(bytes, { color: 'srgb' }), undefined, id)
  }
  assert.throws(() => writePngOptions(samples.get('plain'), { color: 'other' }), TypeError)
  assert.throws(() => writePngOptions(samples.get('plain'), { color: null }), TypeError)
  assert.throws(() => writePngOptions(samples.get('srgb-empty'), { color: 'unmarked' }), undefined, 'short sRGB')
  assert.throws(() => writePngOptions(samples.get('duplicate-srgb'), { color: 'srgb' }), undefined, 'duplicate sRGB')
  assert.throws(() => writePngOptions(samples.get('srgb-two-bytes'), { color: 'srgb' }), undefined, 'bad intent byte')
  for (const id of ['srgb-intent-4', 'srgb-intent-255'])
    assert.throws(() => writePngOptions(samples.get(id), { color: 'unmarked' }), undefined, id)
})

test('excluded declarations are removed from a written PNG and its decoded RGBA is intact', async () => {
  for (const [id, input] of samples) {
    if (id.startsWith('reject-') || ['srgb-empty', 'srgb-two-bytes', 'duplicate-srgb', 'srgb-intent-4', 'srgb-intent-255'].includes(id)) continue
    const out = writePngOptions(input, { color: 'srgb', ppm: FIXED_PPM })
    assert.deepEqual([...(await decodeImage(out)).data], EXPECTED_RGBA, id + ' decodable RGBA')
    assert.deepEqual(coloursOf(out), ['sRGB'], id + ' exactly one declaration')
    assert.equal(out.byteOffset, 0, id + ' tight output view')
  }
})
