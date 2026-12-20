import test from 'node:test'
import assert from 'node:assert/strict'
import { readPsd } from 'ag-psd'
import { planPipeline, parsePipeline } from '@photoshop-pipeline/core'
import { createPipeline } from '@photoshop-pipeline/runtime'
import { encodeImage } from '@photoshop-pipeline/image'
import { psdRenderer } from '../dist/index.js'
import { embeddedPsb, embeddedFlat, embeddedBitmap, ICC_OUTER, ICC_INNER } from './color-embedded-fixture.mjs'

const raw = { useRawData: true, skipCompositeImageData: true, skipThumbnail: true }
const converted = { state: 'converted', output: 'srgb' }
const solid = (width, height, color) => ({
  width, height,
  data: new Uint8ClampedArray(Array.from({ length: width * height }, () => color).flat()),
})

/** Engine reports converted only when the actual owning document carries an ICC. */
const bindingEngine = (calls) => ({
  render(target, options) {
    const size = options.document
    const width = target.right !== undefined && target.left !== undefined
      ? target.right - target.left : size.width
    const height = target.bottom !== undefined && target.top !== undefined
      ? target.bottom - target.top : size.height
    calls.push({
      color: options.color,
      ownerIcc: size.imageResources?.iccProfile ? [...size.imageResources.iccProfile] : null,
      ownerLinked: size.linkedFiles?.map((f) => f.id) ?? [],
      target: target.name ?? null,
      width, height,
    })
    return {
      ...solid(width, height, [17, 31, 47, 255]),
      colorEvidence: size.imageResources?.iccProfile ? converted : { state: 'unknown', reason: 'missing-evidence' },
    }
  },
})

const planFor = (psd, yaml) => {
  const plan = planPipeline(parsePipeline(yaml), psd, { colorSource: true })
  assert.deepEqual(plan.diagnostics.filter((d) => d.severity === 'error'), [])
  return plan
}

const INSIDE_YAML = `id: embedded
outputs:
  - id: canvas
    name: Smart
    type: smartObject
    with: smartObjectCanvas
    file: canvas.png
  - id: inner
    inside: { name: Smart }
    name: Same
    file: inner.png
  - id: outer
    name: Same
    file: outer.png
`

test('outer and inner ICC swap changes the actual owner, colorSource, records and engine calls', async () => {
  for (const [label, outerIcc, innerIcc, expected] of [
    ['outer-only', ICC_OUTER, undefined, ['absent', 'absent', 'icc']],
    ['inner-only', undefined, ICC_INNER, ['icc', 'icc', 'absent']],
    ['both', ICC_OUTER, ICC_INNER, ['icc', 'icc', 'icc']],
    ['neither', undefined, undefined, ['absent', 'absent', 'absent']],
  ]) {
    const psd = readPsd(embeddedPsb({ outerIcc, innerIcc }), raw)
    const plan = planFor(psd, INSIDE_YAML)
    assert.deepEqual(plan.targets.map((t) => t.colorSource), expected, label + ' source hints')
    assert.deepEqual(plan.targets.map((t) => t.source), ['smartObjectCanvas', 'layer', 'layer'])
    const calls = []
    const result = await createPipeline(INSIDE_YAML).run(psd, {
      renderer: psdRenderer(psd, bindingEngine(calls)), color: { mode: 'strict' },
    })
    const firstUnknown = expected.findIndex((hint) => hint !== 'icc')
    const rendered = firstUnknown === -1 ? 3 : firstUnknown + 1
    assert.equal(calls.length, rendered, label + ' stops at the first strict block')
    assert.ok(calls.every((c) => c.color?.target === 'srgb'))
    // The canvas and the inside layer must read the inner document's ICC.
    assert.deepEqual(calls[0].ownerIcc, innerIcc ? [...innerIcc] : null, label + ' canvas owner')
    if (rendered > 1) assert.deepEqual(calls[1].ownerIcc, innerIcc ? [...innerIcc] : null, label + ' inside owner')
    if (rendered > 2) assert.deepEqual(calls[2].ownerIcc, outerIcc ? [...outerIcc] : null, label + ' outer owner')
    assert.equal(calls[0].ownerLinked.length, 0, label + ' inner PSB has no outer linked files')
    if (rendered > 1) assert.equal(calls[1].ownerLinked.length, 0)
    assert.deepEqual(result.colors.map((c) => c.evidence.state),
      expected.slice(0, rendered).map((hint) => hint === 'icc' ? 'converted' : 'unknown'), label + ' receipts')
    const blocked = result.colors.findIndex((c) => c.decision === 'blocked')
    assert.equal(result.status, blocked === -1 ? 'succeeded' : 'rejected', label)
    assert.equal(calls.length, blocked === -1 ? 3 : blocked + 1, label + ' no render after first block')
    assert.equal(result.artifacts.length, blocked === -1 ? 3 : 0, label + ' first block clears all products')
    assert.deepEqual(result.diagnostics.filter((d) => d.code === 'COLOR_UNCONFIRMED').map((d) => d.outputId),
      blocked === -1 ? [] : [['canvas', 'inner', 'outer'][blocked]], label)
  }
})

test('same layer id in different documents keeps distinct inside and owner receipts', async () => {
  const psd = readPsd(embeddedPsb({ outerIcc: ICC_OUTER, innerIcc: ICC_INNER }), raw)
  const plan = planFor(psd, INSIDE_YAML)
  assert.deepEqual(plan.targets.slice(1).map((t) => t.layer.id), [201, 202])
  assert.deepEqual(plan.targets[1].inside.map((r) => r.id), [201])
  const calls = []
  const result = await createPipeline(INSIDE_YAML).run(psd, {
    renderer: psdRenderer(psd, bindingEngine(calls)), color: { mode: 'report' },
  })
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(result.colors.map((c) => c.decision), ['srgb', 'srgb', 'srgb'])
  assert.equal(calls[0].target, null, 'canvas renders a whole Psd, not the same-id layer')
  assert.equal(calls[1].ownerLinked.length, 0)
  assert.deepEqual(calls[1].ownerIcc, [...ICC_INNER])
  assert.deepEqual(calls[2].ownerIcc, [...ICC_OUTER])
})

const CANVAS_YAML = 'id: c\noutputs: [{id: a, name: Flat, type: smartObject, with: smartObjectCanvas, onEmpty: export, file: flat.png}]'

test('flat embedded PSD composite uses its own inner ICC, not the outer one', async () => {
  for (const [label, outerIcc, innerIcc, hint] of [
    ['inner-only', undefined, ICC_INNER, 'icc'],
    ['outer-only', ICC_OUTER, undefined, 'absent'],
    ['both', ICC_OUTER, ICC_INNER, 'icc'],
  ]) {
    const psd = readPsd(embeddedFlat({ outerIcc, innerIcc }), raw)
    const plan = planFor(psd, CANVAS_YAML)
    assert.equal(plan.targets[0].colorSource, hint, label)
    const calls = []
    const result = await createPipeline(CANVAS_YAML).run(psd, {
      renderer: psdRenderer(psd, bindingEngine(calls)), color: { mode: 'strict' },
    })
    assert.equal(calls.length, 1, label)
    assert.deepEqual(calls[0].ownerIcc, innerIcc ? [...innerIcc] : null, label)
    assert.equal(result.colors[0].evidence.state, hint === 'icc' ? 'converted' : 'unknown')
    assert.equal(result.status, hint === 'icc' ? 'succeeded' : 'rejected', label)
    assert.equal(result.artifacts.length, hint === 'icc' ? 1 : 0, label)
  }
})

test('directly decoded embedded PNG/JPEG reports unknown and never borrows outer ICC', async () => {
  const jpeg = await encodeImage({ width: 3, height: 2, data: new Uint8ClampedArray(Array.from({ length: 6 }, () => [17, 31, 47, 255]).flat()) }, 'jpeg', 90)
  for (const [kind, bytes] of [['png', undefined], ['jpeg', jpeg], ['invalid-jpeg', undefined]]) {
    const { bytes: psdBytes } = embeddedBitmap({ kind: kind === 'invalid-jpeg' ? 'jpeg' : kind, outerIcc: ICC_OUTER, bytes })
    const psd = readPsd(psdBytes, raw)
    const yaml = CANVAS_YAML.replace('Flat', 'Bitmap')
    const plan = planFor(psd, yaml)
    assert.equal(plan.targets[0].colorSource, 'unknown', kind)
    const calls = []
    for (const [mode, status, decision, codes] of [
      ['strict', 'rejected', 'blocked', ['COLOR_UNCONFIRMED']],
      ['report', 'succeeded', 'unmarked', ['COLOR_UNCONFIRMED']],
    ]) {
      const result = await createPipeline(yaml).run(psd, {
        renderer: psdRenderer(psd, bindingEngine(calls)), color: { mode },
      })
      assert.equal(calls.length, 0, kind + ' direct decode never calls the engine')
      assert.equal(result.status, kind === 'invalid-jpeg' ? 'unsupported' : status, kind + ' ' + mode)
      if (kind === 'invalid-jpeg') {
        assert.deepEqual(result.diagnostics.map((d) => d.code), ['UNSUPPORTED'])
        assert.equal(result.artifacts.length, 0)
        continue
      }
      assert.equal(result.colors[0].decision, decision, kind + ' ' + mode)
      assert.equal(result.colors[0].evidence.state, 'unknown', kind + ' ' + mode)
      assert.deepEqual(result.diagnostics.filter((d) => d.code === 'COLOR_UNCONFIRMED').map((d) => d.severity),
        mode === 'strict' ? ['error'] : ['warning'], kind + ' ' + mode)
      assert.equal(result.artifacts.length, mode === 'strict' ? 0 : 1, kind + ' ' + mode)
      if (mode === 'report') {
        const list = (await import('../../image/test/color-samples.mjs')).colourTypes(result.artifacts[0].data)
        assert.deepEqual(list.filter((t) => ['sRGB','iCCP','gAMA','cHRM','cICP','mDCV','cLLI'].includes(t)), [],
          kind + ' report unmarked publishes no declaration')
      }
      void codes
    }
  }
})

const PREPARE_YAML = `id: p
outputs:
  - id: prepared
    name: Palette
    type: group
    with: document
    prepare: [{ hide: { name: Red } }, { show: { name: Blue } }]
    file: prepared.png
  - id: hidden
    name: Blue
    type: image
    with: { x: 3, y: 2, width: 4, height: 4 }
    file: hidden.png
`

test('prepare temporary documents keep the original ICC and hidden targets do not fake conversion', async () => {
  const psd = readPsd(embeddedPsb({ outerIcc: ICC_OUTER, innerIcc: ICC_INNER }), raw)
  // Reuse the real PSB outer tree by replacing its smart object with a prepared palette.
  psd.children = [
    {
      id: 100, name: 'Palette', children: [
        { id: 101, name: 'Red', left: 0, top: 0, right: 2, bottom: 1, imageData: solid(2, 1, [255, 0, 0, 255]) },
        { id: 102, name: 'Blue', left: 0, top: 1, right: 2, bottom: 2, imageData: solid(2, 1, [0, 0, 255, 255]), hidden: true },
      ],
    },
  ]
  const plan = planFor(psd, PREPARE_YAML)
  assert.deepEqual(plan.targets.map((t) => t.colorSource), ['icc', 'icc'])
  const calls = []
  const result = await createPipeline(PREPARE_YAML).run(psd, {
    renderer: psdRenderer(psd, bindingEngine(calls)), color: { mode: 'report' },
  })
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(calls.map((c) => c.ownerIcc), [[...ICC_OUTER], [...ICC_OUTER]])
  assert.ok(calls.every((c) => c.color?.target === 'srgb'))
  assert.deepEqual(result.colors.map((c) => c.decision), ['srgb', 'skipped'])
  assert.equal(result.artifacts.length, 1, 'hidden transparent target is skipped, not converted')
  assert.ok(result.diagnostics.some((d) => d.code === 'EMPTY_LAYER'))
})

test('host wrapper hands out a stable exclusive view before B overwrites the shared buffer', { timeout: 5000 }, async () => {
  const psd = (name) => {
    const doc = readPsd(embeddedPsb({ outerIcc: ICC_OUTER, innerIcc: ICC_INNER }), raw)
    doc.children.push({ id: 900, name, left: 0, top: 0, right: 2, bottom: 1, imageData: solid(2, 1, [1, 2, 3, 255]) })
    return doc
  }
  const yaml = (id, name) => `id: ${id}
outputs: [{id: ${id}, name: ${name}, file: ${id}.png}]
`
  for (const asyncEngine of [false, true]) {
    const workspace = solid(2, 1, [10, 20, 30, 255])
    const receipt = { state: 'converted', output: 'srgb' }
    const order = []
    let calls = 0
    const host = {
      render() {
        const n = ++calls
        if (n === 1) workspace.data.fill(40)
        else {
          workspace.data.fill(90)
          receipt.state = 'unknown'
          receipt.reason = 'missing-evidence'
          delete receipt.output
        }
        // The simulated host wrapper copies view + receipt BEFORE handing out.
        const stable = {
          width: 2, height: 1,
          data: new Uint8ClampedArray(workspace.data),
          colorEvidence: structuredClone(receipt),
        }
        order.push('engine:' + n)
        return asyncEngine ? Promise.resolve(stable) : stable
      },
    }
    const psdA = psd('A')
    const psdB = psd('B')
    const aRequest = planFor(psdA, yaml('a', 'A')).targets[0]
    aRequest.color = { target: 'srgb' }
    const bRequest = planFor(psdB, yaml('b', 'B')).targets[0]
    bRequest.color = { target: 'srgb' }
    const aHanded = psdRenderer(psdA, host).render(aRequest)
    order.push('A-handed')
    const bHanded = psdRenderer(psdB, host).render(bRequest)
    order.push('B-handed')
    const [a, b] = await Promise.all([aHanded, bHanded])
    assert.deepEqual(order, ['engine:1', 'A-handed', 'engine:2', 'B-handed'], 'async=' + asyncEngine)
    assert.deepEqual([...a.data], [40, 40, 40, 40, 40, 40, 40, 40], 'A exclusive bytes')
    assert.deepEqual(a.colorEvidence, converted, 'A exclusive receipt')
    assert.deepEqual([...b.data], [90, 90, 90, 90, 90, 90, 90, 90])
    assert.deepEqual(b.colorEvidence, { state: 'unknown', reason: 'missing-evidence' })
  }
})

test('negative control: lending a reused view without copying loses A pixels and receipt', async () => {
  const workspace = solid(2, 1, [10, 20, 30, 255])
  const receipt = { state: 'converted', output: 'srgb' }
  const produce = () => ({ ...workspace, colorEvidence: receipt })
  const first = produce()
  workspace.data.fill(90)
  receipt.state = 'unknown'
  receipt.reason = 'missing-evidence'
  delete receipt.output
  const second = produce()
  assert.deepEqual([...first.data], [...second.data], 'lent view reflects the later write')
  assert.deepEqual(first.colorEvidence, second.colorEvidence, 'lent mutable receipt reflects the later state')
})

test('two independent requests and re-entrant parallel engines keep their own results', { timeout: 5000 }, async () => {
  const psd = readPsd(embeddedPsb({ outerIcc: ICC_OUTER, innerIcc: ICC_INNER }), raw)
  const request = planFor(psd, 'id: r\noutputs: [{id: a, name: Smart, file: a.png}]').targets[0]
  request.color = { target: 'srgb' }
  const exclusive = psdRenderer(psd, {
    render: (target) => ({
      ...solid(target.right - target.left, target.bottom - target.top, [7, 8, 9, 255]),
      colorEvidence: converted,
    }),
  })
  const [one, two] = await Promise.all([exclusive.render(request), exclusive.render(request)])
  assert.deepEqual([...one.data], [...two.data])
  assert.deepEqual(one.colorEvidence, two.colorEvidence)
  let pending = 0
  const reentrant = psdRenderer(psd, {
    async render(target) {
      const n = ++pending
      await Promise.resolve()
      return {
        ...solid(target.right - target.left, target.bottom - target.top, [n, n + 1, n + 2, 255]),
        colorEvidence: converted,
      }
    },
  })
  const [x, y] = await Promise.all([reentrant.render(request), reentrant.render(request)])
  assert.deepEqual([...x.data.slice(0, 3)], [1, 2, 3])
  assert.deepEqual([...y.data.slice(0, 3)], [2, 3, 4])
  assert.equal(pending, 2, 'both calls actually entered the engine')
})

test('actual ICC byte change after binding blocks instead of reusing old evidence', async () => {
  const psd = readPsd(embeddedPsb({ outerIcc: ICC_OUTER, innerIcc: ICC_INNER }), raw)
  const base = bindingEngine([])
  const renderer = psdRenderer(psd, base)
  // Only the ICC bytes change; watchDocument checks no resource byte hashes.
  psd.imageResources.iccProfile = Uint8Array.of(99, 98, 97)
  assert.throws(() => renderer.render(planFor(psd, 'id: c\noutputs: [{id: a, name: Smart, file: a.png}]').targets[0]),
    (value) => value.code === 'DOCUMENT_CHANGED')

  // A real host-side edit to the bound Psd during the first engine call must
  // stop the same run; the second target cannot reuse the first receipt.
  const yaml = `id: c
outputs:
  - {id: a, name: Smart, file: a.png}
  - {id: b, name: Same, file: b.png}
`
  const mutated = readPsd(embeddedPsb({ outerIcc: ICC_OUTER, innerIcc: ICC_INNER }), raw)
  let calls = 0
  const engine = {
    render(target, options) {
      const result = base.render(target, options)
      if (++calls === 1) mutated.imageResources.iccProfile = Uint8Array.of(1, 1, 1)
      return result
    },
  }
  const result = await createPipeline(yaml).run(mutated, {
    renderer: psdRenderer(mutated, engine), color: { mode: 'strict' },
  })
  assert.equal(result.status, 'failed', 'a real ICC resource mutation must block')
  assert.deepEqual(result.diagnostics.map((d) => d.code), ['DOCUMENT_CHANGED'])
  assert.equal(result.artifacts.length, 0)
})

test('second-target real engine exception preserves the first record and clears products', async () => {
  const psd = readPsd(embeddedPsb({ outerIcc: ICC_OUTER, innerIcc: ICC_INNER }), raw)
  const yaml = `id: e
outputs:
  - {id: first, name: Same, file: first.png}
  - {id: second, name: Smart, file: second.png}
`
  const calls = []
  const engine = {
    render(target, options) {
      calls.push(options.document.imageResources?.iccProfile ? 'icc' : 'none')
      if (calls.length === 2) throw new Error('real engine failure')
      return bindingEngine([]).render(target, options)
    },
  }
  const result = await createPipeline(yaml).run(psd, {
    renderer: psdRenderer(psd, engine), color: { mode: 'strict' },
  })
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.diagnostics.map((d) => [d.code, d.outputId]), [['EXPORT_FAILED', 'second']])
  assert.equal(result.colors.length, 1, 'no colour record for a non-colour render exception')
  assert.equal(result.colors[0].decision, 'srgb')
  assert.equal(result.artifacts.length, 0)
})
