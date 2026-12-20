// Group B gap E: cross-end acceptance of the public psdRenderer + controlled
// PsdEngine colour/text joint-failure bridge. Pure ESM: no Node-only runtime
// dependencies, no real host SDK, no real ICC bytes or font selection. Reports
// are explicit contract values produced in-process by the controlled engine.
// Tiny local assertion façade so this file can be served verbatim to a browser
// page and a module Worker, where the Node assert module does not exist.
const assert = {
  fail: (message) => { throw new Error(message) },
  equal: (actual, expected, message) => {
    if (!Object.is(actual, expected)) throw new Error((message ?? 'not equal') + ': ' + String(actual) + ' !== ' + String(expected))
  },
  deepEqual: (actual, expected, message) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error((message ?? 'not deep equal') + ': ' + JSON.stringify(actual) + ' !== ' + JSON.stringify(expected))
  },
}

const HOST_PATH = 'C:\\Users\\private\\Documents\\client.psd'

const picture = (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(200) })

/** Two text candidates in one group; ICC source hint is present. */
export function document() {
  return {
    width: 20,
    height: 10,
    imageResources: { iccProfile: Uint8Array.of(1, 2, 3) },
    children: [{
      id: 10,
      name: 'Group',
      children: [
        { id: 11, name: 'Title', left: 0, top: 0, right: 10, bottom: 10,
          text: { text: 'Title', style: { font: { name: 'Face-A' } } }, imageData: picture(10, 10) },
        { id: 12, name: 'Sub', left: 10, top: 0, right: 20, bottom: 10,
          text: { text: 'Sub', style: { font: { name: 'Face-B' } } }, imageData: picture(10, 10) },
      ],
    }],
  }
}

export const YAML = `id: receipt-bridge
outputs:
  - {id: first, name: Group, with: document, file: first.png}
  - {id: second, name: Group, with: document, file: second.png}
`

/** Fixed expectations, checked before any cross-end equality. */
export const RECEIPT_EXPECTATIONS = {
  confirmed: { status: 'succeeded', codes: [], decisions: ['srgb', 'srgb'], names: ['first.png', 'second.png'] },
  jointFailure: {
    status: 'failed',
    codes: ['TEXT_FONT_SUBSTITUTED', 'TEXT_FONT_UNVERIFIED', 'COLOR_CONVERSION_FAILED'],
    decisions: ['srgb', 'blocked'],
    names: [],
  },
  illegalPolicy: { status: 'rejected', codes: ['INVALID_COLOR_POLICY'], decisions: [], names: [] },
  docChanged: { status: 'failed', codes: ['DOCUMENT_CHANGED'], decisions: ['srgb'], names: [] },
}

/** The controlled PsdEngine: explicit per-call colour and text receipts. */
export function controlledEngine(kind) {
  const calls = []
  return {
    calls,
    engine: {
      render(_target, options) {
        calls.push({
          color: options.color ?? null,
          hasText: !!options.text,
          candidates: options.text?.candidates.map(({ key }) => key) ?? [],
        })
        const keys = options.text?.candidates.map(({ key }) => key) ?? []
        const cached = () => keys.map((key) => ({ key, state: 'cached' }))
        if (kind === 'illegalPolicy') throw assert.fail('engine called for an invalid policy')
        const frame = () => picture(options.text?.window.width ?? 20, options.text?.window.height ?? 10)
        if (kind === 'confirmed') {
          return { ...frame(), colorEvidence: { state: 'converted', output: 'srgb' }, text: cached() }
        }
        if (kind === 'docChanged' && calls.length === 2) {
          const error = new Error(`Document changed during PSD rendering: ${HOST_PATH}`)
          error.code = 'DOCUMENT_CHANGED'
          throw error
        }
        if (kind === 'jointFailure' && calls.length === 2) {
          const error = new Error(`ICC transform failed for ${HOST_PATH}`)
          error.code = 'COLOR_CONVERSION_FAILED'
          error.engineCode = 'ICC_X'
          error.colorEvidence = { state: 'failed', reason: 'icc transform rejected', engineCode: 'ICC_X' }
          error.text = keys.map((key, i) => ({
            key,
            state: 'redrawn',
            complete: true,
            fonts: i === 0
              ? [{ state: 'substituted', requested: 'Face-A', actual: 'Face-C' }]
              : [{ state: 'unknown', requested: 'Face-B' }],
          }))
          throw error
        }
        return { ...frame(), colorEvidence: { state: 'converted', output: 'srgb' }, text: cached() }
      },
    },
  }
}

/** One case through the public createPipeline / psdRenderer entry points. */
async function receiptCase(api, id, kind, color) {
  const psd = document()
  const controlled = controlledEngine(kind)
  const result = await api.createPipeline(api.parsePipeline(YAML)).run(psd, {
    renderer: api.psdRenderer(psd, controlled.engine),
    color,
  })
  return {
    id,
    status: result.status,
    codes: result.diagnostics.map((d) => d.code),
    messages: result.diagnostics.map((d) => d.message),
    text: result.diagnostics.map((d) => d.text ? {
      inside: d.text.inside,
      layer: d.text.layer,
      requested: d.text.requested ?? null,
      actual: d.text.actual ?? null,
    } : null),
    colors: result.colors ?? null,
    artifacts: result.artifacts.map((a) => a.name),
    calls: controlled.calls,
  }
}

/**
 * `api` is the public facade: parsePipeline, createPipeline, psdRenderer.
 * Node passes the official packages; page and Worker pass the real browser
 * bundle exports (pipeline.mjs and ag-psd.mjs).
 */
export async function runReceiptReview(api) {
  const cases = []
  for (const [id, kind, color] of [
    ['confirmed', 'confirmed', { mode: 'strict' }],
    ['jointFailure', 'jointFailure', { mode: 'strict' }],
    ['illegalPolicy', 'illegalPolicy', { mode: 'report', extra: 1 }],
    ['docChanged', 'docChanged', { mode: 'strict' }],
  ]) cases.push(await receiptCase(api, id, kind, color))
  return { cases }
}

/** Independent fixed assertions; a match between two wrong ends cannot pass. */
export function verifyReceiptReview(outcome, label = '') {
  const byName = (id) => outcome.cases.find((c) => c.id === id)
  assert.deepEqual(outcome.cases.map((c) => c.id), Object.keys(RECEIPT_EXPECTATIONS), label + ' case ids')
  for (const [id, want] of Object.entries(RECEIPT_EXPECTATIONS)) {
    const entry = byName(id)
    assert.equal(entry.status, want.status, label + ' ' + id + ' status')
    assert.deepEqual(entry.codes, want.codes, label + ' ' + id + ' codes')
    assert.deepEqual(entry.artifacts, want.names, label + ' ' + id + ' products')
    assert.deepEqual(entry.colors?.map((c) => c.decision) ?? [], want.decisions, label + ' ' + id + ' decisions')
  }
  // The public psdRenderer, not a custom Renderer, carried the requests.
  for (const entry of outcome.cases) {
    for (const call of entry.calls) {
      assert.deepEqual(call.color, { target: 'srgb' }, label + ' ' + entry.id + ' target srgb')
      assert.equal(call.hasText, true, label + ' ' + entry.id + ' text request')
      assert.equal(call.candidates.length, 2, label + ' ' + entry.id + ' candidate count')
    }
  }
  assert.equal(byName('illegalPolicy').calls.length, 0, label + ' invalid policy has zero renders')
  assert.equal(byName('docChanged').calls.length, 2, label + ' second target failed')
  assert.equal(byName('jointFailure').calls.length, 2, label + ' joint failure on second target')

  // Text locations, requested faces and the one safe colour reason survive.
  const joint = byName('jointFailure')
  const failedRecord = joint.colors.find((c) => c.decision === 'blocked')
  assert.equal(failedRecord.evidence.engineCode, 'ICC_X', label + ' engine code')
  assert.equal(joint.messages.at(-1), failedRecord.evidence.reason, label + ' record and diagnostic share one safe reason')
  assert.equal(joint.text[0].requested, 'Face-A', label + ' requested on substituted')
  assert.equal(joint.text[0].actual, 'Face-C', label + ' actual on substituted')
  assert.equal(joint.text[1].requested, 'Face-B', label + ' requested on unverified unknown font')
  assert.deepEqual(joint.text[0].layer, { indices: [0, 1], id: 11 }, label + ' first LayerRef')
  assert.deepEqual(joint.text[1].layer, { indices: [0, 0], id: 12 }, label + ' second LayerRef')

  const changed = byName('docChanged')
  assert.equal(changed.messages[0], 'Document changed during pipeline execution', label + ' scrubbed message')
  const leak = JSON.stringify(outcome.cases)
  if (leak.includes('client.psd') || leak.includes('private'))
    throw new Error(label + ' local path leaked across the bridge')
  return outcome
}
