import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeImage, decodeImage } from '../dist/codecs.js'
import { writePngOptions } from '../dist/png-chunks.js'
import { inflateSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fixedSamples, parsePng, readPhys, stripPhys, EXPECTED_RGBA, ICC_ZLIB, phys, ihdr, idat, iend, sig, concat, chunk,
} from '../../../scripts/resolution-samples.mjs'

const FIXED_PPM = { x: 2835, y: 5669 }
const samples = new Map(fixedSamples().map(([id, bytes, mode, request]) => [id, { bytes, mode, request: request ?? true }]))
const resolution = (x = 72, y = 144) => ({ x: { value: x, unit: 'PPI' }, y: { value: y, unit: 'PPI' } })
const types = (bytes) => parsePng(bytes).map((c) => c.type)
const ppmOf = (bytes) => {
  const info = readPhys(bytes)
  assert.ok(info)
  const item = parsePng(bytes).find((c) => c.type === 'pHYs')
  assert.equal(item.length, 9)
  return info
}
const withoutPhys = (bytes) => stripPhys(bytes)

test('the internal writer validates, replaces and inserts pHYs without touching other chunks', async () => {
  const positives = [...samples].filter(([, v]) => ['insert', 'replace', 'keep'].includes(v.mode))
  for (const [id, { bytes, mode, request }] of positives) {
    const original = bytes.slice()
    const out = writePngOptions(bytes, request ? { ppm: FIXED_PPM } : {})
    const list = parsePng(out)
    const position = list.findIndex((c) => c.type === 'pHYs')
    assert.ok(position > 0 && position < list.findIndex((c) => c.type === 'IDAT'), id)
    assert.equal(list.filter((c) => c.type === 'pHYs').length, 1, id)
    assert.deepEqual([...stripPhys(out)], [...withoutPhys(original)], id + ' every other byte identical')
    assert.deepEqual([...bytes], [...original], id + ' input unchanged')
    if (mode === 'replace') {
      assert.equal(out.length, original.length, 'replacement does not grow the file')
      assert.deepEqual([ppmOf(out).x, ppmOf(out).y, ppmOf(out).unit], [2835, 5669, 1])
    } else if (mode === 'insert') {
      assert.equal(out.length, original.length + 21)
      assert.deepEqual([ppmOf(out).x, ppmOf(out).y, ppmOf(out).unit], [2835, 5669, 1])
    } else {
      assert.equal(out, bytes, 'no density request returns the same view')
      assert.deepEqual([ppmOf(out).x, ppmOf(out).y, ppmOf(out).unit], [1, 2, 0])
      assert.equal(request, false)
    }
    assert.deepEqual([...(await decodeImage(out)).data], EXPECTED_RGBA, id + ' decodable RGBA')
  }
  // A byteOffset view of a legal colour sample works identically and keeps its sentinels.
  const sample = samples.get('legal-icc').bytes
  const padded = new Uint8Array(sample.length + 9).fill(77)
  padded.set(sample, 5)
  const view = padded.subarray(5, 5 + sample.length)
  assert.equal(view.byteOffset, 5)
  const onView = writePngOptions(view, { ppm: FIXED_PPM })
  assert.deepEqual([ppmOf(onView).x, ppmOf(onView).y], [2835, 5669])
  assert.equal(onView.byteOffset, 0, 'a fresh tight Uint8Array is returned')
  assert.equal(padded[0], 77)
  assert.equal(padded.at(-1), 77)
  assert.deepEqual(types(onView).filter((t) => t === 'iCCP'), ['iCCP'])
  // Assert the actual written result: pHYs follows colour chunks and precedes PLTE / IDAT.
  const colour = writePngOptions(samples.get('colour-phys-replace').bytes, { ppm: FIXED_PPM })
  const order = types(colour)
  assert.ok(order.indexOf('pHYs') > order.indexOf('iCCP'))
  assert.ok(order.indexOf('pHYs') < order.indexOf('PLTE'))
  assert.ok(order.indexOf('pHYs') < order.indexOf('IDAT'))
})

test('the internal writer rejects malformed PNG structures and illegal pHYs', () => {
  for (const [id, { bytes, mode }] of samples) {
    if (mode !== 'reject') continue
    assert.throws(() => writePngOptions(bytes, { ppm: FIXED_PPM }), undefined, id)
  }


})

test('the legal ICC sample carries a real sRGB profile, verified with Node only', async () => {
  const item = parsePng(samples.get('legal-icc').bytes).find((c) => c.type === 'iCCP')
  assert.equal(String.fromCharCode(...item.data.subarray(0, 4)), 'sRGB')
  assert.equal(item.data[4], 0, 'profile name NUL')
  assert.equal(item.data[5], 0, 'deflate compression method')
  assert.deepEqual([...item.data.subarray(6)], [...ICC_ZLIB])
  const profile = inflateSync(item.data.subarray(6))
  assert.equal(profile.readUInt32BE(0), profile.length, 'declared profile size matches')
  assert.equal(profile.subarray(36, 40).toString(), 'acsp', 'ICC signature')
  assert.equal(profile.subarray(16, 20).toString(), 'RGB ', 'data colour space')
  assert.equal(profile.subarray(20, 24).toString(), 'XYZ ', 'profile connection space')
  assert.equal(profile.subarray(12, 16).toString(), 'mntr', 'display device class')
  assert.equal(profile.subarray(4, 8).toString(), 'lcms', 'LittleCMS-generated CMM')
  const tags = profile.readUInt32BE(128)
  assert.equal(tags, 11, 'ICC tag count')
  for (let i = 0; i < tags; i++) {
    const at = 132 + i * 12
    assert.ok(at + 12 <= profile.length, 'tag entry fits the profile')
    const size = profile.readUInt32BE(at + 8)
    const offset = profile.readUInt32BE(at + 4)
    assert.ok(offset + size <= profile.length, 'tag payload fits the profile')
  }
  // A legal colour sample with an explicit density keeps its colour chunk decodable.
  const withDensity = writePngOptions(samples.get('legal-icc').bytes, { ppm: FIXED_PPM })
  assert.deepEqual([...(await decodeImage(withDensity)).data], EXPECTED_RGBA)
  assert.deepEqual([...stripPhys(withDensity)], [...samples.get('legal-icc').bytes])
})

// Optional, explicitly enabled external ICC reader check. The default suite must
// work with only the repository's declared Node dependencies.
test('the optional LittleCMS reader accepts the fixed ICC payload', { skip: !process.env.PIPELINE_ICC_LITTLECMS }, async () => {
  const item = parsePng(samples.get('legal-icc').bytes).find((c) => c.type === 'iCCP')
  const profile = inflateSync(item.data.subarray(6))
  const folder = await mkdtemp(join(tmpdir(), 'pipeline-icc-'))
  try {
    const file = join(folder, 'profile.icc')
    await writeFile(file, profile)
    const probe = 'from PIL import ImageCms\nimport io,sys\np=ImageCms.ImageCmsProfile(io.BytesIO(open(sys.argv[1],"rb").read()))\nprint(p.profile.xcolor_space, p.profile.device_class)\n'
    const result = spawnSync(process.env.PYTHON_LAUNCHER ?? 'py', ['-3', '-c', probe, file], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /RGB\s+mntr/, 'LittleCMS accepts the decompressed ICC payload')
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test('the public encodeImage rejects invalid options and non-PNG fourth arguments', async () => {
  const image = { width: 1, height: 1, data: new Uint8ClampedArray([1, 2, 3, 255]) }
  const baseline = await encodeImage(image, 'png')
  assert.equal(parsePng(baseline).some((c) => c.type === 'pHYs'), false)
  assert.equal((await encodeImage(image, 'png', 90, {})).length, baseline.length)
  assert.equal((await encodeImage(image, 'png', undefined, {})).length, baseline.length)
  for (const bad of [null, { x: { value: 0, unit: 'PPI' }, y: { value: 72, unit: 'PPI' } },
    { x: { value: 72, unit: 'PPI' } }, { x: { value: 72, unit: 'bad' }, y: { value: 72, unit: 'PPI' } },
    { x: { value: 0.004, unit: 'PPCM' }, y: { value: 30, unit: 'PPCM' } },
    { x: { value: 21474836.48, unit: 'PPCM' }, y: { value: 30, unit: 'PPCM' } }]) {
    await assert.rejects(encodeImage(image, 'png', undefined, { resolution: bad }), RangeError)
  }
  await assert.rejects(encodeImage(image, 'png', undefined, { resolution: null }), RangeError)
  for (const format of ['jpeg', 'webp']) {
    await assert.rejects(encodeImage(image, format, 90, {}), TypeError)
    await assert.rejects(encodeImage(image, format, 90, { resolution: resolution() }), TypeError)
  }
  const encoded = await encodeImage(image, 'png', undefined, { resolution: resolution(300, 300) })
  assert.deepEqual(ppmOf(encoded), { x: 11811, y: 11811, unit: 1 })
  assert.deepEqual([...(await decodeImage(encoded)).data], [...image.data])
})
