import test from 'node:test'
import assert from 'node:assert/strict'
import { checkColorPolicy, normalizeEvidence, decideColor, colorSourceOf, COLOR_INVALID_EVIDENCE, COLOR_CONVERSION_FAILED } from '../dist/color-evidence.js'
import { evidence, doc } from './color-evidence-fixture.mjs'

test('color policy accepts only strict/report with an optional assume-srgb switch', () => {
  assert.deepEqual(checkColorPolicy({ mode: 'strict' }), null)
  assert.deepEqual(checkColorPolicy({ mode: 'report', untagged: 'assume-srgb' }), null)
  for (const bad of [undefined, null, 1, 'strict', {}, { mode: 'other' }, { mode: 'strict', untagged: 'other' }, { mode: 'strict', extra: 1 }])
    assert.ok(checkColorPolicy(bad), 'rejects ' + JSON.stringify(bad))
})

test('evidence normalization keeps only contract fields and rejects contradictions', () => {
  assert.deepEqual(normalizeEvidence(evidence.converted), evidence.converted)
  assert.deepEqual(normalizeEvidence({ ...evidence.converted, text: [1] }), evidence.converted)
  assert.deepEqual(normalizeEvidence(undefined), { state: 'unknown', reason: 'missing-evidence' })
  // Only absence/undefined is a legacy renderer; an explicit null is malformed (RFC l.89).
  assert.deepEqual(normalizeEvidence(null), { state: 'unknown', reason: COLOR_INVALID_EVIDENCE })
  for (const bad of [
    { state: 'converted', output: 'p3' },
    { state: 'untagged' },
    { state: 'untagged', basis: 'other' },
    { state: 'unknown', reason: '' },
    { state: 'failed', reason: 'x', engineCode: 12 },
    { state: 'other' },
    { state: 'converted', output: 'srgb', basis: 'source-bytes' },
    { state: 'converted', output: 'srgb', extra: 1 },
  ]) assert.equal(normalizeEvidence(bad).state === 'unknown' && normalizeEvidence(bad).reason === COLOR_INVALID_EVIDENCE, true,
    'invalid evidence maps to a failed-invalid verdict, not unknown: ' + JSON.stringify(bad))
})

test('decisions follow the strategy table and preserve the source hint', () => {
  const strict = { mode: 'strict' }
  const report = { mode: 'report' }
  const assume = { mode: 'strict', untagged: 'assume-srgb' }
  const cases = [
    [strict, evidence.converted, 'icc', 'srgb', null],
    [strict, evidence.already, 'icc', 'srgb', null],
    [strict, evidence.untagged, 'absent', 'blocked', 'COLOR_UNTAGGED'],
    [assume, evidence.untagged, 'absent', 'assumed-srgb', 'COLOR_ASSUMED_SRGB'],
    [report, evidence.untagged, 'absent', 'unmarked', 'COLOR_UNTAGGED'],
    [strict, evidence.unknown, 'icc', 'blocked', 'COLOR_UNCONFIRMED'],
    [report, evidence.unknown, 'icc', 'unmarked', 'COLOR_UNCONFIRMED'],
    [strict, evidence.failed, 'icc', 'blocked', COLOR_CONVERSION_FAILED],
    [report, evidence.failed, 'icc', 'blocked', COLOR_CONVERSION_FAILED],
    [strict, evidence.converted, 'invalid', 'blocked', 'COLOR_INVALID_PROFILE'],
    [strict, { ...evidence.untagged }, 'icc', 'blocked', COLOR_INVALID_EVIDENCE],
    [strict, { ...evidence.converted, output: 'srgb' }, 'unknown', 'srgb', null],
  ]
  for (const [policy, value, hint, decision, diagnostic] of cases) {
    const result = decideColor(policy, normalizeEvidence(value), hint)
    assert.equal(result.decision, decision, JSON.stringify([policy, value, hint]))
    assert.equal(result.diagnostic?.code ?? null, diagnostic)
    assert.equal(result.blocked, ['blocked'].includes(decision))
  }
})

test('color source hints read only the current Psd image resources', () => {
  assert.equal(colorSourceOf(doc()), 'absent')
  assert.equal(colorSourceOf(doc({ imageResources: { iccProfile: Uint8Array.of(1, 2, 3) } })), 'icc')
  assert.equal(colorSourceOf(doc({ imageResources: { iccProfile: new Uint8Array(0) } })), 'invalid')
  assert.equal(colorSourceOf(doc({ imageResources: { iccProfile: 'bad' } })), 'invalid')
  assert.equal(colorSourceOf(doc({ imageResources: { iccProfile: Uint8Array.of(1), iccUntaggedProfile: true } })), 'invalid')
  assert.equal(colorSourceOf(doc({ imageResources: { iccUntaggedProfile: false } })), 'absent')
  assert.equal(colorSourceOf({ width: 2, height: 2, children: [] }), 'absent', 'no imageResources means no ICC seen')
  assert.equal(colorSourceOf(null), 'unknown', 'unreadable source')
  assert.equal(colorSourceOf({ imageResources: null }), 'absent')
})
