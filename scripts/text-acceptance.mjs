// #6 controlled acceptance: shared expectations, independent of any real host engine.
import assert from 'node:assert/strict'

export const TEXT_EXPECTATIONS = {
  cached: { status: 'succeeded', codes: [], artifacts: ['g.png'], calls: 1 },
  noReport: { status: 'unsupported', codes: ['TEXT_EVIDENCE_UNAVAILABLE'], artifacts: [], calls: 1 },
  substituted: { status: 'failed', codes: ['TEXT_FONT_SUBSTITUTED'], artifacts: [], calls: 1 },
}

/** Assert a cross-end scenario result; no report is inferred from the pixels. */
export async function verifyTextOutcome(outcome, label) {
  const byName = (id) => outcome.cases.find((c) => c.id === id)
  assert.deepEqual(outcome.cases.map((c) => c.id), Object.keys(TEXT_EXPECTATIONS), label + ' case ids')
  for (const [id, want] of Object.entries(TEXT_EXPECTATIONS)) {
    const entry = byName(id)
    assert.ok(entry, label + ' missing ' + id)
    assert.equal(entry.status, want.status, label + ' ' + id + ' status')
    assert.deepEqual(entry.codes.map((c) => c[0]), want.codes, label + ' ' + id + ' codes')
    assert.deepEqual(entry.artifacts, want.artifacts, label + ' ' + id + ' artifacts')
    assert.equal(entry.calls, want.calls, label + ' ' + id + ' one engine call only')
    for (const [code, outputId, layerId] of entry.codes) {
      assert.equal(outputId, 'one', label + ' ' + id + ' outputId')
      assert.equal(layerId, '10', label + ' ' + id + ' export target layerId')
      assert.ok(typeof code === 'string' && code.length, label + ' ' + id + ' code')
    }
  }
  assert.deepEqual(byName('noReport').codes[0][3], null, label + ' missing report has no per-layer text label')
  assert.deepEqual(byName('substituted').codes[0][3], [0, 1], label + ' substituted text layer is locatable')
  assert.deepEqual(byName('substituted').text[0].layer, { indices: [0, 1], id: 11 }, label + ' LayerRef')
  assert.deepEqual(byName('substituted').text[0].inside, [], label + ' direct document inside')
}
