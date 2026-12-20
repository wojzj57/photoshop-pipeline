// Group B review #8/#9: structured DOCUMENT_CHANGED messages and the safe path scrubber.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPipeline, createRenderer } from '../dist/index.js'
import { doc, frame, codes } from './color-evidence-fixture.mjs'

const YAML = `id: c
outputs:
  - {id: a, name: A, file: a.png}
  - {id: b, name: B, file: b.png}
`
const sourceDoc = () => doc({ imageResources: { iccProfile: Uint8Array.of(1, 2, 3) } })

/** First target succeeds (one record, one artifact); second throws an injected error. */
const runSecond = async (makeError, color = { mode: 'strict' }) => {
  let calls = 0
  const renderer = createRenderer({ render: (request) => {
    if (++calls === 2) throw makeError()
    return { ...frame(request.area.width, request.area.height), colorEvidence: { state: 'converted', output: 'srgb' } }
  } })
  return createPipeline(YAML).run(sourceDoc(), {
    renderer, ...(color ? { color } : {}),
  })
}

test('structured DOCUMENT_CHANGED.message with a local path is never echoed verbatim', async () => {
  const HOST_PATH = 'C:\\Users\\private\\Documents\\client.psd'
  const POSIX_PATH = '/home/private/art/brand.psd'
  for (const [label, message] of [
    ['windows', `Document changed during PSD rendering: ${HOST_PATH}`],
    ['posix', `Document changed during PSD rendering: ${POSIX_PATH}`],
    ['inline windows', HOST_PATH],
    ['inline posix', POSIX_PATH],
    ['plain', 'Document changed during pipeline execution'],
  ]) {
    const error = () => Object.assign(new Error(message), { code: 'DOCUMENT_CHANGED' })
    const result = await runSecond(error)
    assert.equal(result.status, 'failed', label)
    assert.deepEqual(codes(result), [['DOCUMENT_CHANGED', 'error']], label)
    assert.equal(result.artifacts.length, 0, label + ' no products from either target')
    assert.equal(result.colors.length, 1, label + ' first record kept')
    assert.equal(result.colors[0].decision, 'srgb', label)
    const diagnostic = result.diagnostics[0]
    assert.equal(diagnostic.outputId, 'b', label)
    assert.equal(diagnostic.path, 'targets[1]', label)
    assert.equal(diagnostic.message, 'Document changed during pipeline execution', label + ' fixed safe message')
    const leak = JSON.stringify(result.diagnostics)
    assert.ok(!leak.includes('client.psd') && !leak.includes('brand.psd'), label + ' no local path')
    assert.ok(!leak.includes('private'), label + ' no local directory')
    assert.ok(!leak.includes(HOST_PATH.replaceAll('\\', '\\\\')), label + ' no raw Windows path')
  }
})

test('review #9: a structured PLAIN-OBJECT version error never leaks its path', async () => {
  const SAFE = 'Document changed during pipeline execution'
  // Not an Error instance: an ordinary object with the public code and message.
  // Middle-of-string drive paths elude the old `^[A-Za-z]:` check because the
  // drive letter is neither at the start nor followed by a separator.
  for (const [label, message] of [
    ['middle drive', 'Changed C:client.psd'],
    ['middle drive in prose', 'Document changed at D:private/brand.psd'],
    ['windows absolute', 'Changed C:\\Users\\private\\Documents\\client.psd'],
    ['UNC', 'Changed \\\\host\\share\\private\\client.psd'],
    ['POSIX', 'Changed /home/private/art/brand.psd'],
  ]) {
    const error = () => ({ code: 'DOCUMENT_CHANGED', message })
    const result = await runSecond(error)
    assert.equal(result.status, 'failed', label)
    assert.deepEqual(codes(result), [['DOCUMENT_CHANGED', 'error']], label + ' keeps its error code')
    assert.equal(result.artifacts.length, 0, label + ' second target clears all products')
    assert.equal(result.colors.length, 1, label + ' first record kept')
    assert.equal(result.colors[0].decision, 'srgb', label)
    const diagnostic = result.diagnostics[0]
    assert.equal(diagnostic.outputId, 'b', label)
    assert.equal(diagnostic.path, 'targets[1]', label)
    assert.equal(diagnostic.message, SAFE, label + ' one fixed safe reason')
    const leak = JSON.stringify(result)
    assert.ok(!leak.includes('client.psd') && !leak.includes('brand.psd'), label + ' no file name')
    assert.ok(!leak.includes('private') && !leak.includes('Documents'), label + ' no directory')
    assert.ok(!leak.includes('C:') && !leak.includes('D:'), label + ' no drive token')
    assert.ok(!leak.includes('host') && !leak.includes('share'), label + ' no UNC host')
  }
  // Negative control: the SAME plain object with a harmless reason still
  // reports the fixed safe reason and keeps its code, so the policy neither
  // drops the code nor refuses to read the structured field.
  const harmless = await runSecond(() => ({ code: 'DOCUMENT_CHANGED', message: 'ICC bytes changed' }))
  assert.equal(harmless.diagnostics[0].message, SAFE)
  assert.deepEqual(codes(harmless), [['DOCUMENT_CHANGED', 'error']])
  assert.equal(harmless.status, 'failed')
  // Colour-off path must not echo the untrusted object either; the existing
  // generic failure reporting is deliberately left untouched.
  const off = await runSecond(() => ({ code: 'DOCUMENT_CHANGED', message: 'Changed C:client.psd' }), null)
  assert.equal(off.status, 'failed')
  assert.ok(!JSON.stringify(off).includes('client.psd'))
})

test('any DOCUMENT_CHANGED reason uses the one fixed safe summary', async () => {
  for (const [message, expected] of [
    ['ICC bytes changed', 'Document changed during pipeline execution'],
    ['', 'Document changed during pipeline execution'],
    ['C:client.psd', 'Document changed during pipeline execution'],
  ]) {
    const error = () => Object.assign(new Error(message), { code: 'DOCUMENT_CHANGED' })
    const result = await runSecond(error)
    assert.equal(result.diagnostics[0].message, expected, JSON.stringify(message))
    assert.equal(result.status, 'failed')
    assert.deepEqual(result.artifacts, [])
  }
})
