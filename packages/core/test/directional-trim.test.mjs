import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePipeline, planPipeline, pipelineSchema } from '../dist/index.js'

const output = { id: 'art', name: 'A', file: 'a.png' }
const parse = (item, extra = {}) => parsePipeline(JSON.stringify({ id: 'test', outputs: [item], ...extra }))

test('YAML accepts directional trim objects and rejects malformed selections', () => {
  const valid = [
    'trim: true',
    'trim: { right: true, bottom: true }',
    'trim: { left: true }',
    'trim: { top: true, bottom: true }',
    'trim: { bottom: true, right: true, left: true, top: true }',
  ]
  for (const step of valid) {
    const pipeline = parsePipeline(`id: a\noutputs:\n  - {id: art, name: A, file: a.png, edit: [{${step}}]}`)
    assert.equal(pipeline.outputs[0].edit.length, 1)
  }
  assert.deepEqual(
    parsePipeline('id: a\noutputs: [{id: art, name: A, file: a.png, edit: [{trim: {right: true, bottom: true}}]}]')
      .outputs[0].edit[0],
    { trim: { right: true, bottom: true } },
  )
  for (const step of [
    'trim: false',
    'trim: null',
    'trim: {}',
    'trim: { right: false }',
    'trim: { left: true, right: false }',
    'trim: { right: true, center: true }',
    'trim: { right: 1 }',
    'trim: { right: "true" }',
    'trim: true, crop: { left: 1 }',
  ]) {
    assert.throws(
      () => parsePipeline(`id: a\noutputs:\n  - {id: art, name: A, file: a.png, edit: [{${step}}]}`),
      undefined,
      step,
    )
  }
})

test('presets, variants, steps and parsed object definitions share the strict trim schema', () => {
  const pipeline = parsePipeline(
    [
      'id: a',
      'presets: {rightBottom: [{trim: {right: true, bottom: true}}]}',
      'outputs:',
      '  - id: art',
      '    name: A',
      '    edit: [{preset: rightBottom}]',
      '    variants:',
      '      - file: a.png',
      '        edit: [{trim: {left: true, top: true}}]',
    ].join('\n'),
  )
  assert.deepEqual(pipeline.presets.rightBottom, [{ trim: { right: true, bottom: true } }])
  assert.deepEqual(pipeline.outputs[0].variants[0].edit, [{ trim: { left: true, top: true } }])
  assert.throws(() => parse({ ...output, edit: [{ preset: 'bad' }] }), /Unknown preset/)
  assert.deepEqual(parse({ ...output, edit: [{ trim: { bottom: true } }] }).outputs[0].edit, [
    { trim: { bottom: true } },
  ])
  assert.equal(parsePipeline('id: a\nversion: 1\noutputs: [{id: art, name: A, file: a.png}]').version, 1)
  assert.deepEqual(parse({ ...output, edit: [{ trim: { right: true, bottom: true } }] }).outputs[0].edit, [
    { trim: { right: true, bottom: true } },
  ])
})

test('an explicitly undefined edge is rejected by the schema in objects, presets and variants', () => {
  // Direct object input through the public schema; no JSON.stringify, which
  // would drop the field, and no parsePipeline(), which takes a YAML string.
  const bad = { trim: { right: true, bottom: undefined } }
  const good = { trim: { right: true, bottom: true } }
  const out = (steps) => ({ id: 'art', name: 'A', file: 'a.png', edit: steps })
  const cases = [
    ['public edit', (step) => ({ id: 'a', outputs: [out([step])] }), ['outputs', 0, 'edit', 0]],
    ['preset', (step) => ({ id: 'a', presets: { rb: [step] }, outputs: [out([])] }), ['presets', 'rb', 0]],
    [
      'variant edit',
      (step) => ({ id: 'a', outputs: [{ ...out([]), file: undefined, variants: [{ file: 'a.png', edit: [step] }] }] }),
      ['outputs', 0, 'variants', 0, 'edit', 0],
    ],
  ]
  for (const [name, definition, issuePath] of cases) {
    const valid = pipelineSchema.safeParse(definition(good))
    assert.equal(valid.success, true, name + ' valid object')
    const invalid = pipelineSchema.safeParse(definition(bad))
    assert.equal(invalid.success, false, name + ' invalid object')
    // The rejection must come from the trim step itself, not an unrelated error.
    assert.ok(
      invalid.error.issues.some((issue) => JSON.stringify(issue.path) === JSON.stringify(issuePath)),
      name + ' issue path: ' + JSON.stringify(invalid.error.issues.map((i) => i.path)),
    )
    assert.throws(() => pipelineSchema.parse(definition(bad)), undefined, name + ' parse throws')
  }
})

test('planning does not change areas or target counts for directional trim', () => {
  const base = parse(output)
  const edited = parse({ ...output, with: 'document', edit: [{ trim: { right: true, bottom: true } }] })
  const psd = { width: 10, height: 8, children: [{ id: 1, name: 'A', left: 2, top: 2, right: 7, bottom: 6 }] }
  const plain = planPipeline(base, psd)
  const plan = planPipeline(edited, psd)
  assert.deepEqual(plan.diagnostics, [])
  assert.equal(plan.targets.length, 1)
  assert.deepEqual(plan.targets[0].area, { x: 0, y: 0, width: 10, height: 8 })
  assert.deepEqual(plain.targets[0].area, { x: 2, y: 2, width: 5, height: 4 })
  assert.deepEqual(plan.targets[0].output.edit, [{ trim: { right: true, bottom: true } }])
})
