import test from 'node:test'
import assert from 'node:assert/strict'
import { createPipeline, createRenderer, RenderDiagnosticError } from '../dist/index.js'
import { decodeImage } from '@photoshop-pipeline/image'
import { doc, frame, transparent, policy, evidence, codes } from './color-evidence-fixture.mjs'
import { parsePng, colourTypes } from '../../image/test/color-samples.mjs'

const COLORS = ['sRGB', 'iCCP', 'gAMA', 'cHRM', 'cICP', 'mDCV', 'cLLI']
const colorsOf = (bytes) => colourTypes(bytes).filter((t) => COLORS.includes(t))

const YAML = 'id: c\noutputs: [{id: a, name: A, file: a.png}]'
const TWO = `id: c
outputs:
  - {id: a, name: A, file: a.png}
  - {id: b, name: B, file: b.png}
`
const sourceDoc = (hint) => doc({
  imageResources: hint === 'icc' ? { iccProfile: Uint8Array.of(1, 2, 3) } : {},
})

const renderer = (value, calls = []) => createRenderer({
  render: (request) => {
    calls.push(request)
    return { ...frame(request.area.width, request.area.height), ...(value === undefined ? {} : { colorEvidence: value }) }
  },
})
/** A raster with an explicitly null receipt, distinct from an omitted one. */
const nullReceipt = () => createRenderer({ render: (request) => ({
  ...frame(request.area.width, request.area.height), colorEvidence: null,
}) })

const run = (options, source = {}, yaml = YAML) =>
  createPipeline(yaml).run(sourceDoc(source), options)

test('no color policy keeps the old request, result shape and PNG bytes', async () => {
  const calls = []
  const result = await run({ renderer: renderer(undefined, calls) }, {}, YAML)
  assert.equal(result.status, 'succeeded')
  assert.equal(result.artifacts.length, 1)
  assert.equal('color' in calls[0], false)
  assert.equal('colors' in result, false)
  assert.equal('colorEvidence' in result.targets[0], false)
  assert.deepEqual(parsePng(result.artifacts[0].data).map((c) => c.type), ['IHDR', 'IDAT', 'IEND'])
  assert.equal('targetIndex' in result.artifacts[0], false)
})

test('validate and preflight rejection never request pixels or colour records', async () => {
  let renders = 0
  const renderer = createRenderer({ render: () => { renders++; return frame() } })
  const validation = await createPipeline(YAML).validate(sourceDoc(), { color: policy('strict') })
  assert.equal(validation.status, 'succeeded')
  assert.equal(validation.colors, undefined)
  const rejected = await createPipeline('id: c\noutputs: [{id: a, name: Missing, file: a.png}]').run(sourceDoc(), {
    renderer, color: policy('strict'),
  })
  assert.equal(rejected.status, 'rejected')
  assert.equal(renders, 0)
  assert.deepEqual(rejected.colors, [])
  assert.equal(rejected.artifacts.length, 0)
})

test('invalid color policy is rejected before any render', async () => {
  let renders = 0
  const renderer = createRenderer({ render: () => { renders++; return frame() } })
  const result = await run({ renderer, color: { mode: 'other' } })
  assert.equal(result.status, 'rejected')
  assert.equal(renders, 0)
  assert.deepEqual(codes(result), [['INVALID_COLOR_POLICY', 'error']])
  assert.deepEqual(result.colors, [])
})

test('enabled policy sends only the target srgb request and records one decision', async () => {
  for (const mode of ['strict', 'report']) {
    const calls = []
    const result = await run({ renderer: renderer(evidence.unknown, calls), color: policy(mode) }, 'icc')
    assert.deepEqual(calls[0].color, { target: 'srgb' })
    assert.equal(calls.length, 1)
    assert.equal(result.colors.length, 1)
    assert.equal(result.colors[0].targetIndex, 0)
    assert.equal(result.colors[0].evidence.state, 'unknown')
    assert.equal(result.colors[0].decision, mode === 'strict' ? 'blocked' : 'unmarked')
    assert.equal(result.status, mode === 'strict' ? 'rejected' : 'succeeded')
    assert.equal(result.artifacts.length, mode === 'strict' ? 0 : 1)
    const code = mode === 'strict' ? ['COLOR_UNCONFIRMED', 'error'] : ['COLOR_UNCONFIRMED', 'warning']
    assert.deepEqual(codes(result), [code])
    const diagnostic = result.diagnostics[0]
    assert.equal(diagnostic.outputId, 'a')
    assert.equal(diagnostic.path, 'targets[0]')
  }
})

test('converted and already-srgb deliver an sRGB declaration, untagged follows the switch', async () => {
  for (const [value, expected] of [
    [evidence.converted, ['srgb', 'srgb']],
    [evidence.already, ['srgb', 'srgb']],
    [evidence.untagged, ['blocked', 'assumed-srgb']],
  ]) {
    const strict = await run({ renderer: renderer(value), color: policy('strict') }, 'absent')
    assert.equal(strict.colors[0].decision, expected[0], JSON.stringify(value))
    if (expected[0] !== 'blocked') {
      assert.equal(strict.status, 'succeeded')
      const list = parsePng(strict.artifacts[0].data)
      assert.deepEqual(colorsOf(strict.artifacts[0].data), ['sRGB'])
      assert.deepEqual([...list.find((c) => c.type === 'sRGB').data], [0])
    }
    if (value === evidence.untagged) {
      const assumed = await run({ renderer: renderer(value), color: policy('strict', 'assume-srgb') }, 'absent')
      assert.equal(assumed.colors[0].decision, 'assumed-srgb')
      assert.equal(assumed.status, 'succeeded')
      assert.deepEqual(colorsOf(assumed.artifacts[0].data), ['sRGB'])
      assert.deepEqual(codes(assumed), [['COLOR_ASSUMED_SRGB', 'info']])
    }
  }
})

test('report unmarked publishes no declaration, resolution cross-check keeps pHYs', async () => {
  const result = await createPipeline(`id: c
outputs: [{id: a, name: A, preservePngResolution: true, file: a.png}]
`).run(doc({ imageResources: { resolutionInfo: { horizontalResolution: 72, verticalResolution: 144 } } }), {
    renderer: renderer(evidence.unknown), color: policy('report'),
  })
  assert.equal(result.colors[0].decision, 'unmarked')
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(colorsOf(result.artifacts[0].data), [])
  const list = parsePng(result.artifacts[0].data)
  assert.ok(list.some((c) => c.type === 'pHYs'))
  assert.deepEqual([...(await decodeImage(result.artifacts[0].data)).data], [...frame(2, 1).data])
})

test('empty-frame strategies keep colour records and never pretend conversion', async () => {
  for (const [onEmpty, decision, status] of [
    ['skip', 'skipped', 'succeeded'],
    ['error', 'blocked', 'rejected'],
    ['export', 'srgb', 'succeeded'],
  ]) {
    const yaml = `id: c\noutputs: [{id: a, name: A, onEmpty: ${onEmpty}, file: a.png}]`
    const calls = []
    const custom = createRenderer({ render: (request) => {
      calls.push(request)
      return { ...transparent(request.area.width, request.area.height), colorEvidence: evidence.converted }
    } })
    const result = await createPipeline(yaml).run(sourceDoc('icc'), { renderer: custom, color: policy('strict') })
    assert.equal(result.status, status, onEmpty)
    assert.equal(result.colors[0].decision, decision, onEmpty)
    assert.equal(result.artifacts.length, onEmpty === 'export' ? 1 : 0, onEmpty)
    assert.ok(codes(result).some(([code]) => code === 'EMPTY_LAYER') === (onEmpty !== 'export'))
    if (onEmpty === 'export') assert.deepEqual(colorsOf(result.artifacts[0].data), ['sRGB'])
  }
})

test('explicit null receipt is failed-invalid evidence, not missing evidence', async () => {
  for (const mode of ['strict', 'report']) {
    const result = await run({ renderer: nullReceipt(), color: policy(mode) }, 'icc')
    assert.equal(result.status, 'failed', JSON.stringify(result.diagnostics))
    assert.deepEqual(result.artifacts, [])
    assert.deepEqual(codes(result), [['COLOR_INVALID_EVIDENCE', 'error']])
    assert.deepEqual(result.colors, [{
      targetIndex: 0, evidence: { state: 'unknown', reason: 'COLOR_INVALID_EVIDENCE' }, decision: 'blocked',
    }])
  }
})

test('strict empty skip continues to a second valid target; empty error emits EMPTY_LAYER', async () => {
  const yaml = `id: c
outputs:
  - {id: a, name: A, onEmpty: skip, file: a.png}
  - {id: b, name: B, file: b.png}
`
  // A fully transparent first target with either no receipt or an untagged one:
  // strict admission must not mask onEmpty. The second target has valid evidence.
  for (const [label, first] of [
    ['missing', {}],
    ['untagged', { colorEvidence: evidence.untagged }],
  ]) {
    const calls = []
    const custom = createRenderer({ render: (request) => {
      calls.push(request)
      const isFirst = calls.length === 1
      return {
        ...(isFirst ? transparent(request.area.width, request.area.height) : frame(request.area.width, request.area.height)),
        ...(isFirst ? first : { colorEvidence: evidence.converted }),
      }
    } })
    const skipped = await createPipeline(yaml).run(
      sourceDoc(label === 'untagged' ? 'absent' : 'icc'),
      { renderer: custom, color: policy('strict') },
    )
    assert.equal(skipped.status, 'succeeded', label + ' ' + JSON.stringify(skipped.diagnostics))
    assert.equal(calls.length, 2, 'the second target is still rendered')
    assert.deepEqual(codes(skipped), [['EMPTY_LAYER', 'warning']])
    assert.deepEqual(skipped.colors.map(({ decision }) => decision), ['skipped', 'srgb'])
    assert.deepEqual(skipped.colors[0].evidence,
      label === 'missing' ? { state: 'unknown', reason: 'missing-evidence' } : evidence.untagged)
    assert.deepEqual(skipped.artifacts.map(({ name }) => name), ['b.png'])
    assert.deepEqual(colorsOf(skipped.artifacts[0].data), ['sRGB'])
  }

  const errorYaml = `id: c\noutputs: [{id: a, name: A, onEmpty: error, file: a.png}]`
  const failed = await createPipeline(errorYaml).run(sourceDoc('icc'), {
    renderer: createRenderer({ render: (request) => transparent(request.area.width, request.area.height) }),
    color: policy('strict'),
  })
  assert.equal(failed.status, 'rejected', JSON.stringify(failed.diagnostics))
  assert.deepEqual(codes(failed), [['EMPTY_LAYER', 'error']])
  assert.deepEqual(failed.colors, [{
    targetIndex: 0, evidence: { state: 'unknown', reason: 'missing-evidence' }, decision: 'blocked',
  }])
  assert.deepEqual(failed.artifacts, [])
})

test('empty export still enters strict admission', async () => {
  const yaml = `id: c\noutputs: [{id: a, name: A, onEmpty: export, file: a.png}]`
  const custom = createRenderer({ render: (request) => ({
    ...transparent(request.area.width, request.area.height), colorEvidence: evidence.unknown,
  }) })
  const result = await createPipeline(yaml).run(sourceDoc('icc'), { renderer: custom, color: policy('strict') })
  assert.equal(result.status, 'rejected')
  assert.deepEqual(codes(result), [['COLOR_UNCONFIRMED', 'error']])
  assert.ok(codes(result).every(([code]) => code !== 'EMPTY_LAYER'))
  assert.equal(result.colors[0].decision, 'blocked')
  assert.deepEqual(result.artifacts, [])
})

test('hard colour failures outrank onEmpty', async () => {
  const yaml = `id: c\noutputs: [{id: a, name: A, onEmpty: skip, file: a.png}]`
  const custom = createRenderer({ render: (request) => ({
    ...transparent(request.area.width, request.area.height), colorEvidence: evidence.failed,
  }) })
  const result = await createPipeline(yaml).run(sourceDoc('icc'), { renderer: custom, color: policy('strict') })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), [['COLOR_CONVERSION_FAILED', 'error']])
  assert.equal(result.colors[0].decision, 'blocked')
  assert.equal(result.colors[0].evidence.engineCode, 'ICC_X')
})

test('multi-spec, edit and split inherit one decision and one render', async () => {
  const yaml = `id: c
outputs:
  - id: a
    name: A
    edit: [{ rotate: 90 }]
    variants:
      - file: "a/{part}.png"
        edit: [{ split: { rows: 2 } }]
      - file: a.jpg
      - file: a.webp
  - {id: b, name: B, file: b.png}
`
  const calls = []
  const result = await createPipeline(yaml).run(sourceDoc('icc'), {
    renderer: renderer(evidence.converted, calls), color: policy('strict'),
  })
  assert.equal(result.status, 'succeeded')
  assert.equal(calls.length, 2)
  assert.equal(result.artifacts.length, 5)
  assert.equal(result.colors.length, 2)
  assert.deepEqual(result.colors.map((c) => c.decision), ['srgb', 'srgb'])
  for (const artifact of result.artifacts.filter((a) => a.mediaType === 'image/png'))
    assert.deepEqual(colorsOf(artifact.data), ['sRGB'], artifact.name)
  for (const artifact of result.artifacts) assert.equal(artifact.targetIndex, artifact.name.startsWith('a') ? 0 : 1)
})

test('source invalid or contradiction blocks before render with the right diagnostics', async () => {
  let renders = 0
  const counting = createRenderer({ render: () => { renders++; return frame() } })
  const invalid = await createPipeline(YAML).run(doc({ imageResources: { iccProfile: new Uint8Array(0) } }), {
    renderer: counting, color: policy('strict'),
  })
  assert.equal(invalid.status, 'failed')
  assert.equal(renders, 0)
  assert.deepEqual(codes(invalid), [['COLOR_INVALID_PROFILE', 'error']])
  assert.deepEqual(invalid.colors, [{ targetIndex: 0, evidence: { state: 'failed', reason: 'COLOR_INVALID_PROFILE' }, decision: 'blocked' }])
  const contradiction = await run({ renderer: renderer(evidence.untagged), color: policy('strict') }, 'icc')
  assert.equal(contradiction.status, 'failed')
  assert.deepEqual(codes(contradiction), [['COLOR_INVALID_EVIDENCE', 'error']])
  assert.equal(contradiction.artifacts.length, 0)
})

test('second-target colour failure keeps only prior and failed records, clears products', async () => {
  const calls = []
  const failing = createRenderer({ render: (request) => {
    calls.push(request)
    if (calls.length === 2) {
      const error = new Error('engine profile bad')
      error.code = 'COLOR_CONVERSION_FAILED'
      throw error
    }
    return { ...frame(request.area.width, request.area.height), colorEvidence: evidence.converted }
  } })
  const result = await createPipeline(`id: c
outputs:
  - {id: a, name: A, file: a.png}
  - {id: b, name: B, file: b.png}
  - {id: c, name: A, file: c.png}
`).run(sourceDoc('icc'), { renderer: failing, color: policy('strict') })
  assert.equal(result.status, 'failed')
  assert.equal(result.artifacts.length, 0)
  assert.equal(calls.length, 2)
  assert.deepEqual(codes(result), [['COLOR_CONVERSION_FAILED', 'error']])
  assert.equal(result.colors.length, 2)
  assert.deepEqual(result.colors[0].decision, 'srgb')
  assert.equal(result.colors[1].decision, 'blocked')
  assert.equal(result.colors[1].evidence.state, 'failed')
  assert.equal(result.diagnostics[0].outputId, 'b')
})

test('returned failed receipt and thrown engine failure keep the engine code, drop local paths', async () => {
  const HOST_PATH = 'C:\\Users\\private\\Documents\\client.psd'
  const reason = `ICC transform failed for ${HOST_PATH}`
  /** A structured engine error: generic code, valid engine code, raw local path. */
  const thrown = (engineCode, receipt) => {
    const error = new Error(reason)
    error.code = 'COLOR_CONVERSION_FAILED'
    error.engineCode = engineCode
    if (receipt) error.colorEvidence = receipt
    return error
  }
  // A normal return carrying a failed receipt, and three shapes of a thrown
  // structured failure. Each keeps ICC_X, never the local PSD path or raw reason.
  for (const [value, code, thrownReceipt, message] of [
    [{ state: 'failed', reason: 'bad icc', engineCode: 'ICC_X' }, undefined, false, 'bad icc'],
    [undefined, 'ICC_X', false, 'ICC_X'],
    [{ state: 'failed', reason: reason }, 'ICC_X', true, 'ICC_X'],
  ]) {
    const calls = []
    const failing = createRenderer({ render: (request) => {
      calls.push(request)
      if (calls.length === 2) {
        if (code) throw thrown(code, thrownReceipt ? value : undefined)
        return { ...frame(request.area.width, request.area.height), colorEvidence: value }
      }
      return { ...frame(request.area.width, request.area.height), colorEvidence: evidence.converted }
    } })
    const result = await createPipeline(TWO).run(sourceDoc('icc'), { renderer: failing, color: policy('strict') })
    assert.equal(result.status, 'failed', JSON.stringify(result.diagnostics))
    assert.deepEqual(result.artifacts, [])
    assert.equal(calls.length, 2)
    assert.deepEqual(codes(result), [['COLOR_CONVERSION_FAILED', 'error']])
    const diagnostic = result.diagnostics[0]
    assert.equal(diagnostic.outputId, 'b')
    assert.equal(diagnostic.path, 'targets[1]')
    assert.equal(diagnostic.message, message, 'short sanitized reason, never the raw message')
    assert.equal(result.colors[1].decision, 'blocked')
    assert.equal(result.colors[1].evidence.state, 'failed')
    assert.equal(result.colors[1].evidence.engineCode, 'ICC_X')
    assert.equal(result.colors[1].evidence.reason, diagnostic.message, 'record and diagnostic share one safe reason')
    const leak = JSON.stringify({ diagnostics: result.diagnostics, colors: result.colors })
    assert.ok(!leak.includes(HOST_PATH.replaceAll('\\', '\\\\')) && !leak.includes('client.psd'),
      'no host path in receipts or diagnostics')
    assert.ok(!leak.includes(reason), 'no raw engine reason')
    assert.ok(!leak.includes('"engineCode":"COLOR_CONVERSION_FAILED"'), 'no generic code as engine code')
  }
})

test('async policy snapshot and malformed attached receipt stay safe', async () => {
  const HOST_PATH = 'C:\\Users\\private\\Documents\\client.psd'
  // The caller mutates its policy object while an async renderer is pending;
  // the recorded decisions still follow the policy as seen at run entry.
  const color = { mode: 'strict' }
  const calls = []
  const pending = createRenderer({ render: async (request) => {
    calls.push(request)
    const pixels = frame(request.area.width, request.area.height)
    const value = calls.length === 1 ? evidence.converted : evidence.unknown
    await Promise.resolve()
    return { ...pixels, colorEvidence: value }
  } })
  const snapshot = createPipeline(TWO).run(sourceDoc('icc'), { renderer: pending, color })
  color.mode = 'report'
  const result = await snapshot
  assert.equal(result.status, 'rejected', JSON.stringify(result.diagnostics))
  assert.deepEqual(codes(result), [['COLOR_UNCONFIRMED', 'error']])
  assert.deepEqual(result.colors.map(({ decision }) => decision), ['srgb', 'blocked'])
  assert.deepEqual(result.artifacts, [])
  assert.deepEqual(calls[0].color, { target: 'srgb' })

  // A structured failure whose attached receipt is malformed / path-bearing:
  // no raw path or reason enters the record or diagnostic, engine code survives.
  const malformed = new Error(`ICC transform failed for ${HOST_PATH}`)
  malformed.code = 'COLOR_CONVERSION_FAILED'
  malformed.engineCode = 'ICC_X'
  malformed.colorEvidence = { state: 'failed', reason: `bad icc at ${HOST_PATH}`, engineCode: 12 }
  let failingCalls = 0
  const failing = createRenderer({ render: (request) => {
    if (++failingCalls === 1) return { ...frame(request.area.width, request.area.height), colorEvidence: evidence.converted }
    throw malformed
  } })
  const failed = await createPipeline(TWO).run(sourceDoc('icc'), { renderer: failing, color: policy('strict') })
  assert.equal(failed.status, 'failed', JSON.stringify(failed.diagnostics))
  assert.deepEqual(failed.artifacts, [])
  assert.deepEqual(codes(failed), [['COLOR_CONVERSION_FAILED', 'error']])
  assert.equal(failed.colors[1].decision, 'blocked')
  assert.equal(failed.colors[1].evidence.engineCode, 'ICC_X')
  assert.equal(failed.colors[1].evidence.reason, 'ICC_X')
  assert.equal(failed.diagnostics[0].message, 'ICC_X')
  const leak = JSON.stringify({ diagnostics: failed.diagnostics, colors: failed.colors })
  assert.ok(!leak.includes('client.psd') && !leak.includes('bad icc at'), 'no path or raw reason')
})

test('reused policy object mutated across await cannot turn strict into report', async () => {
  // Public API reproduction: a pending async renderer lets the caller flip the
  // same policy object to report. The run must stay strict and not deliver an
  // unmarked PNG with no colour evidence.
  const color = { mode: 'strict' }
  const pending = createRenderer({ render: async (request) => {
    await Promise.resolve()
    return frame(request.area.width, request.area.height)
  } })
  const run = createPipeline(YAML).run(sourceDoc('icc'), { renderer: pending, color })
  color.mode = 'report'
  color.untagged = 'assume-srgb'
  const result = await run
  assert.equal(result.status, 'rejected', JSON.stringify(result.diagnostics))
  assert.deepEqual(result.artifacts, [])
  assert.deepEqual(codes(result), [['COLOR_UNCONFIRMED', 'error']])
  assert.deepEqual(result.colors, [{
    targetIndex: 0, evidence: { state: 'unknown', reason: 'missing-evidence' }, decision: 'blocked',
  }])
})

test('RenderDiagnosticError with a malformed explicit colour field reports COLOR_INVALID_EVIDENCE', async () => {
  const HOST_PATH = 'C:\\Users\\private\\Documents\\client.psd'
  const textDiagnostic = {
    severity: 'error', code: 'TEXT_FONT_MISSING', message: 'font unavailable',
    text: { layer: { indices: [0, 0] }, inside: [], requested: 'JointB' },
  }
  // Only a genuinely malformed explicit colour field is invalid; a valid
  // receipt with real text errors keeps its own text verdict.
  for (const [attached, malformed] of [
    [null, true],
    [{ state: 'other' }, true],
    [{ state: 'converted', output: 'srgb' }, false],
    [{ state: 'failed', reason: `bad icc at ${HOST_PATH}`, engineCode: 12 }, true],
    [{ state: 'unknown', reason: 'x' }, false],
  ]) {
    const wrapped = new RenderDiagnosticError('failed', [{ ...textDiagnostic }])
    wrapped.colorEvidence = attached
    let calls = 0
    const failing = createRenderer({ render: (request) => {
      if (++calls === 1) return { ...frame(request.area.width, request.area.height), colorEvidence: evidence.converted }
      throw wrapped
    } })
    const result = await createPipeline(TWO).run(sourceDoc('icc'), { renderer: failing, color: policy('strict') })
    assert.equal(result.status, 'failed', JSON.stringify([attached, result.diagnostics]))
    assert.deepEqual(result.artifacts, [])
    assert.deepEqual(codes(result), malformed
      ? [['TEXT_FONT_MISSING', 'error'], ['COLOR_INVALID_EVIDENCE', 'error']]
      : [['TEXT_FONT_MISSING', 'error']])
    const text = result.diagnostics[0]
    assert.equal(text.outputId, 'b')
    assert.deepEqual(text.text?.layer, { indices: [0, 0] }, 'text locations untouched')
    if (malformed) {
      const invalid = result.diagnostics[1]
      assert.equal(invalid.outputId, 'b')
      assert.equal(invalid.path, 'targets[1]')
      assert.equal(invalid.message, 'COLOR_INVALID_EVIDENCE')
      assert.deepEqual(result.colors[1], {
        targetIndex: 1, evidence: { state: 'failed', reason: 'COLOR_INVALID_EVIDENCE' }, decision: 'blocked',
      })
    } else {
      assert.equal(result.colors.length, 1, 'a valid receipt does not add a colour record')
    }
    const leak = JSON.stringify({ diagnostics: result.diagnostics, colors: result.colors })
    assert.ok(!leak.includes('client.psd') && !leak.includes('bad icc at'), 'no path or raw reason')
  }
})

test('trusted engine message is the reason even when an engine code is available', async () => {
  const HOST_PATH = 'C:\\Users\\private\\Documents\\client.psd'
  for (const [message, expected] of [
    ['ICC matrix singular', 'ICC matrix singular'],
    [`ICC transform failed for ${HOST_PATH}`, 'ICC_X'],
  ]) {
    const error = new Error(message)
    error.code = 'COLOR_CONVERSION_FAILED'
    error.engineCode = 'ICC_X'
    const failing = createRenderer({ render: () => { throw error } })
    const result = await createPipeline(YAML).run(sourceDoc('icc'), { renderer: failing, color: policy('strict') })
    assert.equal(result.status, 'failed', JSON.stringify(result.diagnostics))
    assert.deepEqual(result.artifacts, [])
    assert.deepEqual(codes(result), [['COLOR_CONVERSION_FAILED', 'error']])
    // RFC l.98: the sanitized message is the reason; the code stays in engineCode.
    assert.equal(result.diagnostics[0].message, expected)
    assert.deepEqual(result.colors, [{
      targetIndex: 0, evidence: { state: 'failed', reason: expected, engineCode: 'ICC_X' }, decision: 'blocked',
    }])
    const leak = JSON.stringify({ diagnostics: result.diagnostics, colors: result.colors })
    assert.ok(!leak.includes('client.psd') && !leak.includes(HOST_PATH.replaceAll('\\', '\\\\')), 'no host path')
  }
})

test('structured conversion exception keeps a safe short message, drops path-bearing ones', async () => {
  const HOST_PATH = 'C:\\Users\\private\\Documents\\client.psd'
  for (const [message, expected] of [
    ['ICC matrix singular', 'ICC matrix singular'],
    [`ICC transform failed for ${HOST_PATH}`, 'COLOR_CONVERSION_FAILED'],
  ]) {
    const error = new Error(message)
    error.code = 'COLOR_CONVERSION_FAILED'
    let calls = 0
    const failing = createRenderer({ render: (request) => {
      if (++calls === 1) return { ...frame(request.area.width, request.area.height), colorEvidence: evidence.converted }
      throw error
    } })
    const result = await createPipeline(TWO).run(sourceDoc('icc'), { renderer: failing, color: policy('strict') })
    assert.equal(result.status, 'failed', JSON.stringify(result.diagnostics))
    assert.deepEqual(result.artifacts, [])
    assert.deepEqual(codes(result), [['COLOR_CONVERSION_FAILED', 'error']])
    assert.equal(result.diagnostics[0].message, expected)
    assert.deepEqual(result.colors[1], {
      targetIndex: 1, evidence: { state: 'failed', reason: expected }, decision: 'blocked',
    })
    const leak = JSON.stringify({ diagnostics: result.diagnostics, colors: result.colors })
    assert.ok(!leak.includes('client.psd') && !leak.includes(HOST_PATH.replaceAll('\\', '\\\\')),
      'no host path in receipts or diagnostics')
  }
})

test('doc change and ordinary exception do not add a colour record', async () => {
  for (const [code, status] of [['DOCUMENT_CHANGED', 'failed'], ['OTHER', 'failed']]) {
    let calls = 0
    const failing = createRenderer({ render: (request) => {
      calls++
      if (calls === 2) { const e = new Error('boom'); e.code = code; throw e }
      return { ...frame(request.area.width, request.area.height), colorEvidence: evidence.converted }
    } })
    const result = await createPipeline(TWO).run(sourceDoc('icc'), { renderer: failing, color: policy('strict') })
    assert.equal(result.status, status)
    assert.equal(result.colors.length, 1, code)
    assert.equal(result.artifacts.length, 0)
    assert.deepEqual(codes(result), [[code === 'DOCUMENT_CHANGED' ? 'DOCUMENT_CHANGED' : 'EXPORT_FAILED', 'error']])
  }
})
