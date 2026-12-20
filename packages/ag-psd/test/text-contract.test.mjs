import test from 'node:test'
import assert from 'node:assert/strict'
import { createPipeline, RenderDiagnosticError } from '@photoshop-pipeline/runtime'
import { parsePipeline, planPipeline } from '@photoshop-pipeline/core'
import { psdRenderer, inspectTextReport } from '../dist/index.js'
import { runTextScenario } from './text-scenario.mjs'
import {
  textDocument, textLayer, solid, directYaml, groupYaml, eachGroupYaml, showYaml,
  twoTargetsYaml, documentFrameYaml, boundsYaml,
} from './text-fixture.mjs'
import {
  embeddedTextPsd, budgetPlacementPsd, embeddedTextFileId, REJECTED_ID, FILE_ID, placementYaml,
} from './text-embedded-fixture.mjs'

const picture = (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(200) })
const target = (psd, yaml, index = 0) => {
  const plan = planPipeline(parsePipeline(yaml), psd)
  assert.deepEqual(plan.diagnostics.filter((d) => d.severity === 'error'), [])
  return plan.targets[index]
}
const engineFor = (respond) => {
  const calls = []
  return {
    calls,
    engine: {
      render(input, options) {
        calls.push({ input, options })
        return respond(options, calls.length)
      },
    },
  }
}
const codes = (result) => result.diagnostics.map((d) => [d.code, d.outputId, d.layerId])

test('shared controlled scenario runs in Node without a real font environment', async () => {
  const { cases } = await runTextScenario({ psdRenderer, parsePipeline, createPipeline })
  assert.deepEqual(cases.map((c) => c.id), ['cached', 'noReport', 'substituted'])
  assert.equal(cases[0].status, 'succeeded')
  assert.deepEqual(cases[0].artifacts, ['g.png'])
  assert.equal(cases[1].status, 'unsupported')
  assert.deepEqual(cases[1].codes, [['TEXT_EVIDENCE_UNAVAILABLE', 'one', '10', null]])
  assert.equal(cases[2].status, 'failed')
  assert.deepEqual(cases[2].codes, [['TEXT_FONT_SUBSTITUTED', 'one', '10', [0, 1]]])
  assert.deepEqual(cases[2].text[0].layer.indices, [0, 1])
  assert.ok(cases.every((c) => c.calls === 1), 'one render per target, no second probing render')
})

test('candidates come from the prepared tree: hidden, shown and group-internal text', async () => {
  const psd = textDocument()
  const observe = async (yaml, index = 0) => {
    const { calls, engine } = engineFor((options) => ({
      ...picture(options.text.window.width, options.text.window.height),
      text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })),
    }))
    await psdRenderer(psd, engine).render(target(psd, yaml, index))
    return calls[0].options
  }
  const group = await observe(groupYaml)
  assert.deepEqual(group.text.candidates.map((c) => c.input.name), ['Title', 'InnerText'], 'hidden Sub and HiddenGroup are not candidates')
  const shown = await observe(showYaml)
  assert.deepEqual(shown.text.candidates.map((c) => c.input.name), ['Title', 'Sub', 'Nested', 'InnerText'])
  assert.equal(shown.text.candidates[1].input.hidden, false)
  assert.equal(shown.text.candidates[2].input.hidden, undefined)
  assert.equal(psd.children[0].children[1].hidden, true, 'source hidden state unchanged')
  assert.equal(psd.children[0].children[2].hidden, true)
  const each = await observe(eachGroupYaml)
  assert.equal(each.text.candidates.length, 1, 'each selects groups but group-internal text remains a candidate')
})

test('report validation covers duplicates, out-of-range keys, missing keys and illegal fields', async () => {
  const psd = textDocument()
  const { calls, engine } = engineFor((options) => ({
    ...picture(options.text.window.width, options.text.window.height),
    text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })),
  }))
  await psdRenderer(psd, engine).render(target(psd, groupYaml))
  const { text } = calls[0].options
  const locations = new Map(text.candidates.map((c) => [c.key, { inside: [], layer: { indices: [0, 0] } }]))
  const inspect = (reported, state = 'success') =>
    inspectTextReport({ reported, state }, text, locations).map((c) => c.code)
  assert.deepEqual(inspect(text.candidates.map((c) => ({ key: c.key, state: 'cached' }))), [])
  assert.deepEqual(inspect([{ key: text.candidates[0].key, state: 'cached' }, { key: text.candidates[0].key, state: 'cached' }]), ['TEXT_EVIDENCE_INVALID'])
  assert.deepEqual(inspect([{ key: 'other-request', state: 'cached' }]), ['TEXT_EVIDENCE_INVALID'])
  assert.deepEqual(inspect([{ key: text.candidates[0].key, state: 'bad' }]), ['TEXT_EVIDENCE_INVALID'])
  assert.deepEqual(inspect([{ key: text.candidates[0].key, state: 'cached', fonts: [] }]), ['TEXT_EVIDENCE_INVALID'])
  assert.deepEqual(inspect([{ key: text.candidates[0].key, state: 'redrawn', complete: true, fonts: [{ state: 'exact', requested: '', actual: 'A' }] }]), ['TEXT_EVIDENCE_INVALID'])
  assert.deepEqual(inspect([{ key: text.candidates[0].key, state: 'cached' }]), ['TEXT_EVIDENCE_UNAVAILABLE'])
  assert.deepEqual(inspect([], 'blocked'), ['TEXT_EVIDENCE_INVALID'])
  assert.deepEqual(inspect([{ key: text.candidates[0].key, state: 'cached' }], 'blocked'), ['TEXT_EVIDENCE_INVALID'])
})

test('font conclusions map to failed, unsupported and locatable diagnostics', async () => {
  const psd = textDocument()
  const cases = [
    ['missing', [{ state: 'missing', requested: 'Face-B' }], 'TEXT_FONT_MISSING', 'failed'],
    ['substituted', [{ state: 'substituted', requested: 'Face-B', actual: 'Face-C' }], 'TEXT_FONT_SUBSTITUTED', 'failed'],
    ['unknown', [{ state: 'unknown', requested: 'Face-B' }], 'TEXT_FONT_UNVERIFIED', 'unsupported'],
    ['incomplete', [{ state: 'exact', requested: 'Face-A', actual: 'Face-A' }], 'TEXT_FONT_UNVERIFIED', 'unsupported'],
    ['emptyFonts', [], 'TEXT_FONT_UNVERIFIED', 'unsupported'],
  ]
  for (const [id, fonts, code, status] of cases) {
    let captured
    const renderer = psdRenderer(psd, {
      render(_input, options) {
        captured = options
        throw Object.assign(new Error('blocked'), {
          code: 'TEXT_BLOCKED',
          text: [{ key: options.text.candidates[0].key, state: 'redrawn', complete: id !== 'incomplete', fonts }],
        })
      },
    })
    const result = await createPipeline(parsePipeline(groupYaml)).run(psd, { renderer })
    assert.equal(result.status, status, id)
    assert.deepEqual(codes(result), [[code, 'group', '10']], id)
    assert.deepEqual(result.artifacts, [], id)
    assert.deepEqual(result.diagnostics[0].text.layer, { indices: [1, 3], id: 11 }, id)
    assert.deepEqual(result.diagnostics[0].text.inside, [], id)
    if (id === 'substituted') {
      assert.equal(result.diagnostics[0].text.requested, 'Face-B')
      assert.equal(result.diagnostics[0].text.actual, 'Face-C')
    }
    assert.equal(captured.text.candidates.length, 2)
  }
})

test('TEXT_BLOCKED keeps every locatable problem and dedupes only within one key', async () => {
  const psd = textDocument()
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      const [a, b] = options.text.candidates
      throw Object.assign(new Error('blocked'), {
        code: 'TEXT_BLOCKED',
        text: [
          { key: a.key, state: 'redrawn', complete: true, fonts: [
            { state: 'substituted', requested: 'Face-A', actual: 'Face-C' },
            { state: 'substituted', requested: 'Face-A', actual: 'Face-C' },
          ] },
          { key: b.key, state: 'redrawn', complete: true, fonts: [{ state: 'unknown' }] },
        ],
      })
    },
  })
  const result = await createPipeline(parsePipeline(groupYaml)).run(psd, { renderer })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), [
    ['TEXT_FONT_SUBSTITUTED', 'group', '10'], ['TEXT_FONT_UNVERIFIED', 'group', '10'],
  ])
  assert.deepEqual(result.diagnostics.map((d) => d.text.layer.indices), [[1, 3], [1, 0, 0]])
  assert.deepEqual(result.artifacts, [])
})

test('EMPTY_RENDER without proof is not released by onEmpty skip', async () => {
  const psd = textDocument()
  const renderer = psdRenderer(psd, {
    render() { throw Object.assign(new Error('empty'), { code: 'EMPTY_RENDER' }) },
  })
  const pipeline = parsePipeline(groupYaml)
  pipeline.outputs[0].onEmpty = 'skip'
  const result = await createPipeline(pipeline).run(psd, { renderer })
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(codes(result), [['TEXT_EVIDENCE_UNAVAILABLE', 'group', '10']])
  assert.deepEqual(result.artifacts, [])
})

test('second target failure publishes no artifacts and stops further renders', async () => {
  const psd = textDocument()
  let calls = 0
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      calls++
      if (calls === 1) return { ...picture(options.text.window.width, options.text.window.height),
        text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) }
      throw Object.assign(new Error('blocked'), { code: 'TEXT_BLOCKED', text: [
        { key: options.text.candidates[0].key, state: 'redrawn', complete: true,
          fonts: [{ state: 'missing', requested: 'Face-A' }] },
      ] })
    },
  })
  const result = await createPipeline(parsePipeline(twoTargetsYaml)).run(psd, { renderer })
  assert.equal(result.status, 'failed')
  assert.equal(calls, 2)
  assert.deepEqual(codes(result), [['TEXT_FONT_MISSING', 'second', '15']])
  assert.deepEqual(result.artifacts, [])
})

test('old RGBA-only engines keep no-text behavior and stop when text is involved', async () => {
  const psd = textDocument()
  const noText = {
    width: 20,
    height: 10,
    children: [{ id: 20, name: 'Plain', left: 0, top: 0, right: 20, bottom: 10, imageData: solid(20, 10) }],
  }
  const plain = await createPipeline('id: plain\noutputs: [{id: p, name: Plain, file: p.png}]').run(noText, {
    renderer: psdRenderer(noText, { render: () => picture(20, 10) }),
  })
  assert.equal(plain.status, 'succeeded')
  assert.deepEqual(plain.artifacts.map((a) => a.name), ['p.png'])
  const withText = await createPipeline(parsePipeline(directYaml)).run(psd, {
    renderer: psdRenderer(psd, { render: (_i, o) => picture(o.text.window.width, o.text.window.height) }),
  })
  assert.equal(withText.status, 'unsupported')
  assert.deepEqual(codes(withText), [['TEXT_EVIDENCE_UNAVAILABLE', 'title', '11']])
})

test('validate and named preflight failures never call the engine', async () => {
  const psd = textDocument()
  let calls = 0
  const renderer = psdRenderer(psd, { render() { calls++; return picture(20, 10) } })
  const validated = await createPipeline(parsePipeline(directYaml)).validate(psd, { renderer })
  assert.equal(validated.status, 'succeeded')
  assert.equal(calls, 0)
  const rejected = await createPipeline('id: bad-name\noutputs: [{id: a, name: Title, file: "{bad}/{x}.png"}]').run(psd, { renderer })
  assert.notEqual(rejected.status, 'succeeded')
  assert.equal(calls, 0)
})

test('RenderDiagnosticError is a general runtime carrier with status and diagnostics', async () => {
  const psd = textDocument()
  const renderer = {
    render() {
      throw new RenderDiagnosticError('unsupported', [
        { severity: 'error', code: 'TEXT_FONT_UNVERIFIED', message: 'unverified', text: { inside: [], layer: { indices: [1, 3] } } },
      ])
    },
  }
  const result = await createPipeline(parsePipeline(directYaml)).run(psd, { renderer })
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(codes(result), [['TEXT_FONT_UNVERIFIED', 'title', '11']])
  assert.deepEqual(result.diagnostics[0].text.layer, { indices: [1, 3] })
  assert.deepEqual(result.artifacts, [])
})

test('moved text uses a covering window group; with bounds keeps the planned frame', async () => {
  const psd = textDocument()
  const title = psd.children[0].children.find((l) => l.name === 'Title')
  Object.assign(title, { left: 50, top: 0, right: 70, bottom: 10 })
  const docFrame = engineFor((options) => ({ ...picture(options.text.window.width, options.text.window.height),
    text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) }))
  const docResult = await psdRenderer(psd, docFrame.engine).render(target(psd, documentFrameYaml))
  assert.deepEqual([docResult.width, docResult.height], [100, 20])
  assert.deepEqual(docFrame.calls[0].options.text.window, { x: 0, y: 0, width: 100, height: 20 })
  assert.equal(docFrame.calls[0].options.text.candidates[0].source, title, 'original layer identity is preserved')
  assert.deepEqual(docFrame.calls[0].options.text.window, { x: 0, y: 0, width: 100, height: 20 }, 'covering window')

  const bounds = engineFor((options) => ({ ...picture(options.text.window.width, options.text.window.height),
    text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) }))
  const boundsResult = await psdRenderer(psd, bounds.engine).render(target(psd, boundsYaml))
  assert.deepEqual([boundsResult.width, boundsResult.height], [20, 10], 'with bounds still uses the planned old bounds')
  assert.deepEqual(bounds.calls[0].options.text.area, { x: 50, y: 0, width: 20, height: 10 })
})

test('report keys are unique across calls and cannot be replayed from another request', async () => {
  const psd = textDocument()
  const { calls, engine } = engineFor((options) => ({ ...picture(options.text.window.width, options.text.window.height),
    text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) }))
  const renderer = psdRenderer(psd, engine)
  await renderer.render(target(psd, groupYaml))
  await renderer.render(target(psd, groupYaml))
  const keys = calls.flatMap((c) => c.options.text.candidates.map((x) => x.key))
  assert.equal(new Set(keys).size, keys.length)
  assert.equal(calls.length, 2)
  const first = calls[0].options.text
  const locations = new Map(first.candidates.map((c) => [c.key, { inside: [], layer: { indices: [1, 3] } }]))
  assert.deepEqual(
    inspectTextReport({ reported: calls[1].options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })), state: 'success' }, first, locations).map((c) => c.code),
    ['TEXT_EVIDENCE_INVALID'],
  )
})


test('implicit embedded text uses via and keeps two placements as separate diagnostics', async () => {
  const psd = embeddedTextPsd()
  let captured
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      captured = options
      throw Object.assign(new Error('blocked'), {
        code: 'TEXT_BLOCKED',
        text: options.text.candidates.map((c) => ({
          key: c.key, state: 'redrawn', complete: true,
          fonts: [{ state: 'missing', requested: 'Face-B' }],
        })),
      })
    },
  })
  const result = await createPipeline('id: t\noutputs: [{id: one, name: Panel, with: document, file: p.png}]').run(psd, { renderer })
  assert.equal(result.status, 'failed')
  assert.deepEqual(captured.text.candidates.map((c) => c.via.map((v) => v.name)), [['Third']])
  assert.deepEqual(captured.text.candidates.map((c) => c.source.name), ['InnerText'])
  assert.equal(captured.text.candidates.length, 1, 'only the selected placement path exposes embedded text')
  assert.deepEqual(codes(result), [['TEXT_FONT_MISSING', 'one', '203']])
  assert.deepEqual(result.diagnostics[0].text.inside, [{ indices: [0, 0], id: 204 }])
  assert.deepEqual(result.artifacts, [])
})

test('two admitted placements of one file produce two distinct inner-text keys', async () => {
  const psd = embeddedTextPsd()
  psd.children.push({
    id: 205,
    name: 'Both',
    children: [
      psd.children.find((l) => l.name === 'First'),
      psd.children.find((l) => l.name === 'Second'),
    ],
  })
  psd.children = psd.children.filter((l) => l.id !== 201 && l.id !== 202)
  let captured
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      captured = options
      throw Object.assign(new Error('blocked'), {
        code: 'TEXT_BLOCKED',
        text: options.text.candidates.map((c) => ({
          key: c.key, state: 'redrawn', complete: true,
          fonts: [{ state: 'missing', requested: 'Face-B' }],
        })),
      })
    },
  })
  const result = await createPipeline('id: t\noutputs: [{id: both, name: Both, with: document, file: b.png}]').run(psd, { renderer })
  assert.equal(result.status, 'failed')
  assert.equal(captured.text.candidates.length, 2)
  assert.equal(new Set(captured.text.candidates.map((c) => c.key)).size, 2)
  assert.equal(captured.text.candidates[0].source, captured.text.candidates[1].source, 'shared inner text object')
  assert.deepEqual(captured.text.candidates.map((c) => c.via.map((v) => v.name)), [['First'], ['Second']])
  assert.deepEqual(codes(result), [
    ['TEXT_FONT_MISSING', 'both', '205'], ['TEXT_FONT_MISSING', 'both', '205'],
  ])
  assert.deepEqual(result.diagnostics.map((d) => d.text.inside[0].indices), [[0, 1], [0, 0]])
  assert.deepEqual(result.artifacts, [])
})

test('bitmap-only placement has no inner text candidates and requires no font evidence', async () => {
  const psd = embeddedTextPsd({ innerText: false })
  let calls = 0
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      calls++
      assert.equal(options.text, undefined, 'no font request for a placement bitmap')
      return picture(4, 3)
    },
  })
  const result = await createPipeline(parsePipeline(placementYaml)).run(psd, { renderer })
  assert.equal(result.status, 'succeeded')
  assert.equal(calls, 2)
})

test('unknown cache source, unknown scope and unverifiable redraw split into distinct codes', async () => {
  const psd = textDocument()
  const variants = [
    [{ state: 'unknown', reason: 'cache' }, 'TEXT_EVIDENCE_UNAVAILABLE', 'unsupported'],
    [{ state: 'unknown', reason: 'scope' }, 'TEXT_EVIDENCE_UNAVAILABLE', 'unsupported'],
    [{ state: 'redrawn', complete: false, fonts: [] }, 'TEXT_FONT_UNVERIFIED', 'unsupported'],
    [{ state: 'skipped' }, null, 'succeeded'],
    [{ state: 'redrawn', complete: true, fonts: [{ state: 'exact', requested: 'Face-A', actual: 'Face-A' }] }, null, 'succeeded'],
  ]
  for (const [conclusion, code, status] of variants) {
    const renderer = psdRenderer(psd, {
      render(_input, options) {
        return {
          ...picture(options.text.window.width, options.text.window.height),
          text: [{ key: options.text.candidates[0].key, ...conclusion }],
        }
      },
    })
    const result = await createPipeline(parsePipeline(directYaml)).run(psd, { renderer })
    assert.equal(result.status, status, JSON.stringify(conclusion))
    assert.deepEqual(codes(result), code ? [[code, 'title', '11']] : [], JSON.stringify(conclusion))
    assert.equal(result.artifacts.length, code ? 0 : 1)
  }
})

test('failure and retry leave the original layer objects, tree and pixel bytes unchanged', async () => {
  const psd = textDocument()
  const before = structuredClone(psd.children.map((l) => ({ id: l.id, name: l.name, hidden: l.hidden,
    imageData: Array.from(l.imageData?.data ?? []), text: l.text?.text })))
  const { calls, engine } = engineFor((options, count) => {
    if (count === 1) throw Object.assign(new Error('blocked'), { code: 'TEXT_BLOCKED', text: [
      { key: options.text.candidates[0].key, state: 'unknown', reason: 'cache' },
    ] })
    return { ...picture(options.text.window.width, options.text.window.height),
      text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) }
  })
  const renderer = psdRenderer(psd, engine)
  const first = await createPipeline(parsePipeline(groupYaml)).run(psd, { renderer })
  assert.equal(first.status, 'unsupported')
  const second = await createPipeline(parsePipeline(groupYaml)).run(psd, { renderer })
  assert.equal(second.status, 'succeeded')
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0].options.text.candidates[0].key, calls[1].options.text.candidates[0].key)
  const after = structuredClone(psd.children.map((l) => ({ id: l.id, name: l.name, hidden: l.hidden,
    imageData: Array.from(l.imageData?.data ?? []), text: l.text?.text })))
  assert.deepEqual(after, before)
})

test('TEXT_BLOCKED with one complete missing-font report does not add missing-key diagnostics', async () => {
  const psd = textDocument()
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      throw Object.assign(new Error('blocked'), { code: 'TEXT_BLOCKED', text: [
        { key: options.text.candidates[0].key, state: 'redrawn', complete: true,
          fonts: [{ state: 'missing', requested: 'Face-B' }] },
      ] })
    },
  })
  const result = await createPipeline(parsePipeline(groupYaml)).run(psd, { renderer })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), [['TEXT_FONT_MISSING', 'group', '10']])
  assert.equal(result.diagnostics.length, 1)
})

test('cache-capable engine without font observation passes cached samples and blocks redraw', async () => {
  const psd = textDocument()
  const cached = await createPipeline(parsePipeline(groupYaml)).run(psd, {
    renderer: psdRenderer(psd, {
      render(_i, o) { return { ...picture(o.text.window.width, o.text.window.height),
        text: o.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) } },
    }),
  })
  assert.equal(cached.status, 'succeeded')
  const redraw = await createPipeline(parsePipeline(groupYaml)).run(psd, {
    renderer: psdRenderer(psd, {
      render(_i, o) { return { ...picture(o.text.window.width, o.text.window.height),
        text: o.text.candidates.map((c) => ({ key: c.key, state: 'redrawn', complete: false, fonts: [] })) } },
    }),
  })
  assert.equal(redraw.status, 'unsupported')
  assert.deepEqual(codes(redraw), [['TEXT_FONT_UNVERIFIED', 'group', '10'], ['TEXT_FONT_UNVERIFIED', 'group', '10']])
})

test('registration failure and ordinary errors keep their original classification', async () => {
  const psd = textDocument()
  const coded = (code) => Object.assign(new Error(code.toLowerCase()), { code })
  const unsupported = await createPipeline(parsePipeline(directYaml)).run(psd, {
    renderer: psdRenderer(psd, { render() { throw coded('FONT_REGISTRATION_FAILED') } }),
  })
  assert.equal(unsupported.status, 'unsupported')
  assert.deepEqual(codes(unsupported), [['UNSUPPORTED', 'title', '11']])
  const failed = await createPipeline(parsePipeline(directYaml)).run(psd, {
    renderer: psdRenderer(psd, { render() { throw new Error('engine crashed') } }),
  })
  assert.equal(failed.status, 'failed')
  assert.deepEqual(codes(failed), [['EXPORT_FAILED', 'title', '11']])
})

test('budget shared-instance: first admitted, second refused by expansion budget', async () => {
  const psd = budgetPlacementPsd()
  const core = await import('@photoshop-pipeline/core')
  const index = core.indexPsd(psd)
  const ordered = [...index.layers.values()]
  const placements = ordered.filter((item) => item.layer.placedLayer)
  assert.equal(ordered.length, 202, 'one group plus 201 placements')
  assert.equal(placements.length, 201)
  assert.equal(placements.filter((item) => item.contents).length, 200)
  const last = placements.find((item) => !item.contents)
  assert.ok(last, 'exactly one instance is refused by the real index budget')
  assert.deepEqual(last.ref, { indices: [0, 200], id: 1000 })
  assert.equal(index.files.has(FILE_ID), true)
  assert.equal(placements.filter((item) => item.contents).every((item) => item.contents === placements[0].contents), true,
    'all admitted instances share one parsed inner document')

  // Export the refused instance alone: its placement bitmap must not gain inner text.
  const lastTarget = core.planPipeline(core.parsePipeline(
    'id: t\noutputs: [{id: last, name: Instance0, with: document, file: last.png}]',
  ), psd).targets[0]
  assert.ok(lastTarget)
  const observed = []
  const renderer = psdRenderer(psd, {
    render(input, options) {
      observed.push({ input, options })
      return { ...picture(4, 3), ...(options.text ? { text: options.text.candidates.map((c) => ({ key: c.key, state: 'skipped' })) } : {}) }
    },
  })
  const pixels = await renderer.render(lastTarget)
  assert.deepEqual([pixels.width, pixels.height], [12, 8])
  assert.equal(observed.length, 1)
  assert.equal(observed[0].options.text, undefined, 'refused instance cannot obtain inner text')
  assert.deepEqual(observed[0].options.document.linkedFiles, undefined, 'no shared resource bytes forwarded')
  assert.equal(observed[0].input.name, 'Instance0')
  assert.equal(psd.children[0].children[0], last.layer, 'original placement object is untouched')
})

test('mixed group with admitted and budget-refused instances blocks before any engine call', async () => {
  const psd = budgetPlacementPsd()
  const core = await import('@photoshop-pipeline/core')
  const index = core.indexPsd(psd)
  const placements = [...index.layers.values()].filter((item) => item.layer.placedLayer)
  const refused = placements.filter((item) => !item.contents)
  assert.equal(placements.length, 201)
  assert.equal(placements.filter((item) => item.contents).length, 200)
  assert.deepEqual(refused.map((item) => item.ref), [{ indices: [0, 200], id: 1000 }],
    'final index: admitted and refused placements inside the same group')
  let calls = 0
  const renderer = psdRenderer(psd, {
    render() { calls++; return picture(12, 8) },
  })
  const result = await createPipeline('id: t\noutputs: [{id: mixed, name: Mixed, with: document, file: m.png}]').run(psd, { renderer })
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(codes(result), [['TEXT_EVIDENCE_UNAVAILABLE', 'mixed', '900']])
  assert.equal(calls, 0, 'cannot guarantee per-instance isolation: no dangerous input is forwarded')
  assert.deepEqual(result.artifacts, [])
})

test('nested PSB with a rejected resource does not leak its original bytes', async () => {
  const psd = embeddedTextPsd({ nestedRejected: true })
  const core = await import('@photoshop-pipeline/core')
  const index = core.indexPsd(psd)
  const first = [...index.layers.values()].find((item) => item.name === 'First')
  const inner = first.contents
  assert.ok(inner, 'outer instance is admitted')
  const nested = [...inner.layers.values()].find((item) => item.name === 'Nested')
  assert.ok(nested?.contents, 'nested original bytes are decodable')
  let doc = nested.contents
  let depth = 0
  let deepest
  while (doc) {
    deepest = doc
    doc = [...doc.layers.values()].find((item) => item.contents)?.contents
    depth++
  }
  assert.equal(depth, 7, 'real MAX_DEPTH chain')
  assert.ok([...deepest.layers.values()].some((item) => item.layer.placedLayer && !item.contents),
    'final inner placement contents are genuinely refused')
  let calls = 0
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      calls++
      return { ...picture(4, 3), ...(options.text ? { text: options.text.candidates.map((c) => ({ key: c.key, state: 'skipped' })) } : {}) }
    },
  })
  const target = core.planPipeline(core.parsePipeline(placementYaml), psd).targets[0]
  const result = await createPipeline(core.parsePipeline(placementYaml)).run(psd, { renderer })
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(codes(result), [['TEXT_EVIDENCE_UNAVAILABLE', 'first', '201']])
  assert.equal(calls, 0, 'original bytes containing a refused inner resource are never forwarded')
  assert.deepEqual(result.artifacts, [])
  assert.equal(psd.linkedFiles.length, 1, 'original file table is unchanged')
})

test('prepared source identity survives a style edit and rebinding; no trusted-cache guess', async () => {
  const psd = textDocument()
  const title = psd.children[0].children.find((l) => l.name === 'Title')
  const originalStyle = title.text.style
  const observed = []
  const bind = () => psdRenderer(psd, {
    render(_input, options) {
      const candidate = options.text.candidates.find((c) => c.source.name === 'Title')
      observed.push({ source: candidate?.source, style: candidate?.source?.text?.style, key: candidate?.key })
      return { ...picture(options.text.window.width, options.text.window.height),
        text: options.text.candidates.map((c) => ({ key: c.key, state: 'unknown', reason: 'cache' })) }
    },
  })
  const first = await createPipeline(parsePipeline(groupYaml)).run(psd, { renderer: bind() })
  assert.equal(first.status, 'unsupported')
  assert.equal(observed[0].source, title, 'prepared candidate points at the original layer')
  assert.equal(observed[0].style, originalStyle)
  title.text.style = { font: { name: 'Face-B' } }
  const rebound = await createPipeline(parsePipeline(groupYaml)).run(psd, { renderer: bind() })
  assert.equal(rebound.status, 'unsupported', 'untrusted cache is never assumed to hit after a style edit')
  assert.equal(observed[1].source, title, 'rebinding keeps the same original layer identity')
  assert.equal(observed[1].style, title.text.style)
  assert.notEqual(observed[0].key, observed[1].key, 'keys are never reused across calls')
  assert.deepEqual(codes(rebound), [
    ['TEXT_EVIDENCE_UNAVAILABLE', 'group', '10'], ['TEXT_EVIDENCE_UNAVAILABLE', 'group', '10'],
  ])
})

test('conflicting pixel carriers are not treated as a trusted cache hit', async () => {
  const psd = textDocument()
  const title = psd.children[0].children.find((l) => l.name === 'Title')
  title.canvas = picture(20, 10)
  title.rawData = { channels: [{ id: 0, data: new Uint8Array(20 * 10) }] }
  let calls = 0
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      calls++
      const candidate = options.text.candidates.find((c) => c.source.name === 'Title')
      assert.equal(candidate.source, title)
      assert.equal(candidate.input.canvas, title.canvas)
      return { ...picture(options.text.window.width, options.text.window.height),
        text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) }
    },
  })
  const result = await createPipeline(parsePipeline(groupYaml)).run(psd, { renderer })
  assert.equal(calls, 1, 'SDK does not probe or render a second time')
  assert.equal(result.status, 'succeeded', 'only an explicit engine report can claim a cache hit')
  assert.equal(result.artifacts.length, 1)
})

const canvasYaml = 'id: text-canvas\noutputs: [{id: canvas, name: First, with: smartObjectCanvas, file: c.png}]'

test('smart object canvas requests font evidence from the inner document', async () => {
  const psd = embeddedTextPsd()
  const { calls, engine } = engineFor((options) => ({
    ...picture(options.text.window.width, options.text.window.height),
    text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })),
  }))
  const result = await createPipeline(parsePipeline(canvasYaml)).run(psd, {
    renderer: psdRenderer(psd, engine),
  })
  assert.equal(result.status, 'succeeded')
  assert.equal(calls.length, 1, 'one engine call for the inner canvas')
  const { options } = calls[0]
  assert.deepEqual(options.text.window, { x: 0, y: 0, width: 4, height: 3 })
  assert.deepEqual(options.text.area, { x: 0, y: 0, width: 4, height: 3 })
  // The parent IndexedDocument cannot locate an inner text layer: without the
  // inner scope an RGBA-only engine would silently deliver Face-B text.
  assert.deepEqual(options.text.candidates.map((c) => c.source.name), ['InnerText'])
  assert.equal(options.text.candidates[0].via.length, 0, 'engine root is already inside the placement')
  assert.deepEqual(options.document.linkedFiles, undefined, 'no unadmitted outer resources')
})

test('smart object canvas block locates the inner text via the original placement', async () => {
  const psd = embeddedTextPsd()
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      throw Object.assign(new Error('blocked'), {
        code: 'TEXT_BLOCKED',
        text: options.text.candidates.map((c) => ({
          key: c.key, state: 'redrawn', complete: true,
          fonts: [{ state: 'missing', requested: 'Face-B' }],
        })),
      })
    },
  })
  const result = await createPipeline(parsePipeline(canvasYaml)).run(psd, { renderer })
  assert.equal(result.status, 'failed')
  assert.deepEqual(codes(result), [['TEXT_FONT_MISSING', 'canvas', '201']])
  assert.deepEqual(result.diagnostics[0].text.inside, [{ indices: [2], id: 201 }])
  assert.deepEqual(result.diagnostics[0].text.layer, { indices: [0], id: 40 })
  assert.deepEqual(result.artifacts, [])
})

test('embedded text diagnostic carries the placement ref once, not an empty array', async () => {
  const psd = embeddedTextPsd()
  const t = target(psd, 'id: t\noutputs: [{id: one, name: First, with: bounds, file: f.png}]')
  const renderer = psdRenderer(psd, {
    render(_input, options) {
      assert.deepEqual(options.document.linkedFiles?.map((f) => f.id), [embeddedTextFileId],
        'the admitted inner.psb stays reachable for this prepared placement')
      throw Object.assign(new Error('blocked'), {
        code: 'TEXT_BLOCKED',
        text: options.text.candidates.map((c) => ({
          key: c.key, state: 'redrawn', complete: true,
          fonts: [{ state: 'missing', requested: 'Face-B' }],
        })),
      })
    },
  })
  await assert.rejects(renderer.render(t), (error) => {
    assert.deepEqual(error.diagnostics[0].text.inside, [{ indices: [2], id: 201 }])
    return true
  })
})

test('with: document uses a covering window group instead of old 2x2 bounds', async () => {
  const psd = { width: 12, height: 8, children: [
    textLayer(201, 'Tiny', { left: 2, top: 1, right: 4, bottom: 3 }),
    textLayer(202, 'Sibling', { left: 6, top: 1, right: 8, bottom: 3 }),
  ] }
  const yaml = 'id: t\noutputs: [{id: one, name: Tiny, with: document, file: a.png}]'
  const { calls, engine } = engineFor((_options, count) => {
    // A crop:bounds engine always answers with the rectangle of the target it
    // actually received: 2x2 for the old leaf, 12x8 for the covering group.
    const width = count === 1 ? 12 : 2
    return { ...picture(width, 8) }
  })
  const renderer = psdRenderer(psd, {
    render(input, options) {
      calls.push({ input, options })
      const width = input.right - input.left
      const height = input.bottom - input.top
      return { ...picture(width, height),
        ...(options.text ? { text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })) } : {}) }
    },
  })
  const result = await createPipeline(parsePipeline(yaml)).run(psd, { renderer })
  assert.equal(result.status, 'succeeded')
  assert.equal(calls.length, 1, 'a single render, no probing')
  assert.equal(calls[0].input.name, 'Window', 'the engine receives the actual covering target')
  assert.deepEqual(calls[0].options.text.window, { x: 0, y: 0, width: 12, height: 8 })
  assert.deepEqual([calls[0].input.right - calls[0].input.left, calls[0].input.bottom - calls[0].input.top], [12, 8])
  assert.deepEqual(calls[0].options.document.children.map((c) => c.name), ['Window'], 'no original siblings in the owner')
  assert.deepEqual(calls[0].options.document.children[0].children.map((c) => c.name), ['Tiny'],
    'the Window subtree contains only the selected layer')
  assert.deepEqual(calls[0].options.text.candidates.map((c) => c.input.name), ['Tiny'])
  assert.deepEqual(result.artifacts.map((a) => a.name), ['a.png'])
})

test('copied effects target keeps the original text identity and filtered owner', async () => {
  const psd = { width: 12, height: 8, children: [
    textLayer(203, 'Effected', { left: 2, top: 1, right: 4, bottom: 3 }, { effects: { dropShadow: {} } }),
    textLayer(204, 'Sibling', { left: 6, top: 1, right: 8, bottom: 3 }),
  ] }
  const yaml = 'id: t\noutputs: [{id: one, name: Effected, with: document, file: e.png}]'
  const { calls, engine } = engineFor((options) => ({
    ...picture(options.text.window.width, options.text.window.height),
    text: options.text.candidates.map((c) => ({ key: c.key, state: 'cached' })),
  }))
  const result = await createPipeline(parsePipeline(yaml)).run(psd, {
    renderer: psdRenderer(psd, engine),
  })
  assert.equal(result.status, 'succeeded')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input, calls[0].options.document, 'engine target is the filtered whole-document owner')
  assert.deepEqual(calls[0].options.document.children.map((c) => c.name), ['Effected'])
  assert.equal(calls[0].options.text.candidates[0].source, psd.children[0],
    'the copied effects leaf is mapped back to the original text layer')
})

test('unknown actual face and local fallback block redraw with locatable diagnostics', async () => {
  const psd = textDocument()
  for (const [fonts, code, status] of [
    [[{ state: 'unknown', requested: 'Face-B' }], 'TEXT_FONT_UNVERIFIED', 'unsupported'],
    [[{ state: 'exact', requested: 'Face-A', actual: 'Face-A' }, { state: 'substituted', requested: 'Face-B', actual: 'Face-C' }],
      'TEXT_FONT_SUBSTITUTED', 'failed'],
  ]) {
    const renderer = psdRenderer(psd, {
      render(_input, options) {
        throw Object.assign(new Error('blocked'), { code: 'TEXT_BLOCKED', text: [
          { key: options.text.candidates[0].key, state: 'redrawn', complete: true, fonts },
        ] })
      },
    })
    const result = await createPipeline(parsePipeline(groupYaml)).run(psd, { renderer })
    assert.equal(result.status, status, JSON.stringify(fonts))
    assert.deepEqual(codes(result), [[code, 'group', '10']])
    assert.deepEqual(result.diagnostics[0].text.layer, { indices: [1, 3], id: 11 })
    assert.deepEqual(result.artifacts, [])
  }
})
