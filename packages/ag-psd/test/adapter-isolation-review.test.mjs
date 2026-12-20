// Review 1/2/5/6: adapter resource isolation regressions. Controlled in-process
// PsdEngine reports only; no real host, ICC conversion or font environment.
import test from 'node:test'
import assert from 'node:assert/strict'
import { indexPsd, parsePipeline } from '@photoshop-pipeline/core'
import { createPipeline } from '@photoshop-pipeline/runtime'
import { psdRenderer } from '../dist/index.js'
import { budgetPlacementPsd, FILE_ID } from './text-embedded-fixture.mjs'
import { textLayer } from './text-fixture.mjs'

const picture = (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(200) })
const codes = (result) => result.diagnostics.map((d) => d.code)
const frameYaml = 'id: t\noutputs: [{id: mixed, name: Mixed, with: {x: -1, y: 0, width: 12, height: 8}, file: m.png}]'

/** 201 placements of one shared file: 200 admitted, only Instance0 refused.
 * Mixed has effects; the explicit frame reaches outside the canvas. Hiding the
 * 200 admitted instances leaves only the refused one's appearance bitmap. */
function scenario({ hideAdmitted = false, noBounds = false } = {}) {
  const psd = budgetPlacementPsd()
  const group = psd.children[0]
  group.effects = { dropShadow: {} }
  const index = indexPsd(psd)
  const placements = [...index.layers.values()].filter((item) => item.layer.placedLayer)
  const admitted = placements.filter((item) => item.contents)
  const refused = placements.filter((item) => !item.contents)
  assert.equal(placements.length, 201)
  assert.equal(admitted.length, 200)
  assert.deepEqual(refused.map((item) => item.layer.name), ['Instance0'])
  assert.equal(index.files.has(FILE_ID), true, 'the root file table still holds the shared bytes')
  if (hideAdmitted) for (const item of admitted) item.layer.hidden = true
  if (noBounds) {
    for (const layer of [...group.children, group]) {
      delete layer.left
      delete layer.top
      delete layer.right
      delete layer.bottom
    }
  }
  return { psd, admitted, refused }
}

const capture = (psd) => {
  const calls = []
  return {
    calls,
    renderer: psdRenderer(psd, {
      render(input, options) {
        calls.push({ input, options })
        return picture(12, 8)
      },
    }),
  }
}

test('out-of-canvas effects window forwards no rejected inner bytes for a bitmap-only target', async () => {
  const { psd, refused } = scenario({ hideAdmitted: true })
  const { calls, renderer } = capture(psd)
  const result = await createPipeline(parsePipeline(frameYaml)).run(psd, { renderer })
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(codes(result), [])
  assert.deepEqual(result.artifacts.map((a) => a.name), ['m.png'])
  assert.equal(calls.length, 1, 'one render, no probing')
  const { options } = calls[0]
  assert.equal(options.text, undefined, 'no text candidates from a refused placement')
  assert.deepEqual(options.document.linkedFiles, undefined, 'no rejected file bytes reach the engine')
  assert.deepEqual(options.document.children.map((c) => c.name), ['Window'])
  const mixed = options.document.children[0].children[0]
  assert.equal(mixed.name, 'Mixed')
  assert.equal(mixed.children.length, 201)
  assert.equal(mixed.children.filter((c) => !c.hidden).length, 1)
  assert.equal(mixed.children.find((c) => !c.hidden)?.name, refused[0].layer.name)
})

test('cannot isolate refused and admitted instances: TEXT_EVIDENCE_UNAVAILABLE and zero calls', async () => {
  const { psd } = scenario()
  const { calls, renderer } = capture(psd)
  const result = await createPipeline(parsePipeline(frameYaml)).run(psd, { renderer })
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(codes(result), ['TEXT_EVIDENCE_UNAVAILABLE'])
  assert.equal(calls.length, 0, 'no dangerous input is forwarded')
  assert.deepEqual(result.artifacts, [])
})

/** Explicit `children: undefined` on a Title text leaf must stay a leaf. */
function titleDocument({ children = 'absent' } = {}) {
  const title = textLayer(11, 'Title', { left: 0, top: 0, right: 20, bottom: 10 })
  if (children === 'undefined') title.children = undefined
  return { width: 100, height: 20, children: [
    title,
    textLayer(15, 'Outside', { left: 60, top: 0, right: 80, bottom: 10 }),
  ] }
}
const documentYaml = 'id: t\noutputs: [{id: title, name: Title, with: document, file: t.png}]'
const answer = (options) => {
  const w = options.text?.window.width ?? 20
  const h = options.text?.window.height ?? 10
  return { ...picture(w, h), ...(options.text ? { text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) } : {}) }
}
const titleRun = async (psd, respond, yaml = documentYaml) => {
  const calls = []
  const result = await createPipeline(parsePipeline(yaml)).run(psd, {
    renderer: psdRenderer(psd, { render(input, options) { calls.push({ input, options }); return respond(options) } }),
  })
  return { result, calls }
}

test('Title text leaf with explicit children:undefined is not a group root', async () => {
  for (const variant of ['absent', 'undefined']) {
    const psd = titleDocument({ children: variant })
    const { result, calls } = await titleRun(psd, (options) => answer(options))
    assert.equal(result.status, 'succeeded', variant)
    assert.equal(calls.length, 1, variant)
    assert.deepEqual(calls[0].options.text.candidates.map((c) => c.input.name), ['Title'], variant)
    assert.equal(calls[0].options.text.candidates[0].input, psd.children[0], variant)
    assert.deepEqual(calls[0].options.text.window, { x: 0, y: 0, width: 100, height: 20 }, variant)
    assert.equal(calls[0].options.document.children.length, 1, variant)
    assert.deepEqual(result.artifacts.map((a) => a.name), ['t.png'], variant)
  }
})

test('an enlarged window over the Title leaf still requires its text receipt', async () => {
  const psd = titleDocument({ children: 'undefined' })
  const yaml = 'id: t\noutputs: [{id: title, name: Title, with: {x: -10, y: -5, width: 90, height: 30}, file: t.png}]'
  const { result, calls } = await titleRun(psd, () => picture(90, 30), yaml)
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(codes(result), ['TEXT_EVIDENCE_UNAVAILABLE'])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].options.text.window, { x: -10, y: -5, width: 90, height: 30 })
  assert.deepEqual(calls[0].options.text.candidates.map((c) => c.input.name), ['Title'])
  assert.deepEqual(result.artifacts, [])
})

test('no text receipt blocks the explicit-undefined Title leaf', async () => {
  const psd = titleDocument({ children: 'undefined' })
  const { result, calls } = await titleRun(psd, (options) => picture(options.text.window.width, options.text.window.height))
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(codes(result), ['TEXT_EVIDENCE_UNAVAILABLE'])
  assert.equal(calls.length, 1)
  assert.deepEqual(result.artifacts, [])
})

/** #6: untagged status is a separate bound property, not part of the ICC bytes. */
function boundDocument({ icc = false, untagged = undefined, inner = undefined } = {}) {
  const child = textLayer(11, 'Title', { left: 0, top: 0, right: 20, bottom: 10 })
  const psd = { width: 100, height: 20, imageResources: {}, children: [child] }
  if (icc) psd.imageResources.iccProfile = Uint8Array.of(1, 2, 3, 4)
  if (untagged !== undefined) psd.imageResources.iccUntaggedProfile = untagged
  if (inner !== undefined) {
    psd.linkedFiles = [{ id: 'inner-psd', name: 'i.psd', data: inner }]
    child.placedLayer = { id: 'inner-psd', type: 'raster', width: 4, height: 3,
      transform: [0, 0, 1, 0, 1, 1, 0, 1] }
  }
  return psd
}
const boundYaml = 'id: b\noutputs: [{id: b, name: Title, with: document, file: b.png}]'
const boundRun = (psd, mutate, { color = true } = {}) => {
  const calls = []
  return createPipeline(parsePipeline(boundYaml)).run(psd, {
    renderer: psdRenderer(psd, { render(input, options) {
      calls.push({ input, options })
      if (mutate) mutate(psd)
      return answer(options)
    } }),
    ...(color ? { color: { mode: 'strict' } } : {}),
  }).then((result) => ({ result, calls }))
}

/** Bind through the public psdRenderer, then observe the binding's verdict
 * after a mutation. A synchronous render reports the same structured code that
 * would otherwise silently turn into EXPORT_FAILED in a colour-off run. */
const bindingVerdict = (psd, mutate) => {
  const renderer = psdRenderer(psd, { render: (_input, options) => answer(options) })
  const request = { area: { x: 0, y: 0, width: 100, height: 20 }, layer: { indices: [0] },
    inside: [], prepare: [], source: 'layer' }
  if (mutate) mutate(psd)
  try {
    const pending = renderer.render(request)
    if (pending && typeof pending.then === 'function') return pending.then(() => 'unchanged')
    return 'unchanged'
  } catch (error) {
    assert.equal(error.code, 'DOCUMENT_CHANGED', 'only the binding check may refuse before the engine')
    return 'changed'
  }
}

test('binding snapshot compares untagged flags and ICC bytes independently', async () => {
  for (const [from, to, changed] of [
    [undefined, true, true], [undefined, false, true], [false, true, true],
    [false, undefined, true], [false, false, false], [true, true, false],
    [false, null, true], [false, 'false', true], [false, [], true],
  ]) {
    const psd = boundDocument({ untagged: from })
    assert.equal(await bindingVerdict(psd, null), 'unchanged', `fresh ${from}`)
    assert.equal(await bindingVerdict(boundDocument({ untagged: from }),
      (doc) => { doc.imageResources.iccUntaggedProfile = to }), changed ? 'changed' : 'unchanged',
    `${from} -> ${to}`)
  }
  for (const [from, to, changed] of [
    [undefined, Uint8Array.of(1, 2, 3), true],
    [Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 4), true],
    [Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 3), false],
    [Uint8Array.of(1, 2, 3), null, true],
    [Uint8Array.of(1, 2, 3), [], true],
  ]) {
    const psd = boundDocument({ icc: true })
    if (from === undefined) delete psd.imageResources.iccProfile
    else psd.imageResources.iccProfile = from
    assert.equal(await bindingVerdict(psd, null), 'unchanged', `fresh ${from}`)
    const other = boundDocument({ icc: true })
    if (from === undefined) delete other.imageResources.iccProfile
    else other.imageResources.iccProfile = from
    assert.equal(await bindingVerdict(other, (doc) => { doc.imageResources.iccProfile = to }),
      changed ? 'changed' : 'unchanged', `bytes ${from} -> ${to}`)
  }
})

test('direct adapter render reports a structured DOCUMENT_CHANGED for an untagged flag change', async () => {
  const psd = boundDocument({ untagged: false })
  const renderer = psdRenderer(psd, { render(input, options) {
    psd.imageResources.iccUntaggedProfile = true
    return answer(options)
  } })
  const request = { area: { x: 0, y: 0, width: 100, height: 20 }, layer: { indices: [0] },
    inside: [], prepare: [], source: 'layer' }
  await assert.rejects(renderer.render(request), (error) => {
    assert.equal(error.code, 'DOCUMENT_CHANGED')
    assert.equal(error.status, undefined, 'binding check is not a diagnostic carrier')
    return true
  })
})

test('run maps untagged flag and byte changes by the colour contract', async () => {
  const on = await boundRun(boundDocument({ untagged: false }),
    (doc) => { doc.imageResources.iccUntaggedProfile = true })
  assert.equal(on.result.status, 'failed')
  assert.deepEqual(codes(on.result), ['DOCUMENT_CHANGED'])
  assert.deepEqual(on.result.colors, [])
  assert.equal(on.result.artifacts.length, 0)
  const bytes = await boundRun(boundDocument({ icc: true }),
    (doc) => { doc.imageResources.iccProfile[3] = 9 })
  assert.equal(bytes.result.status, 'failed')
  assert.deepEqual(codes(bytes.result), ['DOCUMENT_CHANGED'])
  assert.equal(bytes.result.artifacts.length, 0)
  // Colour off keeps runtime's existing generic mapping: no public contract change.
  const off = await boundRun(boundDocument({ untagged: false }),
    (doc) => { doc.imageResources.iccUntaggedProfile = true }, { color: false })
  assert.equal(off.result.status, 'failed')
  assert.deepEqual(codes(off.result), ['EXPORT_FAILED'])
  assert.equal(off.result.colors, undefined)
  assert.equal(off.result.artifacts.length, 0)
  // An unchanged original document must not be reported as changed.
  const stable = await boundRun(boundDocument({ untagged: false }), null)
  assert.equal(stable.result.status, 'rejected')
  assert.deepEqual(codes(stable.result), ['COLOR_UNCONFIRMED'])
  assert.equal(stable.calls.length, 1)
})

test('nested untagged flags are bound independently of the outer document', async () => {
  // One root for both run and renderer; the engine receives the real inner
  // canvas of the admitted placement on the smartObjectCanvas path, whose
  // colour resources are the ones psdRenderer bound.
  const runInner = async (mutate) => {
    const psd = await abnormalOuterDocument(false)
    const observed = []
    let calls = 0
    const result = await createPipeline(parsePipeline(canvasYaml)).run(psd, {
      renderer: psdRenderer(psd, { render(input, options) {
        calls++
        // Capture facts without asserting inside the engine: an engine-side
        // assertion error would be classified as EXPORT_FAILED by runtime.
        observed.push({
          sameRoot: input === options.document,
          width: options.document.width,
          flagBefore: options.document.imageResources?.iccUntaggedProfile,
          iccBefore: [...(options.document.imageResources?.iccProfile ?? [])],
        })
        if (mutate) mutate(options.document)
        return { ...picture(options.text?.window?.width ?? 4, options.text?.window?.height ?? 3),
          ...(options.text ? { text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) } : {}) }
      } }),
      color: { mode: 'strict' },
    })
    return { result, calls, observed }
  }
  // Missing really means deleted, on the document the engine actually received.
  const stable = await runInner((doc) => { delete doc.imageResources.iccUntaggedProfile })
  assert.equal(stable.calls, 1)
  assert.deepEqual(stable.observed, [{ sameRoot: true, width: 4, flagBefore: undefined,
    iccBefore: [1, 2, 3, 4] }], 'premise: bound inner canvas had no flag and legal ICC bytes')
  assert.equal(stable.result.diagnostics.some((d) => d.code === 'DOCUMENT_CHANGED'), false)
  // A plain textless engine report reaches colour admission: strict rejects
  // unconfirmed colour, but never a phantom version change or an artifact.
  assert.deepEqual(codes(stable.result), ['COLOR_UNCONFIRMED'])
  assert.deepEqual(stable.result.artifacts, [])
  // A flag or ICC byte appearing inside the real engine call is a version change.
  for (const [label, mutate] of [
    ['flag', (doc) => { doc.imageResources.iccUntaggedProfile = true }],
    ['byte', (doc) => { doc.imageResources.iccProfile[0] = 9 }],
  ]) {
    const { result, calls, observed } = await runInner(mutate)
    assert.equal(observed.length, 1, label)
    assert.equal(observed[0].flagBefore, undefined, `${label}: change started from a flag-free bound canvas`)
    assert.equal(result.status, 'failed', label)
    assert.deepEqual(codes(result), ['DOCUMENT_CHANGED'], label)
    assert.equal(calls, 1, label)
    assert.deepEqual(result.artifacts, [], label)
  }
  const other = boundDocument({ untagged: false })
  assert.equal(await bindingVerdict(other, (doc) => { doc.imageResources.iccUntaggedProfile = true }),
    'changed', 'outer flag drift is still detected')
})

/** A program-in-memory ICC value: `undefined` means the resource is absent.
 * `DEFAULT_INNER_ICC` is the one legal tagged profile used by the default case;
 * an explicit empty Uint8Array is a different, genuinely written input. */
const DEFAULT_INNER_ICC = Uint8Array.of(1, 2, 3, 4)
const OMITTED = Symbol('omitted-inner-icc')
async function abnormalOuterDocument(outerProfile = null, innerProfile = OMITTED) {
  const { writePsdUint8Array } = await import('ag-psd')
  // A default parameter would turn a real `undefined` (absence) into the
  // tagged default. Keep three distinct input classes: omitted (symbol),
  // explicitly absent (undefined) and a real Uint8Array (including empty).
  const written = innerProfile === OMITTED ? DEFAULT_INNER_ICC : innerProfile
  const inner = writePsdUint8Array({ width: 4, height: 3,
    ...(written === undefined || written === null ? {} : { imageResources: { iccProfile: written } }),
    children: [{ name: 'Leaf', left: 0, top: 0, right: 4, bottom: 3, imageData: {
      width: 4, height: 3, data: new Uint8ClampedArray(4 * 3 * 4).fill(200) } }] })
  const psd = {
    width: 12, height: 8,
    imageResources: { iccProfile: outerProfile },
    linkedFiles: [{ id: 'f', name: 'i.psd', data: inner }],
    children: [{ id: 201, name: 'First', left: 2, top: 1, right: 6, bottom: 4,
      imageData: { width: 4, height: 3, data: new Uint8ClampedArray(4 * 3 * 4).fill(200) },
      placedLayer: { id: 'f', type: 'raster', width: 4, height: 3,
        transform: [2, 1, 6, 1, 6, 4, 2, 4] } }],
  }
  return psd
}

const canvasYaml = 'id: c\noutputs: [{id: c, name: First, with: smartObjectCanvas, file: c.png}]'
const insideYaml = 'id: c\noutputs: [{id: c, name: Leaf, inside: [{name: First}], with: document, file: c.png}]'
const abnormalRun = async (psd, yaml = canvasYaml, color = undefined, respond = null) => {
  const calls = []
  const result = await createPipeline(parsePipeline(yaml)).run(psd, {
    renderer: psdRenderer(psd, { render(input, options) {
      calls.push({ input, options })
      const w = options.text?.window.width ?? 4
      const h = options.text?.window.height ?? 3
      return {
        ...picture(w, h),
        ...(options.text ? { text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) } : {}),
        ...(options.color ? { colorEvidence: { state: 'converted', output: 'srgb' } } : {}),
      }
    } }),
    ...(color ? { color } : {}),
  })
  return { result, calls }
}

test('pre-existing abnormal outer ICC never reports a change for an inner legal ICC target', async () => {
  for (const outer of [null, 'bad', 7, []]) {
    for (const [yaml, label] of [[canvasYaml, 'canvas'], [insideYaml, 'inside']]) {
      for (const color of [undefined, { mode: 'strict' }]) {
        const { result, calls } = await abnormalRun(await abnormalOuterDocument(outer), yaml, color)
        assert.equal(result.status, 'succeeded', `${label} outer=${String(outer)} color=${!!color}`)
        assert.deepEqual(codes(result), [], `${label} outer=${String(outer)}`)
        assert.equal(calls.length, 1, `${label} outer=${String(outer)}`)
        assert.deepEqual(result.artifacts.map((a) => a.name), ['c.png'], `${label}`)
        if (color) assert.deepEqual(result.colors, [{ targetIndex: 0,
          evidence: { state: 'converted', output: 'srgb' }, decision: 'srgb' }])
      }
    }
  }
})

test('legally empty ICC bytes and an absent inner profile are not mistaken for changes', async () => {
  // `null` is the explicit absence marker; `undefined` would hit the default.
  for (const [label, inner] of [['empty', new Uint8Array(0)], ['absent', null]]) {
    const psd = await abnormalOuterDocument(null, inner)
    const [file] = psd.linkedFiles
    const { readPsd } = await import('ag-psd')
    const read = readPsd(file.data, { strict: true, useRawData: true, skipThumbnail: true, skipCompositeImageData: true })
    // Layer 1: empty bytes are really written, absence really writes nothing.
    assert.equal(label === 'empty' ? inner instanceof Uint8Array && inner.length === 0 : inner === null,
      true, `${label}: the input class is explicit`)
    assert.equal(read.imageResources?.iccProfile, undefined,
      `${label}: the reader drops an empty ICC block, so both read as untagged`)
    const bound = [...indexPsd(psd).layers.values()].find((item) => item.contents)?.contents
    assert.ok(bound)
    assert.equal(bound.psd.imageResources?.iccProfile, undefined, `${label}: bound inner ICC is absent`)
    const { planPipeline } = await import('@photoshop-pipeline/core')
    assert.equal(planPipeline(parsePipeline(canvasYaml), psd, { colorSource: true }).targets[0].colorSource,
      'absent', `${label}: planned source`)
    for (const color of [undefined, { mode: 'strict' }]) {
      const { result, calls } = await abnormalRun(psd, canvasYaml, color)
      assert.equal(calls.length, 1, `${label}: the inner canvas is rendered once`)
      assert.equal(calls[0].options.document.imageResources?.iccProfile, undefined,
        `${label}: engine received an untagged inner canvas`)
      assert.equal(result.diagnostics.some((d) => d.code === 'DOCUMENT_CHANGED'), false)
      assert.equal(result.diagnostics.some((d) => d.code === 'EXPORT_FAILED'), false)
      if (color) {
        assert.deepEqual(codes(result), [])
        assert.equal(result.artifacts.length, 1)
      } else {
        assert.equal(result.status, 'succeeded')
        assert.equal(result.artifacts.length, 1)
      }
    }
  }
})

test('abnormal outer ICC changed into a value, dropped or flag-changed is still detected', async () => {
  const cases = [
    ['value', (doc) => { doc.imageResources.iccProfile = Uint8Array.of(9, 9) }],
    ['dropped', (doc) => { delete doc.imageResources.iccProfile }],
    ['flag', (doc) => { doc.imageResources.iccUntaggedProfile = true }],
  ]
  for (const [label, mutate] of cases) {
    const mutated = await abnormalOuterDocument(null)
    let calls = 0
    const result = await createPipeline(parsePipeline(canvasYaml)).run(mutated, {
      renderer: psdRenderer(mutated, { render(_input, options) {
        calls++
        mutate(mutated)
        return { ...picture(options.text?.window?.width ?? 4, options.text?.window?.height ?? 3),
          ...(options.text ? { text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) } : {}) }
      } }),
      color: { mode: 'strict' },
    })
    assert.equal(result.status, 'failed', label)
    assert.deepEqual(codes(result), ['DOCUMENT_CHANGED'], label)
    assert.equal(calls, 1, label)
    assert.deepEqual(result.artifacts, [], label)
  }
})

test('dimension error outranks an illegal colour receipt on the same call', async () => {
  const { readPsd } = await import('ag-psd')
  const { createFixture } = await import('./fixture.mjs')
  const yaml = 'id: x\noutputs: [{id: a, name: Green, file: a.png}]'
  for (const color of [undefined, { mode: 'strict' }]) {
    const psd = readPsd(createFixture().bytes, { useRawData: true, skipCompositeImageData: true, skipThumbnail: true })
    let calls = 0
    const renderer = psdRenderer(psd, { render() {
      calls++
      return { width: 1, height: 1, data: new Uint8ClampedArray(4).fill(200), colorEvidence: null }
    } })
    const result = await createPipeline(parsePipeline(yaml)).run(psd, { renderer, ...(color ? { color } : {}) })
    assert.equal(result.status, 'failed')
    assert.deepEqual(codes(result), ['EXPORT_FAILED'])
    assert.equal(calls, 1, 'one engine call')
    assert.deepEqual(result.artifacts, [])
    assert.deepEqual(result.colors, color ? [] : undefined, 'no colour record is created')
  }
})

test('legal geometry still keeps joint evidence and empty-render semantics', async () => {
  const { readPsd } = await import('ag-psd')
  const { createFixture } = await import('./fixture.mjs')
  const psd = readPsd(createFixture().bytes, { useRawData: true, skipCompositeImageData: true, skipThumbnail: true })
  let calls = 0
  const renderer = psdRenderer(psd, { render(_input, options) {
    calls++
    return { width: 2, height: 3, data: new Uint8ClampedArray(2 * 3 * 4).fill(200),
      colorEvidence: { state: 'converted', output: 'srgb' },
      text: (options.text?.candidates ?? []).map((c) => ({ key: c.key, state: 'cached' })) }
  } })
  const result = await createPipeline(parsePipeline('id: x\noutputs: [{id: a, name: Green, file: a.png}]')).run(psd, {
    renderer, color: { mode: 'strict' },
  })
  assert.equal(result.status, 'succeeded')
  assert.equal(calls, 1)
  assert.deepEqual(result.colors, [{ targetIndex: 0,
    evidence: { state: 'converted', output: 'srgb' }, decision: 'srgb' }])
  assert.equal(result.artifacts.length, 1)
  let emptyCalls = 0
  const emptyPsd = readPsd(createFixture().bytes, { useRawData: true, skipCompositeImageData: true, skipThumbnail: true })
  const emptyResult = await createPipeline(parsePipeline('id: x\noutputs: [{id: a, name: Green, onEmpty: export, file: a.png}]')).run(
    emptyPsd, { renderer: psdRenderer(emptyPsd, { render(_input, options) {
      emptyCalls++
      throw Object.assign(new Error('empty'), { code: 'EMPTY_RENDER',
        text: (options.text?.candidates ?? []).map((c) => ({ key: c.key, state: 'cached' })) })
    } }), color: { mode: 'strict' } },
  )
  assert.equal(emptyResult.status, 'rejected', 'onEmpty: export has no colour evidence')
  assert.equal(emptyCalls, 1)
  assert.deepEqual(codes(emptyResult), ['COLOR_UNCONFIRMED'], 'onEmpty: export is colour-blocked before EMPTY_LAYER')
  assert.equal(emptyResult.artifacts.length, 0)
})

test('stable abnormal untagged flags never report a phantom document change', async () => {
  for (const flag of [null, 'bad', 7, []]) {
    const psd = boundDocument()
    psd.imageResources.iccUntaggedProfile = flag
    let calls = 0
    const result = await createPipeline(parsePipeline(boundYaml)).run(psd, {
      renderer: psdRenderer(psd, { render(_i, o) { calls++; return answer(o) } }),
    })
    assert.equal(result.status, 'succeeded', String(flag))
    assert.deepEqual(codes(result), [], String(flag))
    assert.equal(calls, 1, String(flag))
    assert.equal(result.colors, undefined, String(flag))
    assert.equal(result.artifacts.length, 1, String(flag))
  }
})

test('abnormal untagged flags changed into a value, dropped or made boolean are detected', async () => {
  const cases = [
    ['boolean', (doc) => { doc.imageResources.iccUntaggedProfile = true }],
    ['other-null', (doc) => { doc.imageResources.iccUntaggedProfile = 'bad' }],
    ['dropped', (doc) => { delete doc.imageResources.iccUntaggedProfile }],
  ]
  for (const [label, mutate] of cases) {
    const psd = boundDocument()
    psd.imageResources.iccUntaggedProfile = null
    assert.equal(await bindingVerdict(psd, null), 'unchanged', `${label} fresh`)
    assert.equal(await bindingVerdict((() => { const d = boundDocument(); d.imageResources.iccUntaggedProfile = null; return d })(), mutate),
      'changed', label)
  }
})

test('fixture distinguishes default, explicitly absent and legal empty inner ICC', async () => {
  const { readPsd } = await import('ag-psd')
  const { planPipeline } = await import('@photoshop-pipeline/core')
  const cases = [
    ['default', OMITTED, DEFAULT_INNER_ICC, [1, 2, 3, 4], 'icc'],
    ['omitted', OMITTED, DEFAULT_INNER_ICC, [1, 2, 3, 4], 'icc'],
    ['absent', null, undefined, undefined, 'absent'],
    ['empty', new Uint8Array(0), undefined, undefined, 'absent'],
  ]
  for (const [label, argument, written, engineIcc, source] of cases) {
    // `OMITTED` is the explicit default-marker; `undefined` is real absence.
    // The old false sample passed `undefined` and silently got the default ICC.
    const psd = label === 'default'
      ? await abnormalOuterDocument(null)
      : await abnormalOuterDocument(null, argument)
    const [file] = psd.linkedFiles
    const read = readPsd(file.data, { strict: true, useRawData: true, skipThumbnail: true, skipCompositeImageData: true })
    // Layer 1: was the ICC resource written into the embedded PSD at all?
    assert.deepEqual(read.imageResources?.iccProfile && [...read.imageResources.iccProfile],
      written && [...written], `${label}: written bytes`)
    assert.equal(argument === OMITTED || argument === null ||
      argument instanceof Uint8Array && argument.length === 0, true,
    `${label}: the argument class is explicit`)
    const inner = [...indexPsd(psd).layers.values()].find((item) => item.contents)?.contents
    assert.ok(inner, `${label}: inner document admitted`)
    assert.deepEqual(inner.psd.imageResources?.iccProfile && [...inner.psd.imageResources.iccProfile],
      written && [...written], `${label}: bound inner ICC`)
    assert.equal(planPipeline(parsePipeline(canvasYaml), psd, { colorSource: true }).targets[0].colorSource,
      source, `${label}: planned colorSource`)
    // Layer 2: what the bound engine actually receives for the inner canvas.
    let calls = 0
    const observed = []
    const result = await createPipeline(parsePipeline(canvasYaml)).run(psd, {
      renderer: psdRenderer(psd, { render(input, options) {
        calls++
        const icc = options.document.imageResources?.iccProfile
        observed.push({ sameRoot: input === options.document, width: options.document.width,
          icc: icc === undefined ? undefined : [...icc] })
        return { ...picture(options.text?.window?.width ?? 4, options.text?.window?.height ?? 3),
          ...(options.text ? { text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) } : {}),
          ...(options.color ? { colorEvidence: { state: 'converted', output: 'srgb' } } : {}) }
      } }),
      color: { mode: 'strict' },
    })
    assert.equal(calls, 1, label)
    assert.deepEqual(observed, [{ sameRoot: true, width: 4, icc: engineIcc }], `${label}: engine inner ICC`)
    assert.equal(result.diagnostics.some((d) => d.code === 'DOCUMENT_CHANGED'), false, label)
  }
})

test('an in-memory empty ICC array is a distinct input from a missing resource', async () => {
  const { planPipeline } = await import('@photoshop-pipeline/core')
  const plainYaml = 'id: m\noutputs: [{id: m, name: Leaf, with: document, file: m.png}]'
  const boundInnerPsd = async () => {
    const psd = await abnormalOuterDocument(null, null)
    const inner = [...indexPsd(psd).layers.values()].find((item) => item.contents)?.contents?.psd
    assert.ok(inner, 'the admitted inner PSD is in the indexed chain')
    assert.equal(inner.imageResources, undefined, 'premise: the reader supplied no ICC resource')
    return inner
  }
  const runRoot = async (root) => {
    let calls = 0
    const result = await createPipeline(parsePipeline(plainYaml)).run(root, {
      renderer: psdRenderer(root, { render(_input, options) {
        calls++
        return { ...picture(options.text?.window?.width ?? 4, options.text?.window?.height ?? 3),
          ...(options.text ? { text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) } : {}),
          ...(options.color ? { colorEvidence: { state: 'converted', output: 'srgb' } } : {}) }
      } }),
      color: { mode: 'strict' },
    })
    return { result, calls }
  }
  // Put the empty Uint8Array on the very object used for planning, binding and
  // running. It never went through a writer: the raw in-memory value is visible.
  const emptyRoot = await boundInnerPsd()
  const emptyBytes = new Uint8Array(0)
  emptyRoot.imageResources = { iccProfile: emptyBytes }
  assert.equal(emptyRoot.imageResources.iccProfile, emptyBytes, 'premise: the exact empty array is on the root')
  assert.equal(emptyRoot.imageResources.iccProfile.length, 0, 'premise: raw empty bytes, not a written/read PSD')
  const plan = planPipeline(parsePipeline(plainYaml), emptyRoot, { colorSource: true })
  assert.deepEqual(plan.diagnostics.filter((d) => d.severity === 'error'), [])
  assert.equal(plan.targets[0].colorSource, 'invalid', 'empty bytes are an invalid source profile')
  const empty = await runRoot(emptyRoot)
  assert.equal(empty.calls, 0, 'an invalid source is refused before any engine call')
  assert.equal(empty.result.status, 'failed')
  assert.deepEqual(codes(empty.result), ['COLOR_INVALID_PROFILE'])
  assert.deepEqual(empty.result.artifacts, [])
  assert.deepEqual(empty.result.colors, [{ targetIndex: 0,
    evidence: { state: 'failed', reason: 'COLOR_INVALID_PROFILE' }, decision: 'blocked' }])
  assert.equal(empty.result.diagnostics.some((d) => d.code === 'DOCUMENT_CHANGED'), false)
  // Control: the same root with a genuinely missing resource is admitted.
  const absentRoot = await boundInnerPsd()
  const absentPlan = planPipeline(parsePipeline(plainYaml), absentRoot, { colorSource: true })
  assert.equal(absentPlan.targets[0].colorSource, 'absent')
  const absent = await runRoot(absentRoot)
  assert.equal(absent.calls, 1)
  assert.equal(absent.result.status, 'succeeded')
  assert.deepEqual(codes(absent.result), [])
  assert.equal(absent.result.artifacts.length, 1)
})
