import test from 'node:test'
import assert from 'node:assert/strict'
import { readPsd, writePsdUint8Array } from 'ag-psd'
import { parsePipeline, planPipeline } from '@photoshop-pipeline/core'
import { createPipeline } from '@photoshop-pipeline/runtime'
import { decodeImage, encodeImage } from '@photoshop-pipeline/image'
import { psdRenderer } from '../dist/index.js'
import { createFixture, createEmbeddedFixture } from './fixture.mjs'

const raw = { useRawData: true, skipCompositeImageData: true, skipThumbnail: true }
const picture = (width, height, color = [42, 77, 131, 255]) => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(color, i)
  return { width, height, format: 'raw', data }
}
const request = (psd, yaml, index = 0) => {
  const plan = planPipeline(parsePipeline(yaml), psd)
  assert.deepEqual(
    plan.diagnostics.filter((d) => d.severity === 'error'),
    [],
  )
  return plan.targets[index]
}

test('isolated pixels fill the requested document-coordinate frame', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const target = request(
    psd,
    'id: x\noutputs: [{id: a, name: Green, with: {x: 7, y: 1, width: 4, height: 5}, file: a.png}]',
  )
  let observed
  const renderer = psdRenderer(psd, {
    async render(layer, options) {
      observed = { layer, options }
      return picture(2, 3)
    },
  })
  const result = await renderer.render(target)
  assert.equal(observed.layer.name, 'Green')
  assert.equal(observed.options.crop, 'bounds')
  assert.equal(observed.options.format, 'raw')
  assert.equal(result.width, 4)
  assert.equal(result.height, 5)
  assert.deepEqual([...result.data.slice(0, 4)], [0, 0, 0, 0])
  assert.deepEqual([...result.data.slice((1 * 4 + 1) * 4, (1 * 4 + 2) * 4)], [42, 77, 131, 255])
})

test('preparation changes a temporary subtree and preserves source visibility', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const source = psd.children.find((layer) => layer.name === 'Palette')
  const hidden = source.children.find((layer) => layer.name === 'Blue')
  const target = request(
    psd,
    `id: x
outputs:
  - id: a
    name: Palette
    with: {name: Marker}
    prepare: [{hide: {name: Red}}, {show: {name: Blue}}]
    file: a.png`,
  )
  let observed
  const renderer = psdRenderer(psd, {
    async render(layer, options) {
      observed = { layer, options }
      return picture(3, 3)
    },
  })
  await renderer.render(target)
  assert.equal(observed.layer.children.find((layer) => layer.name === 'Blue').hidden, false)
  assert.equal(observed.layer.children.find((layer) => layer.name === 'Red').hidden, true)
  assert.equal(hidden.hidden, true)
  assert.equal(
    psd.children.find((layer) => layer.name === 'Palette'),
    source,
  )
})

test('embedded original canvas renders its own document and duplicate IDs stay scoped', async () => {
  const psd = readPsd(createEmbeddedFixture().bytes, raw)
  const target = request(psd, 'id: x\noutputs: [{id: a, name: Smart, with: smartObjectCanvas, file: a.png}]')
  let actual
  const renderer = psdRenderer(psd, {
    async render(document, options) {
      actual = { document, options }
      return picture(document.width, document.height)
    },
  })
  const pixels = await renderer.render(target)
  assert.equal(actual.document.width, pixels.width)
  assert.equal(actual.options.format, 'raw')
  assert.equal(actual.options.crop, 'bounds')
})

test('renderer failure leaves no artifacts and unavailable actions are explicit', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const renderer = psdRenderer(psd, {
    async render() {
      throw new Error('engine failed')
    },
  })
  const failed = await createPipeline(
    parsePipeline('id: x\noutputs: [{id: a, name: Green, file: a.png}]'),
  ).run(psd, { renderer })
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.artifacts, [])
  const unsupported = await createPipeline(
    parsePipeline(
      'id: x\noutputs: [{id: a, name: Palette, with: document, prepare: [{merge: true}], file: a.png}]',
    ),
  ).run(psd, { renderer })
  assert.equal(unsupported.status, 'unsupported')
  assert.deepEqual(unsupported.artifacts, [])
})

test('out of range renderer output is a failure', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const target = request(psd, 'id: x\noutputs: [{id: a, name: Green, file: a.png}]')
  const renderer = psdRenderer(psd, {
    render() {
      return picture(1, 1)
    },
  })
  await assert.rejects(renderer.render(target), /requested dimensions/)
})

test('embedded raster canvases decode their own original bytes without invoking the host engine', async () => {
  const data = await encodeImage(picture(2, 3, [42, 77, 131, 128]), 'png')
  const psd = {
    width: 30,
    height: 20,
    children: [{ name: 'Smart', placedLayer: { id: 'file' } }],
    linkedFiles: [{ id: 'file', name: 'embedded.png', data }],
  }
  const renderer = psdRenderer(psd, { render: () => assert.fail('Unexpected engine call') })
  const result = await createPipeline(
    'id: x\noutputs: [{id: a, name: Smart, with: smartObjectCanvas, file: a.png}]',
  ).run(psd, { renderer })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  const image = await decodeImage(result.artifacts[0].data)
  assert.deepEqual([image.width, image.height], [2, 3])
  assert.deepEqual([...image.data.slice(0, 4)], [42, 77, 131, 128])
})

test('temporary document includes only admitted embedded files used by the target', async () => {
  const png = await encodeImage(picture(1, 1), 'png')
  const placed = (id) => ({
    name: id,
    placedLayer: { id },
    imageData: picture(1, 1),
    left: 0,
    top: 0,
    right: 1,
    bottom: 1,
  })
  const psd = {
    width: 10,
    height: 10,
    children: [
      placed('unrelated'),
      { name: 'Selected', children: [placed('external'), placed('rejected'), placed('admitted')] },
    ],
    linkedFiles: [
      { id: 'unrelated', name: 'other.png', data: png },
      { id: 'external', name: 'outside.png', linkedFile: { fullPath: 'outside.png' }, data: png },
      { id: 'rejected', name: 'broken.png', data: png.subarray(0, 5) },
      { id: 'admitted', name: 'source.png', data: png },
    ],
  }
  const renderer = psdRenderer(psd, {
    render(layer, { document }) {
      assert.deepEqual(
        document.linkedFiles.map((file) => file.id),
        ['admitted'],
      )
      assert.equal(document.children[0], layer)
      return picture(1, 1)
    },
  })
  await renderer.render(request(psd, 'id: x\noutputs: [{id: a, name: Selected, file: a.png}]'))
  assert.equal(psd.linkedFiles.length, 4)
})

test('hiding the root takes precedence over isolation and only affects this request', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const green = psd.children.find((layer) => layer.name === 'Green')
  const renderer = psdRenderer(psd, {
    render(layer, { document }) {
      assert.equal(document, psd)
      assert.equal(layer, green)
      return picture(2, 3)
    },
  })
  const target = request(psd, 'id: x\noutputs: [{id: a, name: Green, file: a.png}]')
  const hidden = await renderer.render({
    ...target,
    prepare: [{ show: target.layer }, { hide: target.layer }],
  })
  assert.ok(hidden.data.every((byte) => byte === 0))
  assert.deepEqual(await renderer.render(target), picture(2, 3))
  assert.notEqual(green.hidden, true)
})

test('hiding an ancestor group hides the target and the original group stays visible', async () => {
  const psd = readPsd(
    writePsdUint8Array({
      width: 6,
      height: 5,
      children: [
        {
          name: 'Outer',
          children: [
            {
              name: 'Inner',
              children: [
                { name: 'Leaf', left: 1, top: 1, right: 3, bottom: 3, imageData: picture(2, 2) },
              ],
            },
          ],
        },
      ],
    }),
    raw,
  )
  const renderer = psdRenderer(psd, { render: () => picture(2, 2) })
  const yaml = (prepare) =>
    'id: x\noutputs: [{id: a, path: Outer/Inner/Leaf, file: a.png' +
    (prepare ? ', prepare: ' + JSON.stringify(prepare) : '') +
    '}]'
  const hidden = await renderer.render(request(psd, yaml([{ hide: { name: 'Outer' } }])))
  assert.equal(hidden.width, 2)
  assert.ok(hidden.data.every((byte) => byte === 0))
  const shown = await renderer.render(
    request(psd, yaml([{ hide: { name: 'Outer' } }, { show: { name: 'Outer' } }])),
  )
  assert.deepEqual(shown, picture(2, 2))
  assert.notEqual(psd.children[0].hidden, true)
})

test('renderer refuses a document edited after binding', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const renderer = psdRenderer(psd, { render: () => picture(2, 3) })
  psd.children.find((layer) => layer.name === 'Green').left -= 1
  const result = await createPipeline(
    parsePipeline('id: x\noutputs: [{id: a, name: Green, file: a.png}]'),
  ).run(psd, { renderer })
  assert.equal(result.status, 'failed')
  assert.match(result.diagnostics.at(-1).message, /Document changed/)
  assert.deepEqual(result.artifacts, [])
})

test('host engine errors map to empty frames, unsupported or failed results', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const yaml = 'id: x\noutputs: [{id: a, name: Green, with: {x: 7, y: 1, width: 4, height: 5}, file: a.png}]'
  const target = request(psd, yaml)
  const coded = (code, message = code.toLowerCase()) =>
    Object.assign(new Error(message), { code })

  const empty = psdRenderer(psd, {
    render() {
      throw coded('EMPTY_RENDER')
    },
  })
  const blank = await empty.render(target)
  assert.equal(blank.width, 4)
  assert.equal(blank.height, 5)
  assert.ok(blank.data.every((byte) => byte === 0))

  const unsupported = await createPipeline(parsePipeline(yaml)).run(psd, {
    renderer: psdRenderer(psd, {
      render() {
        throw coded('CANVAS_UNAVAILABLE')
      },
    }),
  })
  assert.equal(unsupported.status, 'unsupported')
  assert.match(unsupported.diagnostics.at(-1).message, /CANVAS_UNAVAILABLE/)
  assert.deepEqual(unsupported.artifacts, [])

  const failed = await createPipeline(parsePipeline(yaml)).run(psd, {
    renderer: psdRenderer(psd, {
      async render() {
        throw new Error('engine crashed')
      },
    }),
  })
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.artifacts, [])
})

test('host engine may return pixels synchronously', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const target = request(psd, 'id: x\noutputs: [{id: a, name: Green, file: a.png}]')
  const renderer = psdRenderer(psd, {
    render(layer, options) {
      assert.equal(options.crop, 'bounds')
      assert.equal(options.format, 'raw')
      assert.equal(options.document, psd)
      return picture(layer.right - layer.left, layer.bottom - layer.top)
    },
  })
  const pixels = await renderer.render(target)
  assert.deepEqual([pixels.width, pixels.height], [2, 3])
})
