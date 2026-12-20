import test from 'node:test'
import assert from 'node:assert/strict'
import { readPsd, writePsdUint8Array } from 'ag-psd'
import { encodeImage } from '@photoshop-pipeline/image'
import { indexPsd, resolveLayer } from '../dist/index.js'
import { createEmbeddedFixture } from '../../ag-psd/test/fixture.mjs'

const entries = (doc) => Array.from(doc.layers.values())
const first = (doc) => entries(doc)[0]

const pixel = { width: 1, height: 1, data: new Uint8ClampedArray([255, 20, 10, 255]) }
const imageLayer = (name, id, left, top, right, bottom, extra = {}) => ({
  name,
  id,
  left,
  top,
  right,
  bottom,
  imageData: pixel,
  ...extra,
})

test('document index uses panel order, stable IDs and a group boundary including hidden descendants', () => {
  const lower = imageLayer('Lower', 11, 20, 30, 30, 40)
  const upper = imageLayer('Upper', 11, 2, 3, 10, 12, { hidden: true, protected: { position: true } })
  const group = { name: 'Group', id: 9, left: 0, top: 0, right: 0, bottom: 0, children: [lower, upper] }
  const psd = { width: 100, height: 80, children: [imageLayer('Background', 12, 0, 0, 100, 80), group] }
  const index = indexPsd(psd)
  const [folder, top, bottom, background] = entries(index)
  assert.deepEqual(
    entries(index).map((item) => item.name),
    ['Group', 'Upper', 'Lower', 'Background'],
  )
  assert.deepEqual(folder.bounds, { x: 2, y: 3, width: 28, height: 37 })
  assert.equal(top.layer.hidden, true)
  assert.equal(top.locked, true)
  assert.deepEqual(top.ref, { indices: [0, 0] })
  assert.deepEqual(bottom.ref, { indices: [0, 1] })
  assert.deepEqual(background.ref, { indices: [1], id: 12 })
  assert.equal(resolveLayer(index, bottom.ref).layer, lower)
  assert.equal(resolveLayer(index, top.ref).layer, upper)
  assert.throws(() => resolveLayer(index, { indices: [1], id: 100 }))
  assert.throws(() => resolveLayer(index, { indices: [0, 1], id: 11 }))
  assert.throws(() => resolveLayer(index, { indices: [-1] }))
  assert.equal(psd.children[1], group)
  assert.equal(group.children[0], lower)
  assert.equal(group.children[1], upper)
})

test('embedded PSD is indexed as a separate document and PNG/JPEG preserve their source canvas', async () => {
  const innerBytes = writePsdUint8Array({
    width: 5,
    height: 4,
    children: [imageLayer('Inside', 31, 0, 0, 1, 1)],
  })
  const psbBytes = writePsdUint8Array(
    { width: 6, height: 7, children: [imageLayer('PSB Inside', 32, 0, 0, 1, 1)] },
    { psb: true },
  )
  const source = { width: 2, height: 3, data: new Uint8ClampedArray(24) }
  const pngBytes = await encodeImage(source, 'png')
  const jpegBytes = await encodeImage(source, 'jpeg')
  const psd = {
    width: 30,
    height: 20,
    linkedFiles: [
      { id: 'psd', name: 'inside.psd', data: innerBytes },
      { id: 'psb', name: 'inside.psb', data: psbBytes },
      { id: 'png', name: 'a.png', data: pngBytes },
      { id: 'jpeg', name: 'b.jpg', data: jpegBytes },
      { id: 'missing', name: 'outside.psb', linkedFile: { fullPath: 'unreadable.psb' } },
    ],
    children: [
      { name: 'Missing', id: 4, placedLayer: { id: 'missing' } },
      { name: 'PSB', id: 5, placedLayer: { id: 'psb' } },
      { name: 'JPEG', id: 3, placedLayer: { id: 'jpeg' } },
      { name: 'PNG', id: 2, placedLayer: { id: 'png' } },
      { name: 'PSD', id: 1, placedLayer: { id: 'psd' } },
    ],
  }
  const indexed = indexPsd(psd)
  const [nested, png, jpeg, psb, missing] = entries(indexed)
  assert.equal(nested.type, 'smartObject')
  assert.deepEqual([nested.contents.psd.width, nested.contents.psd.height], [5, 4])
  assert.equal(first(nested.contents).name, 'Inside')
  assert.equal(indexed.layers.get(psd.children.at(-1)).contents, nested.contents)
  assert.deepEqual([psb.contents.psd.width, psb.contents.psd.height], [6, 7])
  assert.equal(first(psb.contents).name, 'PSB Inside')
  for (const layer of [png, jpeg]) {
    assert.deepEqual(layer.size, { width: 2, height: 3 })
    assert.equal(layer.contents, undefined)
    assert.ok(layer.image instanceof Uint8Array)
  }
  assert.equal(missing.contents, undefined)
  assert.equal(missing.size, undefined)
  for (const [name, bytes] of [
    ['png', pngBytes],
    ['jpeg', jpegBytes],
  ]) {
    const truncated = {
      width: 10,
      height: 10,
      linkedFiles: [{ id: name, name, data: bytes.subarray(0, bytes.length - 2) }],
      children: [{ name: 'Truncated', placedLayer: { id: name } }],
    }
    assert.equal(first(indexPsd(truncated)).size, undefined)
  }
})

test('invalid embedded content does not become an accessible smart object document', () => {
  const invalid = new Uint8Array(26)
  invalid.set([56, 66, 80, 83, 0, 1])
  const psd = {
    width: 8,
    height: 8,
    linkedFiles: [{ id: 'bad', name: 'bad.psd', data: invalid }],
    children: [{ name: 'Bad', placedLayer: { id: 'bad' } }],
  }
  assert.equal(first(indexPsd(psd)).contents, undefined)
})

function withEmbedded(data, count = 1) {
  return {
    width: 4,
    height: 4,
    children: Array.from({ length: count }, (_, i) => ({ name: 'SO' + i, placedLayer: { id: 'file' } })),
    linkedFiles: [{ id: 'file', name: 'nested', data }],
  }
}

test('invalid document sizes cannot poison an outer document or advertise an oversized canvas', () => {
  assert.throws(() => indexPsd({ width: 1, height: 1, layers: [] }), /ag-psd Psd/)
  for (const width of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => indexPsd({ width, height: 1 }), RangeError)
  for (const side of [0, 30_000]) {
    const bytes = writePsdUint8Array({ width: 1, height: 1, children: [{ name: 'Art', imageData: pixel }] })
    const view = new DataView(bytes.buffer, bytes.byteOffset)
    view.setUint32(14, side)
    view.setUint32(18, side)
    const outer = indexPsd(withEmbedded(bytes))
    assert.equal(first(outer).type, 'smartObject')
    assert.equal(first(outer).contents, undefined)
  }
})

test('ambiguous embedded IDs cannot silently select a different file', () => {
  const psd = withEmbedded(writePsdUint8Array({ width: 1, height: 1 }))
  psd.linkedFiles.push({ id: 'file', data: writePsdUint8Array({ width: 2, height: 2 }) })
  assert.equal(first(indexPsd(psd)).contents, undefined)
})

test('a shared document is indexed once but each instance counts towards the expansion limit', () => {
  const bytes = writePsdUint8Array({
    width: 1,
    height: 1,
    children: Array.from({ length: 100 }, (_, i) => ({ name: 'Layer' + i, imageData: pixel })),
  })
  const layers = entries(indexPsd(withEmbedded(bytes, 1001)))
  assert.equal(layers[0].contents.layers.size, 100)
  assert.equal(layers[999].contents, layers[0].contents)
  assert.equal(layers[1000].contents, undefined)
})

test('nested PSDs stop after eight entries without losing the outer smart objects', () => {
  let { bytes } = createEmbeddedFixture()
  const wrapper = readPsd(bytes, { useRawData: true, skipCompositeImageData: true })
  for (let i = 0; i < 8; i++) {
    wrapper.linkedFiles[0].data = bytes
    bytes = writePsdUint8Array(wrapper)
  }
  let doc = indexPsd(withEmbedded(bytes))
  for (let depth = 0; depth < 8; depth++) doc = first(doc).contents
  assert.equal(first(doc).type, 'smartObject')
  assert.equal(first(doc).contents, undefined)
})

test('a JPEG frame header without a scan and a PNG without payload are unavailable', async () => {
  const jpeg = Uint8Array.of(255, 216, 255, 192, 0, 7, 8, 0, 1, 0, 1, 255, 217)
  const png = await encodeImage(pixel, 'png')
  const empty = new Uint8Array(57)
  empty.set(png.subarray(0, 33))
  empty.set([73, 68, 65, 84], 37)
  empty.set(png.subarray(-12), 45)
  for (const data of [jpeg, empty]) {
    assert.equal(first(indexPsd(withEmbedded(data))).size, undefined)
  }
})

test('a PSD read with raw layer data retains its original layer identities in the index', () => {
  const bytes = writePsdUint8Array({ width: 4, height: 4, children: [imageLayer('A', 79, 1, 1, 2, 2)] })
  const parsed = readPsd(bytes, { useRawData: true, skipThumbnail: true, skipCompositeImageData: true })
  const indexed = indexPsd(parsed)
  assert.equal(first(indexed).id, '79')
  assert.equal(indexed.layers.get(parsed.children[0]).layer, parsed.children[0])
})

test('only structurally empty layers are marked empty and partial locks count', () => {
  const document = indexPsd({
    width: 4,
    height: 4,
    children: [
      { name: 'Unknown' },
      { name: 'Adjustment', adjustment: { type: 'invert' }, protected: { composite: true } },
      { name: 'Shape', vectorFill: {}, protected: { transparency: true } },
      { name: 'Title', text: { text: 'a' }, protected: { all: true } },
      { name: 'Empty group', children: [] },
      { name: 'Empty image', left: 0, top: 0, right: 0, bottom: 0 },
      imageLayer('Paint', 1, 0, 0, 1, 1, { transparencyProtected: true }),
    ],
  })
  assert.deepEqual(
    entries(document).map((l) => l.type),
    ['image', 'image', 'group', 'text', 'shape', 'unknown', 'unknown'],
  )
  assert.deepEqual(
    entries(document).map((l) => l.locked),
    [true, false, false, true, true, true, false],
  )
  assert.deepEqual(
    entries(document).map((l) => l.empty),
    [undefined, true, true, undefined, undefined, undefined, undefined],
  )
})
