import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPipeline, createRenderer } from '../dist/index.js'
import { planPipeline, parsePipeline } from '@photoshop-pipeline/core'
import { RFC_MARKER, RFC_PIPELINE, RFC_TARGET, createLayerSelectionFixture } from '../../core/test/fixture.mjs'

const raster = (area) => ({
  width: area.width,
  height: area.height,
  data: new Uint8ClampedArray(area.width * area.height * 4).fill(255),
})
const countingRenderer = () => {
  const calls = []
  return {
    calls,
    renderer: createRenderer({
      render(request) {
        calls.push(structuredClone(request))
        return raster(request.area)
      },
    }),
  }
}

test('validate and run share the selection diagnostics without a renderer', async () => {
  const psd = createLayerSelectionFixture()
  const source = parsePipeline(RFC_PIPELINE)
  const engine = createPipeline(source)
  const qc = await engine.validate(psd)
  assert.equal(qc.status, 'succeeded')
  assert.equal(qc.targets.length, 1)
  assert.deepEqual(qc.targets[0].layer, RFC_TARGET)
  assert.deepEqual(qc.targets[0].marker, RFC_MARKER)
  assert.deepEqual(qc.artifacts, [])
  const { calls, renderer } = countingRenderer()
  const run = await engine.run(psd, { renderer })
  assert.equal(run.status, 'succeeded', JSON.stringify(run.diagnostics))
  assert.deepEqual(run.artifacts.map((a) => a.name), ['icon.png'])
  assert.deepEqual(calls[0].layer, RFC_TARGET)
  assert.deepEqual(calls[0].inside, [])
  assert.deepEqual(calls[0].prepare, [])
  assert.deepEqual(calls[0].source, 'layer')
  assert.deepEqual(run.targets, qc.targets)
})

test('selection preflight failures render nothing and produce no artifacts', async () => {
  const psd = createLayerSelectionFixture()
  const bad = `id: qc
outputs:
  - id: icon
    name: 图标
    within: { name: 版面 }
    excludeSubtrees: [{ path: 版面/辅助 }]
    effectiveVisibleOnly: true
    with: { name: "{name}", within: { path: 版面/辅助 } }
    file: icon.png
  - id: ambiguous
    name: 图标
    within: { name: 版面 }
    excludeSubtrees: [{ path: 版面/辅助 }]
    file: ambiguous.png
`
  const engine = createPipeline(bad)
  const expected = planPipeline(parsePipeline(bad), psd)
  assert.deepEqual(expected.diagnostics.map((d) => d.code), ['AMBIGUOUS_LAYER'])
  assert.equal(expected.targets.length, 1)
  const { calls, renderer } = countingRenderer()
  for (const [label, result] of [
    ['validate', await engine.validate(psd)],
    ['run', await engine.run(psd, { renderer })],
  ]) {
    assert.equal(result.status, 'rejected', label)
    assert.deepEqual(result.artifacts, [], label)
    assert.deepEqual(result.diagnostics, expected.diagnostics, label)
    assert.deepEqual(result.targets, expected.targets, label)
  }
  assert.equal(calls.length, 0)
})

test('hidden prepare selection is rejected and never reaches the renderer', async () => {
  const psd = createLayerSelectionFixture()
  const engine = createPipeline(`id: qc
outputs:
  - id: icon
    name: 图标
    within: { name: 版面 }
    excludeSubtrees: [{ path: 版面/辅助 }]
    effectiveVisibleOnly: true
    prepare: [{ show: { name: 图标, within: { path: 版面/辅助 }, effectiveVisibleOnly: true } }]
    with: document
    file: icon.png
`)
  const { calls, renderer } = countingRenderer()
  const qc = await engine.validate(psd)
  const run = await engine.run(psd, { renderer })
  for (const result of [qc, run]) {
    assert.equal(result.status, 'rejected')
    assert.deepEqual(result.artifacts, [])
    assert.equal(result.diagnostics[0].code, 'LAYER_HIDDEN')
    assert.equal(result.diagnostics[0].selection.at, 'outputs[0].prepare[0].show')
  }
  assert.equal(calls.length, 0)
})

test('old selectors and the five-field public render request stay compatible', async () => {
  const psd = createLayerSelectionFixture()
  const engine = createPipeline(`id: legacy
outputs:
  - id: plain
    path: 版面/正式/图标
    with: bounds
    file: plain.png
  - id: prepared
    path: 版面/正式/图标
    with: document
    prepare: [{ hide: { name: 图标, within: { path: 版面/辅助 } } }]
    file: prepared.png
`)
  const { calls, renderer } = countingRenderer()
  const run = await engine.run(psd, { renderer })
  assert.equal(run.status, 'succeeded', JSON.stringify(run.diagnostics))
  assert.deepEqual(run.artifacts.map((a) => a.name), ['plain.png', 'prepared.png'])
  assert.deepEqual(calls.map((c) => Object.keys(c).sort()), [
    ['area', 'inside', 'layer', 'prepare', 'source'],
    ['area', 'inside', 'layer', 'prepare', 'source'],
  ])
  assert.deepEqual(calls[1].prepare, [{ hide: RFC_MARKER }])
})

test('P6: shared-instance unreadable second steps stay unsupported with zero rendering', async () => {
  const { createSharedInsideFixture } = await import('../../core/test/shared-inside-fixture.mjs')
  const psd = createSharedInsideFixture()
  const source = `id: q
outputs:
  - id: first
    inside: [{ name: First, effectiveVisibleOnly: false }, { name: Step2 }]
    name: Deep
    with: document
    file: first.png
  - id: second
    inside: [{ name: Second }, { name: Step2 }]
    name: Deep
    with: document
    file: second.png
  - id: valid
    inside: { name: First, effectiveVisibleOnly: false }
    name: Inner
    within: { name: Folder }
    with: document
    file: valid.png
`
  const plan = planPipeline(parsePipeline(source), psd)
  assert.deepEqual(plan.diagnostics.map((d) => d.code), ['UNSUPPORTED', 'UNSUPPORTED'])
  assert.deepEqual(plan.diagnostics.map((d) => d.selection.at), [
    'outputs[0].inside[1]',
    'outputs[1].inside[1]',
  ])
  assert.deepEqual(plan.diagnostics.map((d) => d.selection.inside), [
    [{ indices: [0], id: 140 }],
    [{ indices: [1], id: 40 }],
  ])
  assert.deepEqual(plan.diagnostics.map((d) => d.selection.candidates), [
    [{ path: ['Step2'], ref: { indices: [0], id: 41 } }],
    [{ path: ['Step2'], ref: { indices: [0], id: 41 } }],
  ])
  assert.deepEqual(plan.targets.map((t) => t.output.id), ['valid'])
  let calls = 0
  const renderer = createRenderer({
    render(request) {
      calls++
      return { width: request.area.width, height: request.area.height, data: new Uint8ClampedArray(request.area.width * request.area.height * 4).fill(255) }
    },
  })
  const engine = createPipeline(source)
  for (const [label, result] of [
    ['validate', await engine.validate(psd)],
    ['run', await engine.run(psd, { renderer })],
  ]) {
    assert.equal(result.status, 'unsupported', label)
    assert.deepEqual(result.diagnostics, plan.diagnostics, label)
    assert.deepEqual(result.targets.map((t) => t.output.id), ['valid'], label)
    assert.deepEqual(result.artifacts, [], label)
  }
  assert.equal(calls, 0)
})
