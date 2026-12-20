// Narrow review regressions for the #6 text receipt validator. These use the
// same controlled-engine style as text-contract.test.mjs: reports are explicit
// contract values produced in-process, not real font evidence.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPipeline } from '@photoshop-pipeline/runtime'
import { parsePipeline } from '@photoshop-pipeline/core'
import { psdRenderer } from '../dist/index.js'
import { textDocument, directYaml, groupYaml } from './text-fixture.mjs'

const picture = (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(200) })
const codes = (result) => result.diagnostics.map((d) => d.code)
const blocked = (text) => Object.assign(new Error('blocked'), { code: 'TEXT_BLOCKED', ...(text === undefined ? {} : { text }) })

/** Run one public-pipeline case with a controlled engine response. */
const run = async (respond, yaml = directYaml) => {
  const psd = textDocument()
  const renderer = psdRenderer(psd, { render: (_input, options) => respond(options) })
  return createPipeline(parsePipeline(yaml)).run(psd, { renderer })
}

test('a confirmed font error in a redraw keeps its locatable diagnostic alongside unverified evidence', async () => {
  for (const [id, extra] of [
    ['unknown', { fonts: [{ state: 'substituted', requested: 'Face-B', actual: 'Face-C' }, { state: 'unknown' }] }],
    ['incomplete', { complete: false, fonts: [{ state: 'missing', requested: 'Face-B' }] }],
  ]) {
    const result = await run((options) => {
      throw blocked([{ key: options.text.candidates[0].key, state: 'redrawn', complete: true, ...extra }])
    }, groupYaml)
    const expected = id === 'unknown' ? 'TEXT_FONT_SUBSTITUTED' : 'TEXT_FONT_MISSING'
    assert.equal(result.status, 'failed', id)
    assert.deepEqual(codes(result), [expected, 'TEXT_FONT_UNVERIFIED'], id)
    assert.deepEqual(result.diagnostics.map((d) => d.text.layer), [
      { indices: [1, 3], id: 11 }, { indices: [1, 3], id: 11 },
    ], id)
    assert.equal(result.diagnostics[0].text.requested, 'Face-B', id)
    if (id === 'unknown') assert.equal(result.diagnostics[0].text.actual, 'Face-C')
    assert.deepEqual(result.artifacts, [], id)
  }
})

test('missing text field means no receipt, but an explicit non-array text field is invalid', async () => {
  const missing = await run((options) => picture(options.text.window.width, options.text.window.height))
  assert.equal(missing.status, 'unsupported')
  assert.deepEqual(codes(missing), ['TEXT_EVIDENCE_UNAVAILABLE'])
  assert.equal(missing.diagnostics[0].text, undefined)
  assert.deepEqual(missing.artifacts, [])

  for (const [id, text] of [['object', { state: 'cached' }], ['string', 'cached'], ['null', null]]) {
    const result = await run((options) => ({
      ...picture(options.text.window.width, options.text.window.height), text,
    }))
    assert.equal(result.status, 'failed', id)
    assert.deepEqual(codes(result), ['TEXT_EVIDENCE_INVALID'], id)
    assert.equal(result.diagnostics[0].text, undefined, id)
    assert.deepEqual(result.artifacts, [], id)
  }

  const empty = await run(() => { throw blocked([]) })
  assert.equal(empty.status, 'failed')
  assert.deepEqual(codes(empty), ['TEXT_EVIDENCE_INVALID'])
  assert.deepEqual(empty.artifacts, [])
})

test('TEXT_BLOCKED contradicts an all-exact redraw and must be an invalid report', async () => {
  const variants = [
    ['exact only', [{ state: 'redrawn', complete: true, fonts: [
      { state: 'exact', requested: 'Face-A', actual: 'Face-A' },
    ] }]],
    ['exact plus a skipped key', [
      { state: 'redrawn', complete: true, fonts: [{ state: 'exact', requested: 'Face-A', actual: 'Face-A' }] },
      { state: 'skipped' },
    ]],
    ['exact plus a cached key', [
      { state: 'redrawn', complete: true, fonts: [{ state: 'exact', requested: 'Face-A', actual: 'Face-A' }] },
      { state: 'cached' },
    ]],
  ]
  for (const [id, entries] of variants) {
    const result = await run((options) => {
      const keys = options.text.candidates.map((c) => c.key)
      throw blocked(entries.map((entry, i) => ({ key: keys[i], ...entry })))
    }, groupYaml)
    assert.equal(result.status, 'failed', id)
    assert.deepEqual(codes(result), ['TEXT_EVIDENCE_INVALID'], id)
    assert.equal(result.diagnostics[0].text, undefined, id)
    assert.deepEqual(result.artifacts, [], id)
  }
})

test('TEXT_BLOCKED accepts one exact key and one confirmed missing key', async () => {
  const result = await run((options) => {
    const [a, b] = options.text.candidates
    throw blocked([
      { key: a.key, state: 'redrawn', complete: true,
        fonts: [{ state: 'exact', requested: 'Face-A', actual: 'Face-A' }] },
      { key: b.key, state: 'redrawn', complete: true,
        fonts: [{ state: 'missing', requested: 'Face-B' }] },
    ])
  }, groupYaml)
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['TEXT_FONT_MISSING'])
  assert.deepEqual(result.diagnostics[0].text.layer, { indices: [1, 0, 0], id: 17 })
  assert.equal(result.diagnostics[0].text.requested, 'Face-B')
  assert.deepEqual(result.artifacts, [])
})

// --- Group B review #7 regressions below -----------------------------------

/** Run one public-pipeline case with colour enabled and a controlled engine. */
const runColor = async (respond, yaml = directYaml, color = { mode: 'strict' }) => {
  const psd = textDocument()
  psd.imageResources = { iccProfile: Uint8Array.of(1, 2, 3) }
  const renderer = psdRenderer(psd, { render: (_input, options) => respond(options) })
  return createPipeline(parsePipeline(yaml)).run(psd, { renderer, color })
}

test('blocking errors exclude state:unknown, reason:scope in blocked and success reports', async () => {
  const scope = (options) => options.text.candidates.map(({ key }) => ({ key, state: 'unknown', reason: 'scope' }))
  // A bare scope-only TEXT_BLOCKED is not an invalid report: participation
  // itself is unknown, so it carries the same unsupported / unavailable
  // conclusions as a success report with those entries.
  const blockedScope = await run((options) => { throw blocked(scope(options)) }, groupYaml)
  assert.equal(blockedScope.status, 'unsupported')
  assert.deepEqual(codes(blockedScope), ['TEXT_EVIDENCE_UNAVAILABLE', 'TEXT_EVIDENCE_UNAVAILABLE'])
  assert.deepEqual(blockedScope.artifacts, [])

  // A scope item next to a real blocking item must not itself be reported as
  // a blocking error; it stays an unsupported / evidence-unavailable item.
  const mixed = await run((options) => {
    const [a, b] = options.text.candidates
    throw blocked([
      { key: a.key, state: 'redrawn', complete: true,
        fonts: [{ state: 'missing', requested: 'Face-B' }] },
      { key: b.key, state: 'unknown', reason: 'scope' },
    ])
  }, groupYaml)
  assert.equal(mixed.status, 'failed')
  assert.deepEqual(codes(mixed), ['TEXT_FONT_MISSING', 'TEXT_EVIDENCE_UNAVAILABLE'])

  // A success report that is only scope-unknown stays unsupported, with no
  // colour conversion failure invented from the legal report.
  const success = await runColor((options) => ({
    ...picture(options.text.window.width, options.text.window.height),
    colorEvidence: { state: 'converted', output: 'srgb' },
    text: scope(options),
  }), directYaml)
  assert.equal(success.status, 'unsupported')
  assert.deepEqual(codes(success), ['TEXT_EVIDENCE_UNAVAILABLE'])
  assert.deepEqual(success.colors, [], 'no colour record')
  assert.deepEqual(success.artifacts, [])

  // The empty branch must really go through EMPTY_RENDER with a scope report,
  // not deliver another non-transparent raster as the previous loop did.
  let calls = 0
  const empty = await runColor((options) => {
    calls++
    const error = new Error('empty render')
    error.code = 'EMPTY_RENDER'
    error.text = scope(options)
    throw error
  }, directYaml)
  assert.equal(calls, 1, 'one engine call for the empty render')
  assert.equal(empty.status, 'unsupported', JSON.stringify(empty.diagnostics))
  assert.deepEqual(codes(empty), ['TEXT_EVIDENCE_UNAVAILABLE'])
  assert.deepEqual(empty.colors, [], 'empty report leaves no colour record')
  assert.deepEqual(empty.artifacts, [], 'no products')
})

test('a locatable legal candidate carries the same TEXT_BLOCKED and success report', async () => {
  const redrawn = (options) => options.text.candidates.map(({ key }) => ({
    key, state: 'redrawn', complete: true, fonts: [{ state: 'unknown', requested: 'Face-Z' }],
  }))
  const blockedResult = await run((options) => { throw blocked(redrawn(options)) }, groupYaml)
  assert.equal(blockedResult.status, 'unsupported')
  assert.deepEqual(codes(blockedResult), ['TEXT_FONT_UNVERIFIED', 'TEXT_FONT_UNVERIFIED'])
  assert.equal(blockedResult.diagnostics[0].text.requested, 'Face-Z', 'requested kept on unverified')
  const success = await run((options) => ({
    ...picture(options.text.window.width, options.text.window.height), text: redrawn(options),
  }), groupYaml)
  assert.equal(success.status, 'unsupported')
  assert.deepEqual(codes(success), ['TEXT_FONT_UNVERIFIED', 'TEXT_FONT_UNVERIFIED'])
  assert.equal(success.diagnostics[0].text.requested, 'Face-Z', 'requested kept on unverified')
})

test('unknown fonts keep requested per font, dedupe by key and survive multiple instances', async () => {
  const fonts = [
    { state: 'unknown', requested: 'Face-X' },
    { state: 'unknown', requested: 'Face-X' },
    { state: 'unknown', requested: 'Face-Y' },
    { state: 'exact', requested: 'Face-A', actual: 'Face-A' },
  ]
  const result = await run((options) => {
    throw blocked(options.text.candidates.map(({ key }) => ({ key, state: 'redrawn', complete: true, fonts })))
  }, groupYaml)
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(codes(result), [
    'TEXT_FONT_UNVERIFIED', 'TEXT_FONT_UNVERIFIED',
    'TEXT_FONT_UNVERIFIED', 'TEXT_FONT_UNVERIFIED',
  ], 'one unverified per distinct unknown font key, per candidate')
  assert.deepEqual(result.diagnostics.map((d) => d.text.layer.indices),
    [[1, 3], [1, 3], [1, 0, 0], [1, 0, 0]],
    'shared source objects keep separate instance diagnostics')
  assert.deepEqual(result.diagnostics.map((d) => d.text.requested),
    ['Face-X', 'Face-Y', 'Face-X', 'Face-Y'],
    'same-key duplicates dropped, distinct faces and instances preserved')
})

test('an ICC joint failure keeps the requested-font diagnostics and one colour failure', async () => {
  const HOST_PATH = 'C:\\Users\\private\\Documents\\client.psd'
  const result = await runColor((options) => {
    const error = new Error(`ICC transform failed for ${HOST_PATH}`)
    error.code = 'COLOR_CONVERSION_FAILED'
    error.engineCode = 'ICC_X'
    error.text = options.text.candidates.map(({ key }) => ({
      key, state: 'redrawn', complete: true,
      fonts: [{ state: 'unknown', requested: 'Face-Q' }],
    }))
    throw error
  })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['TEXT_FONT_UNVERIFIED', 'COLOR_CONVERSION_FAILED'])
  assert.equal(result.diagnostics[0].text.requested, 'Face-Q')
  assert.equal(result.colors[0].decision, 'blocked')
  assert.equal(result.colors[0].evidence.engineCode, 'ICC_X')
  assert.deepEqual(result.artifacts, [])
  const leak = JSON.stringify({ diagnostics: result.diagnostics, colors: result.colors })
  assert.ok(!leak.includes('client.psd'), 'no host path')
})

// --- Group B second-round review -------------------------------------------

/** A raw JS report entry whose `key` getter changes between reads. */
const withDynamicKey = (options, entry, read) => {
  const counts = { reads: 0 }
  return {
    counts,
    entry: {
      get key() { counts.reads++; return read(counts.reads, options.text.candidates[0].key) },
      ...entry,
    },
  }
}

/** Colour off, one text candidate, legal non-transparent RGBA and one report. */
const dynamicKeyCase = async (read) => {
  let calls = 0
  let state
  const result = await run((options) => {
    calls++
    const entry = withDynamicKey(options, {
      state: 'redrawn', complete: true,
      fonts: [{ state: 'missing', requested: 'Face-B' }],
    }, read)
    state = entry.counts
    return {
      ...picture(options.text.window.width, options.text.window.height),
      text: [entry.entry],
    }
  }, directYaml)
  return { result, calls, state }
}

test('a getter read once to a legal key still blocks on the confirmed missing font', async () => {
  // The original hostile receipt: first two reads are the real candidate key,
  // the third crosses out of range. parseEvidence used to read the same key
  // repeatedly and let the late value make !hasLocation drop the conclusion
  // silently. One fixed legal read must keep the real blocking conclusion.
  const { result, calls, state } = await dynamicKeyCase((reads, key) => reads >= 3 ? 'other-request' : key)
  assert.equal(state.reads, 1, 'the request key is read once and fixed')
  assert.equal(calls, 1, 'one engine call')
  assert.equal(result.status, 'failed', JSON.stringify(result.diagnostics))
  assert.deepEqual(codes(result), ['TEXT_FONT_MISSING'])
  assert.equal(result.diagnostics[0].text.requested, 'Face-B')
  assert.deepEqual(result.diagnostics[0].text.layer, { indices: [1, 3], id: 11 })
  assert.deepEqual(result.artifacts, [], 'all products cleared')
})

test('a getter whose first read is out of range is an invalid report', async () => {
  const { result, calls, state } = await dynamicKeyCase(() => 'other-request')
  assert.equal(state.reads, 1, 'one read of the illegal key')
  assert.equal(calls, 1, 'one engine call')
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['TEXT_EVIDENCE_INVALID'])
  assert.equal(result.diagnostics[0].text, undefined)
  assert.deepEqual(result.artifacts, [], 'all products cleared')
})

test('a throwing key getter is an invalid report, not an escaping exception', async () => {
  const { result, state } = await dynamicKeyCase(() => { throw new Error('hostile key') })
  assert.equal(state.reads, 1, 'one read, the exception is contained')
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['TEXT_EVIDENCE_INVALID'])
  assert.deepEqual(result.artifacts, [])
})

test('a stable dynamic key getter still reports the real missing font', async () => {
  // A plain getter returning the fixed legal key keeps the `missing` verdict.
  const { result, state } = await dynamicKeyCase((_reads, key) => key)
  assert.equal(state.reads, 1, 'one read of the key')
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['TEXT_FONT_MISSING'])
  assert.equal(result.diagnostics[0].text.requested, 'Face-B')
  assert.deepEqual(result.diagnostics[0].text.layer, { indices: [1, 3], id: 11 })
  assert.deepEqual(result.artifacts, [])
})

// --- Group B third-round review: the whole receipt is fixed at the boundary --

/** Count every read of the raw report fields, including nested font fields. */
const dynamicReport = (options, { complete, fonts, text: outer } = {}) => {
  const reads = { text: 0, key: 0, state: 0, complete: 0, fonts: 0, fontState: 0, requested: 0, actual: 0 }
  const entry = {
    get key() { reads.key++; return options.text.candidates[0].key },
    get state() { reads.state++; return 'redrawn' },
    get complete() { reads.complete++; return complete === undefined ? true : complete(reads.complete) },
    get fonts() { reads.fonts++; return fonts === undefined ? [font()] : fonts(reads.fonts, font) },
  }
  const font = () => ({
    get state() { reads.fontState++; return 'exact' },
    get requested() { reads.requested++; return 'Face-A' },
    get actual() { reads.actual++; return 'Face-A' },
  })
  const raster = {
    ...picture(options.text.window.width, options.text.window.height),
    get text() { reads.text++; return outer === undefined ? [entry] : outer(reads.text, entry) },
  }
  return { raster, reads }
}

const dynamicCase = async (settings, { color = false, state = 'success' } = {}) => {
  let calls = 0
  let reads
  let result
  const psd = textDocument()
  if (color) psd.imageResources = { iccProfile: Uint8Array.of(1, 2, 3) }
  const renderer = psdRenderer(psd, {
    render: (_input, options) => {
      calls++
      const dynamic = dynamicReport(options, settings)
      reads = dynamic.reads
      // The adapter receives the object WITH its accessors still live. Nothing
      // here reads `text` or spreads the raster before that boundary.
      assert.equal(reads.text, 0, 'outer text not read before the adapter receives it')
      if (state === 'blocked') {
        const error = new Error('blocked')
        error.code = 'TEXT_BLOCKED'
        // Move only the descriptor, preserving the getter itself.
        Object.defineProperty(error, 'text', Object.getOwnPropertyDescriptor(dynamic.raster, 'text'))
        throw error
      }
      // Define the fixed colour field without spreading (which would evaluate
      // the getter), then hand the accessor-bearing raster straight back.
      Object.defineProperty(dynamic.raster, 'colorEvidence', {
        value: { state: 'converted', output: 'srgb' }, enumerable: true,
      })
      return dynamic.raster
    },
  })
  result = await createPipeline(parsePipeline(directYaml)).run(psd, {
    renderer, ...(color ? { color: { mode: 'strict' } } : {}),
  })
  assert.equal(reads.text, 1, state + ' outer text read exactly once by the adapter')
  return { result, calls, reads }
}

test('a dynamic complete getter read once cannot flip an incomplete redraw into success', async () => {
  // First read false, second true. Any second pass over the raw receipt would
  // see complete: true and wrongly admit the all-exact redraw.
  const settings = { complete: (n) => n === 1 ? false : true }
  for (const [id, options] of [
    ['colour-off', {}],
    ['colour-on', { color: true }],
  ]) {
    const { result, calls, reads } = await dynamicCase(settings, options)
    assert.equal(result.status, 'unsupported', id + ' ' + JSON.stringify(result.diagnostics))
    assert.deepEqual(codes(result), ['TEXT_FONT_UNVERIFIED'], id)
    assert.equal(reads.complete, 1, id + ' complete read once')
    assert.equal(reads.text, 1, id + ' outer text read once')
    assert.equal(reads.fonts, 1, id + ' fonts read once')
    assert.equal(reads.fontState, 1, id + ' font fields read once')
    assert.equal(calls, 1, id + ' one engine call')
    assert.deepEqual(result.artifacts, [], id + ' all products cleared')
  }
})

test('an all-exact redraw with a stable complete getter succeeds after one boundary read', async () => {
  for (const [id, options] of [
    ['colour-off', {}],
    ['colour-on', { color: true }],
  ]) {
    const { result, calls, reads } = await dynamicCase({}, options)
    assert.equal(result.status, 'succeeded', id + ' ' + JSON.stringify(result.diagnostics))
    assert.deepEqual(codes(result), [], id)
    assert.equal(reads.complete, 1, id + ' complete read once')
    assert.equal(reads.text, 1, id + ' outer text read once')
    assert.equal(reads.fonts, 1, id + ' fonts read once')
    assert.equal(reads.requested, 1, id + ' requested read once')
    assert.equal(reads.actual, 1, id + ' actual read once')
    assert.equal(calls, 1, id + ' one engine call')
    assert.deepEqual(result.artifacts.map((a) => a.name), ['title.png'], id)
    if (options.color) assert.deepEqual(result.colors.map((c) => c.decision), ['srgb'])
  }
})

test('dynamic fonts and throwing report accessors are invalid reports, not escapes', async () => {
  const cases = [
    // One boundary read fixes `[font()]`, so a later empty array can never
    // change the verdict: this exact redraw is legitimately accepted.
    ['late-empty-fonts', { fonts: (n, font) => n === 1 ? [font()] : [] }, [], 'succeeded', ['title.png']],
    ['throwing-complete', { complete: () => { throw new Error('hostile complete') } }, ['TEXT_EVIDENCE_INVALID'], 'failed', []],
    ['throwing-fonts', { fonts: () => { throw new Error('hostile fonts') } }, ['TEXT_EVIDENCE_INVALID'], 'failed', []],
    // A dynamic outer `text` field that changes on a second read is fixed by
    // the boundary normalization: the first read's legal report is admitted.
    ['late-outer-text', { text: (n, entry) => n === 1 ? [entry] : 'other' }, [], 'succeeded', ['title.png']],
  ]
  for (const [id, settings, expected, status, names] of cases) {
    for (const [label, options] of [['colour-off', {}], ['colour-on', { color: true }]]) {
      const { result, reads } = await dynamicCase(settings, options)
      assert.equal(result.status, status, id + ' ' + label + ' ' + JSON.stringify(result.diagnostics))
      assert.deepEqual(codes(result), expected, id + ' ' + label)
      assert.equal(reads.text, 1, id + ' ' + label + ' outer text read once')
      assert.deepEqual(result.artifacts.map((a) => a.name), names, id + ' ' + label)
    }
  }
})

test('blocked and joint failure paths also read the raw report only once', async () => {
  // TEXT_BLOCKED carrying a dynamic complete getter: one boundary read fixes
  // complete:false, so the unverified conclusion keeps its unsupported status.
  const blockedCase = await dynamicCase({ complete: (n) => n === 1 ? false : true }, { state: 'blocked' })
  assert.equal(blockedCase.result.status, 'unsupported', JSON.stringify(blockedCase.result.diagnostics))
  assert.deepEqual(codes(blockedCase.result), ['TEXT_FONT_UNVERIFIED'])
  assert.equal(blockedCase.reads.text, 1, 'blocked outer text read once')
  assert.equal(blockedCase.reads.complete, 1, 'blocked complete read once')
  assert.deepEqual(blockedCase.result.artifacts, [])

  // A thrown conversion failure carrying the same dynamic report: the joint
  // colour+text verdict uses the same one fixed read, not a second clone.
  let calls = 0
  const psd = textDocument()
  psd.imageResources = { iccProfile: Uint8Array.of(1, 2, 3) }
  let reads
  const renderer = psdRenderer(psd, {
    render: (_input, options) => {
      calls++
      const dynamic = dynamicReport(options, { complete: (n) => n === 1 ? false : true })
      reads = dynamic.reads
      const error = new Error('ICC transform failed')
      error.code = 'COLOR_CONVERSION_FAILED'
      error.engineCode = 'ICC_X'
      assert.equal(reads.text, 0, 'joint failure outer text not read before the adapter')
      // Preserve the accessor instead of evaluating dynamic.raster.text here.
      Object.defineProperty(error, 'text', Object.getOwnPropertyDescriptor(dynamic.raster, 'text'))
      throw error
    },
  })
  const joint = await createPipeline(parsePipeline(directYaml)).run(psd, {
    renderer, color: { mode: 'strict' },
  })
  assert.equal(calls, 1, 'one engine call for the joint failure')
  assert.equal(reads.text, 1, 'joint failure outer text read once')
  assert.equal(reads.complete, 1, 'joint failure complete read once')
  assert.equal(joint.status, 'failed', JSON.stringify(joint.diagnostics))
  assert.deepEqual(codes(joint), ['TEXT_FONT_UNVERIFIED', 'COLOR_CONVERSION_FAILED'])
  assert.equal(joint.colors[0].decision, 'blocked')
  assert.equal(joint.colors[0].evidence.engineCode, 'ICC_X')
  assert.deepEqual(joint.artifacts, [])
})

// --- Group B fourth-round review -------------------------------------------

/** A colour+text conversion failure carrying one explicit raw `text` field. */
const conversionFailure = async (text, yaml = directYaml) => {
  const psd = textDocument()
  psd.imageResources = { iccProfile: Uint8Array.of(1, 2, 3) }
  let calls = 0
  const renderer = psdRenderer(psd, {
    render: (_input, options) => {
      calls++
      const error = new Error('ICC transform failed')
      error.code = 'COLOR_CONVERSION_FAILED'
      error.engineCode = 'ICC_X'
      if (text !== undefined) error.text = typeof text === 'function' ? text(options) : text
      throw error
    },
  })
  const result = await createPipeline(parsePipeline(yaml)).run(psd, {
    renderer, color: { mode: 'strict' },
  })
  return { result, calls }
}

test('an explicitly invalid text report on a conversion failure keeps the text diagnostic and one colour failure', async () => {
  const psdKey = (options) => options.text.candidates[0].key
  for (const [id, text] of [
    ['null', null],
    ['object', { state: 'cached' }],
    ['out-of-range', (options) => [{ key: 'other-request', state: 'cached' }]],
    ['duplicate', (options) => [
      { key: psdKey(options), state: 'cached' }, { key: psdKey(options), state: 'cached' },
    ]],
    ['illegal-state', (options) => [{ key: psdKey(options), state: 'bad' }]],
  ]) {
    const { result, calls } = await conversionFailure(text)
    assert.equal(result.status, 'failed', id + ' ' + JSON.stringify(result.diagnostics))
    assert.deepEqual(codes(result), ['TEXT_EVIDENCE_INVALID', 'COLOR_CONVERSION_FAILED'], id)
    assert.equal(result.diagnostics[0].text, undefined, id)
    assert.equal(calls, 1, id + ' one engine call')
    assert.equal(result.colors.length, 1, id + ' exactly one colour record')
    assert.equal(result.colors[0].decision, 'blocked', id)
    assert.equal(result.colors[0].evidence.engineCode, 'ICC_X', id)
    assert.deepEqual(result.artifacts, [], id + ' all products cleared')
  }
})

test('a genuinely missing text report on a conversion failure invents no text diagnostic', async () => {
  const { result, calls } = await conversionFailure(undefined)
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), ['COLOR_CONVERSION_FAILED'])
  assert.equal(result.diagnostics.filter((d) => d.code.startsWith('TEXT_')).length, 0)
  assert.equal(calls, 1)
  assert.equal(result.colors[0].decision, 'blocked')
  assert.deepEqual(result.artifacts, [])
})

test('a prototype text getter on the outer raster is read once and fixed', async () => {
  // EngineRaster subclass / prototype getter: the outer carrier's `text` is
  // not an own descriptor, so a descriptor-only read would treat it as absent.
  for (const [id, color] of [['colour-off', undefined], ['colour-on', { mode: 'strict' }]]) {
    let reads = 0
    let before = -1
    let seenColor = 'unset'
    const psd = textDocument()
    psd.imageResources = { iccProfile: Uint8Array.of(1, 2, 3) }
    const renderer = psdRenderer(psd, {
      render: (_input, options) => {
        seenColor = options.color
        class EngineRaster {
          get text() {
            reads++
            return options.text.candidates.map(({ key }) => ({ key, state: 'cached' }))
          }
        }
        const view = new EngineRaster()
        Object.assign(view, picture(options.text.window.width, options.text.window.height))
        view.colorEvidence = { state: 'converted', output: 'srgb' }
        before = reads
        return view
      },
    })
    // The colour-off branch must genuinely omit the color option; a default
    // runColor policy would otherwise turn both branches into colour-on.
    const outcome = await createPipeline(parsePipeline(directYaml)).run(psd, {
      renderer, ...(color === undefined ? {} : { color }),
    })
    // With colour off the adapter still validates the text report.
    assert.equal(before, 0, id + ' not read before the adapter receives the raster')
    assert.equal(reads, 1, id + ' prototype getter read once')
    if (color === undefined) {
      assert.equal(seenColor, undefined, id + ' engine received no color request')
      assert.equal(outcome.colors, undefined, id + ' no colour records')
    } else {
      assert.deepEqual(seenColor, { target: 'srgb' }, id + ' engine received the target srgb request')
      assert.deepEqual(outcome.colors.map((c) => c.decision), ['srgb'], id + ' one srgb record')
    }
    assert.equal(outcome.status, 'succeeded', id + ' ' + JSON.stringify(outcome.diagnostics))
    assert.deepEqual(codes(outcome), [], id)
    assert.deepEqual(outcome.artifacts.map((a) => a.name), ['title.png'], id)
  }
})

test('a prototype text getter on a structured Error subclass survives the joint failure', async () => {
  let reads = 0
  const { result } = await (async () => {
    const psd = textDocument()
    psd.imageResources = { iccProfile: Uint8Array.of(1, 2, 3) }
    const renderer = psdRenderer(psd, {
      render: (_input, options) => {
        class EngineError extends Error {
          get text() {
            reads++
            return options.text.candidates.map(({ key }) => ({ key, state: 'cached' }))
          }
        }
        const error = new EngineError('ICC transform failed')
        error.code = 'COLOR_CONVERSION_FAILED'
        error.engineCode = 'ICC_X'
        throw error
      },
    })
    return { result: await createPipeline(parsePipeline(directYaml)).run(psd, {
      renderer, color: { mode: 'strict' },
    }) }
  })()
  assert.equal(reads, 1, 'structured Error prototype getter read once')
  assert.equal(result.status, 'failed', JSON.stringify(result.diagnostics))
  assert.deepEqual(codes(result), ['COLOR_CONVERSION_FAILED'])
  assert.equal(result.colors[0].decision, 'blocked')
  assert.deepEqual(result.artifacts, [])
})

test('a throwing prototype text getter is an invalid report, not an escaping exception', async () => {
  const result = await run((options) => {
    class EngineRaster {
      get text() { throw new Error('hostile outer text') }
    }
    const view = new EngineRaster()
    Object.assign(view, picture(options.text.window.width, options.text.window.height))
    return view
  })
  assert.equal(result.status, 'failed', JSON.stringify(result.diagnostics))
  assert.deepEqual(codes(result), ['TEXT_EVIDENCE_INVALID'])
  assert.deepEqual(result.artifacts, [])
})

test('the accessor-preserving harness really distinguishes one read from two', async () => {
  // Positive: a stable accessor-bearing report is admitted with exactly one
  // outer read. Negative: an accessor whose first read is malformed is invalid.
  const positive = await dynamicCase({})
  assert.equal(positive.result.status, 'succeeded')
  assert.deepEqual(codes(positive.result), [])
  assert.equal(positive.reads.text, 1)
  assert.deepEqual(positive.result.artifacts.map((a) => a.name), ['title.png'])

  const negative = await dynamicCase({ text: () => null })
  assert.equal(negative.result.status, 'failed')
  assert.deepEqual(codes(negative.result), ['TEXT_EVIDENCE_INVALID'])
  assert.equal(negative.reads.text, 1, 'the malformed first read is the only read')
  assert.deepEqual(negative.result.artifacts, [])
})

test('all-cached and all-exact illegal TEXT_BLOCKED negative controls stay rejected', async () => {
  for (const [id, entry] of [
    ['cached', { state: 'cached' }],
    ['exact', { state: 'redrawn', complete: true, fonts: [
      { state: 'exact', requested: 'Face-A', actual: 'Face-A' },
    ] }],
  ]) {
    const result = await run((options) => {
      throw blocked(options.text.candidates.map(({ key }) => ({ key, ...entry })))
    }, groupYaml)
    assert.equal(result.status, 'failed', id)
    assert.deepEqual(codes(result), ['TEXT_EVIDENCE_INVALID'], id)
    assert.deepEqual(result.artifacts, [], id)
  }
})
