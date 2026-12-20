import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePipeline, planPipeline } from '../dist/index.js'

const output = { id: 'btn', name: 'Btn_R', file: 'buttons/{name}.png' }
const parse = (item, extra = {}) => parsePipeline(JSON.stringify({ id: 'test', outputs: [item], ...extra }))

test('one YAML document becomes one pipeline, including checks-only pipelines', () => {
  assert.deepEqual(parsePipeline('id: qc\nrules: {canvas: {width: 128}}').outputs, [])
  assert.throws(() => parsePipeline('id: a\nid: b\nrules: {canvas: {height: 32}}'), /unique/i)
  assert.throws(() => parsePipeline('id: a\n---\nid: b'), /multiple documents/i)
  assert.throws(() => parsePipeline('id: a'), /checks or outputs/)
  assert.throws(() => parse(output, { version: 2 }))
  assert.throws(() => parse(output, { outputs: [output, output] }), /Duplicate output id/)
})

test('requires explicit selectors, well-formed paths, known fields and a single file strategy', () => {
  for (const invalid of [
    { name: undefined },
    { path: 'Group/Btn_R' },
    { name: undefined, path: 'Group//Btn_R' },
    { type: 'bad-type' },
    { with: { name: 'a', path: 'b' } },
    { visble: false },
    { inside: [] },
    { with: { x: 1, y: 1, width: 0, height: 10 } },
    { file: 'xxx.psd' },
    { variants: [{ file: 'v.jpg' }] },
    { required: 'false' },
  ])
    assert.throws(() => parse({ ...output, ...invalid }))
})

test('only business scripts can be loaded from local relative mjs files', () => {
  assert.equal(parse(output, { script: './hooks/rules.mjs' }).script, './hooks/rules.mjs')
  for (const script of [
    './../rules.mjs',
    'C:/test.mjs',
    '/test.mjs',
    'https://a/b.mjs',
    './test.js',
    './a\\b.mjs',
  ]) {
    assert.throws(() => parse(output, { script }))
  }
  assert.throws(() => parse({ ...output, edit: [{ script: './edit.mjs' }] }))
  assert.throws(() => parse({ ...output, edit: [{ preset: 'missing' }] }), /Unknown preset/)
  assert.throws(
    () => parse({ ...output, file: undefined, variants: [{ file: 'b.png', edit: [{ preset: 'absent' }] }] }),
    /Unknown preset/,
  )
})

test('pattern syntax is checked during parsing and handles a long non-match in the browser engine', () => {
  for (const match of ['/[/', '/name/g', '/(?=test)/', '/missing-end']) {
    assert.throws(() => parse({ ...output, each: { match } }))
  }
  const pipeline = parse({ ...output, each: { match: '/^(a|aa)+$/i', exclude: '*_disabled' } })
  const child = { id: 'child', name: 'a'.repeat(1000) + '!', visible: true, type: 'image' }
  const plan = planPipeline(pipeline, {
    width: 4,
    height: 4,
    children: [{ name: 'Btn_R', children: [{ name: child.name }] }],
  })
  assert.deepEqual(plan, { targets: [], diagnostics: [] })
})
