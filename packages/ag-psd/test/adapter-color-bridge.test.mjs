// Narrow #5/#6 renderWindow bridge regressions. Controlled PsdEngine reports
// are explicit contract values produced in-process, not real ICC or font evidence.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPipeline } from '@photoshop-pipeline/runtime'
import { parsePipeline } from '@photoshop-pipeline/core'
import { psdRenderer } from '../dist/index.js'
import { textDocument, directYaml, groupYaml } from './text-fixture.mjs'

const picture = (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(200) })
const codes = (result) => result.diagnostics.map((d) => d.code)
const single = (options) => {
  const { width, height } = options.text?.window ?? { width: 20, height: 10 }
  return picture(width, height)
}
const error = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra })
const cached = (options) => options.text?.candidates.map(({ key }) => ({ key, state: 'cached' })) ?? []
const run = (respond, { color, yaml = groupYaml } = {}) => {
  const psd = textDocument()
  const renderer = psdRenderer(psd, { render: (_input, options) => respond(options) })
  return createPipeline(parsePipeline(yaml)).run(psd, {
    renderer, ...(color ? { color: { mode: 'strict' } } : {}),
  })
}

test('no color option: an attached colour receipt is ignored completely', async () => {
  const result = await run((options) => ({
    ...single(options),
    colorEvidence: { state: 'failed', reason: 'bad icc' },
    text: cached(options),
  }))
  assert.equal(result.status, 'succeeded')
  assert.equal(result.colors, undefined)
  assert.deepEqual(codes(result), [])
  assert.equal(result.artifacts.length, 1)
})

test('color enabled: a failed receipt without reason reaches runtime validation', async () => {
  const result = await run((options) => ({
    ...single(options),
    colorEvidence: { state: 'failed' },
    text: cached(options),
  }), { color: true })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['COLOR_INVALID_EVIDENCE'])
  assert.equal(result.colors[0].decision, 'blocked')
  assert.deepEqual(result.artifacts, [])
})

test('COLOR_CONVERSION_FAILED with no text field invents no text diagnostic', async () => {
  const result = await run(() => { throw error('COLOR_CONVERSION_FAILED') }, { color: true })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['COLOR_CONVERSION_FAILED'])
  assert.equal(result.diagnostics.filter((d) => d.code.startsWith('TEXT_')).length, 0)
  assert.equal(result.artifacts.length, 0)
})

test('COLOR_CONVERSION_FAILED with an acceptable text report keeps the structured failure', async () => {
  const result = await run((options) => {
    throw error('COLOR_CONVERSION_FAILED', {
      engineCode: 'ICC_X',
      text: cached(options),
    })
  }, { color: true })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['COLOR_CONVERSION_FAILED'])
  assert.equal(result.colors[0].decision, 'blocked')
})

test('COLOR_CONVERSION_FAILED with real text conclusions keeps both diagnostics and structures', async () => {
  const result = await run((options) => {
    throw error('COLOR_CONVERSION_FAILED', {
      engineCode: 'ICC_X',
      message: 'ICC matrix singular',
      colorEvidence: { state: 'failed', reason: 'singular matrix', engineCode: 'ICC_X' },
      text: options.text.candidates.map(({ key }) => ({
        key, state: 'redrawn', complete: true, fonts: [{ state: 'missing', requested: 'Face-B' }],
      })),
    })
  }, { color: true })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['TEXT_FONT_MISSING', 'TEXT_FONT_MISSING', 'COLOR_CONVERSION_FAILED'])
  assert.equal(result.diagnostics.filter((d) => d.code === 'COLOR_CONVERSION_FAILED').length, 1)
  assert.equal(result.colors[0].decision, 'blocked')
  assert.equal(result.colors[0].evidence.engineCode, 'ICC_X')
  assert.equal(result.diagnostics[0].text.layer.id, 11)
  assert.deepEqual(result.artifacts, [])
})

test('returned raster with a successful receipt and real text problems keeps the text verdict', async () => {
  const result = await run((options) => ({
    ...single(options),
    colorEvidence: { state: 'converted', output: 'srgb' },
    text: options.text.candidates.map(({ key }) => ({
      key, state: 'redrawn', complete: true, fonts: [{ state: 'unknown' }],
    })),
  }), { color: true })
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(codes(result), ['TEXT_FONT_UNVERIFIED', 'TEXT_FONT_UNVERIFIED'])
  assert.deepEqual(result.colors, [], 'enabled colour keeps an empty record list')
})

test('returned raster with a null receipt and real text problems goes to runtime purification', async () => {
  const result = await run((options) => ({
    ...single(options),
    colorEvidence: null,
    text: options.text.candidates.map(({ key }) => ({
      key, state: 'redrawn', complete: true, fonts: [{ state: 'unknown' }],
    })),
  }), { color: true })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['TEXT_FONT_UNVERIFIED', 'TEXT_FONT_UNVERIFIED', 'COLOR_INVALID_EVIDENCE'])
  assert.deepEqual(result.artifacts, [])
})

test('bindingCheck rejects an ICC-byte change on EMPTY_RENDER before transparency', async () => {
  const psd = textDocument()
  // watchDocument does not hash ICC bytes; only the colour binding check can
  // see this mutation, so a layer-name change cannot prove the new guard.
  psd.imageResources = { iccProfile: Uint8Array.of(1, 2, 3) }
  const renderer = psdRenderer(psd, {
    render: (_input, _options) => {
      psd.imageResources.iccProfile[0] = 9
      throw error('EMPTY_RENDER')
    },
  })
  const result = await createPipeline(parsePipeline(directYaml)).run(psd, {
    renderer, color: { mode: 'strict' },
  })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['DOCUMENT_CHANGED'])
  assert.deepEqual(result.artifacts, [])
})

test('color-enabled copy rejects a non-RGBA8 raster', async () => {
  const result = await run((options) => ({
    ...single(options),
    data: new Float32Array((options.text?.window.width ?? 20) * (options.text?.window.height ?? 10) * 4),
    colorEvidence: { state: 'converted', output: 'srgb' },
    text: cached(options),
  }), { color: true })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['EXPORT_FAILED'])
  assert.deepEqual(result.artifacts, [])
})

test('empty, text-only and cross-topic contracts stay unchanged', async () => {
  const empty = await run((options) => {
    throw error('EMPTY_RENDER', { text: cached(options) })
  })
  assert.equal(empty.status, 'succeeded')
  assert.deepEqual(codes(empty), ['EMPTY_LAYER'])
  const textOnly = await run((options) => {
    throw error('TEXT_BLOCKED', { text: options.text.candidates.map(({ key }) => ({
      key, state: 'redrawn', complete: true, fonts: [{ state: 'substituted', requested: 'Face-B', actual: 'Face-C' }],
    })) })
  }, { color: true })
  assert.equal(textOnly.status, 'failed')
  assert.deepEqual(codes(textOnly), ['TEXT_FONT_SUBSTITUTED', 'TEXT_FONT_SUBSTITUTED'])
  assert.deepEqual(textOnly.colors, [], 'a purely text-based refusal leaves no colour records')
  // Wrong-topic receipt: colour evidence cannot turn an unrelated text block into a colour failure.
  const crossTopic = await run((options) => ({
    ...single(options),
    colorEvidence: { state: 'converted', output: 'srgb' },
    text: cached(options),
  }))
  assert.equal(crossTopic.status, 'succeeded')
  assert.equal(crossTopic.colors, undefined)
})


test('illegal colour receipts keep the text diagnostic and the COLOR_INVALID_EVIDENCE verdict', async () => {
  const make = (icc) => {
    const psd = textDocument()
    if (icc) psd.imageResources = { iccProfile: Uint8Array.of(1, 2, 3) }
    return psd
  }
  const show = (psd, receipt) => {
    const result = createPipeline(parsePipeline(groupYaml))
    return result.run(psd, {
      renderer: psdRenderer(psd, {
        render: (_input, options) => ({ ...single(options), colorEvidence: receipt }),
      }),
      color: { mode: 'strict' },
    })
  }
  const invalid = [
    ['null', null, false],
    ['wrong-space', { state: 'converted', output: 'p3' }, false],
    ['source-conflict', { state: 'untagged', basis: 'source-bytes' }, true],
  ]
  for (const [id, receipt, icc] of invalid) {
    const result = await show(make(icc), receipt)
    assert.equal(result.status, 'failed', id)
    assert.deepEqual(codes(result), [
      'TEXT_EVIDENCE_UNAVAILABLE', 'COLOR_INVALID_EVIDENCE',
    ], id)
    assert.equal(result.diagnostics.filter((d) => d.code === 'TEXT_EVIDENCE_UNAVAILABLE').length, 1, id)
    assert.equal(result.diagnostics[0].text, undefined, id + ': report missing is one target-level text error')
    assert.equal(result.diagnostics[0].outputId, 'group', id)
    assert.equal(result.diagnostics[1].path, 'targets[0]', id)
    assert.deepEqual(result.colors, [{ targetIndex: 0,
      evidence: { state: 'failed', reason: 'COLOR_INVALID_EVIDENCE' }, decision: 'blocked' }], id)
    assert.deepEqual(result.artifacts, [], id)
  }
})

test('legal failed or unknown receipts and colour-off compatibility stay unchanged', async () => {
  const legal = await run((options) => ({
    ...single(options),
    colorEvidence: { state: 'failed', reason: 'bad icc' },
    text: cached(options),
  }), { color: true })
  assert.equal(legal.status, 'failed')
  assert.deepEqual(codes(legal), ['COLOR_CONVERSION_FAILED'])
  assert.equal(legal.colors[0].evidence.state, 'failed')
  assert.deepEqual(legal.artifacts, [])
  const off = await run((options) => ({
    ...single(options), colorEvidence: null, text: cached(options),
  }))
  assert.equal(off.status, 'succeeded')
  assert.equal(off.colors, undefined)
  assert.equal(off.artifacts.length, 1)
})

test('illegal receipt with a real text report keeps every locatable text conclusion', async () => {
  const result = await run((options) => ({
    ...single(options),
    colorEvidence: null,
    text: options.text.candidates.map(({ key }) => ({
      key, state: 'redrawn', complete: true, fonts: [{ state: 'substituted', requested: 'Face-B', actual: 'Face-C' }],
    })),
  }), { color: true })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), [
    'TEXT_FONT_SUBSTITUTED', 'TEXT_FONT_SUBSTITUTED', 'COLOR_INVALID_EVIDENCE',
  ])
  assert.deepEqual(result.diagnostics.slice(0, 2).map((d) => d.text.layer.indices), [[1, 3], [1, 0, 0]])
  assert.equal(result.colors.length, 1)
  assert.equal(result.colors[0].decision, 'blocked')
  assert.deepEqual(result.artifacts, [])
})
