import test from 'node:test'
import assert from 'node:assert/strict'
import { readPsd } from 'ag-psd'
import { parsePipeline, planPipeline } from '@photoshop-pipeline/core'
import { createPipeline } from '@photoshop-pipeline/runtime'
import { psdRenderer } from '../dist/index.js'
import { createFixture } from './fixture.mjs'

const raw = { useRawData: true, skipCompositeImageData: true, skipThumbnail: true }
const picture = (width, height, color = [42, 77, 131, 255]) => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(color, i)
  return { width, height, data }
}
const target = (psd, yaml, index = 0) => {
  const plan = planPipeline(parsePipeline(yaml), psd, { colorSource: true })
  assert.deepEqual(plan.diagnostics.filter((d) => d.severity === 'error'), [])
  return plan.targets[index]
}
const converted = { state: 'converted', output: 'srgb' }
const unknown = { state: 'unknown', reason: 'missing-evidence' }

test('color request reaches the engine and the receipt survives a direct return', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const request = target(psd, 'id: x\noutputs: [{id: a, name: Green, file: a.png}]')
  request.color = { target: 'srgb' }
  let seen
  const renderer = psdRenderer(psd, {
    render: (layer, options) => {
      seen = options
      return { ...picture(2, 3), colorEvidence: converted }
    },
  })
  const result = await renderer.render(request)
  assert.deepEqual(seen.color, { target: 'srgb' })
  assert.equal(seen.crop, 'bounds')
  assert.equal(seen.format, 'raw')
  assert.deepEqual(result.colorEvidence, converted)
  assert.deepEqual([...result.data.slice(0, 4)], [42, 77, 131, 255])
})

test('cropped and padded engine views keep the same receipt', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const request = target(psd, 'id: x\noutputs: [{id: a, name: Green, with: {x: 7, y: 1, width: 4, height: 5}, file: a.png}]')
  request.color = { target: 'srgb' }
  const renderer = psdRenderer(psd, {
    render: () => ({ ...picture(2, 3), colorEvidence: converted, text: [{ key: 'k', state: 'cached' }] }),
  })
  const result = await renderer.render(request)
  assert.deepEqual(result.colorEvidence, converted)
  assert.deepEqual(result.text, [{ key: 'k', state: 'cached' }])
  assert.deepEqual([...result.data.slice(0, 4)], [0, 0, 0, 0])
  assert.deepEqual([...result.data.slice((1 * 4 + 1) * 4, (1 * 4 + 2) * 4)], [42, 77, 131, 255])
})

test('asynchronous engine receipt is copied before the next call reuses the workspace', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const request = target(psd, 'id: x\noutputs: [{id: a, name: Green, file: a.png}]')
  request.color = { target: 'srgb' }
  const shared = picture(2, 3)
  let calls = 0
  const renderer = psdRenderer(psd, {
    async render() {
      calls++
      if (calls === 1) return { ...shared, colorEvidence: converted }
      shared.data.fill(9)
      return { ...shared, colorEvidence: unknown }
    },
  })
  const first = await renderer.render(request)
  const second = await renderer.render(request)
  assert.deepEqual(first.colorEvidence, converted)
  assert.equal(first.data[0], 42, 'A pixels are independent of the later WASM workspace write')
  assert.equal(second.data[0], 9)
  assert.deepEqual(second.colorEvidence, unknown)
})

test('empty render and no-evidence paths do not invent a colour receipt', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const request = target(psd, 'id: x\noutputs: [{id: a, name: Green, file: a.png}]')
  request.color = { target: 'srgb' }
  const empty = new Error('EMPTY_RENDER')
  empty.code = 'EMPTY_RENDER'
  const renderer = psdRenderer(psd, { render: () => { throw empty } })
  const result = await renderer.render(request)
  assert.equal(result.colorEvidence, undefined)
  assert.ok(result.data.every((byte) => byte === 0))
})

test('structured colour failure carries its failed receipt without pixels', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const request = target(psd, 'id: x\noutputs: [{id: a, name: Green, file: a.png}]')
  request.color = { target: 'srgb' }
  const failure = new Error('bad icc')
  failure.code = 'COLOR_CONVERSION_FAILED'
  failure.colorEvidence = { state: 'failed', reason: 'bad icc', engineCode: 'ICC_X' }
  const renderer = psdRenderer(psd, { render: () => { throw failure } })
  await assert.rejects(renderer.render(request), (error) => {
    assert.equal(error.code, 'COLOR_CONVERSION_FAILED')
    assert.deepEqual(error.colorEvidence, failure.colorEvidence)
    return true
  })
})

test('document version change preserves the structured code', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const request = target(psd, 'id: x\noutputs: [{id: a, name: Green, file: a.png}]')
  const renderer = psdRenderer(psd, { render: () => picture(2, 3) })
  psd.children[0].name = 'Changed'
  assert.throws(() => renderer.render(request), (error) => {
    assert.equal(error.code, 'DOCUMENT_CHANGED')
    return true
  })
})

test('EMPTY_RENDER with a legal skipped text report cannot hide an ICC byte change', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  psd.imageResources = { iccProfile: Uint8Array.of(0, 0, 2, 12, 65, 67, 83, 80) }
  // The engine edits the bound ICC bytes and throws EMPTY_RENDER with a complete,
  // legal text report; core watchDocument does not hash ICC resources.
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      psd.imageResources.iccProfile = Uint8Array.of(99, 98, 97)
      throw Object.assign(new Error('empty'), {
        code: 'EMPTY_RENDER',
        text: (options.text?.candidates ?? []).map(({ key }) => ({ key, state: 'skipped' })),
      })
    },
  })
  const result = await createPipeline('id: x\noutputs: [{id: a, name: Green, onEmpty: export, file: a.png}]').run(psd, {
    renderer, color: { mode: 'report' },
  })
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.diagnostics.map((d) => d.code), ['DOCUMENT_CHANGED'])
  assert.deepEqual(result.artifacts, [], 'no transparent artifact from a changed binding')
  assert.deepEqual(result.colors, [])
})

test('full pipeline with the adapter publishes sRGB only for a confirmed target', async () => {
  const psd = readPsd(createFixture().bytes, raw)
  const engine = {
    render(layer, options) {
      const size = layer.right - layer.left
      const height = layer.bottom - layer.top
      return { ...picture(size, height), colorEvidence: options.color ? converted : undefined }
    },
  }
  const result = await createPipeline('id: x\noutputs: [{id: a, name: Green, file: a.png}]').run(psd, {
    renderer: psdRenderer(psd, engine), color: { mode: 'strict' },
  })
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(result.colors, [{ targetIndex: 0, evidence: converted, decision: 'srgb' }])
})
