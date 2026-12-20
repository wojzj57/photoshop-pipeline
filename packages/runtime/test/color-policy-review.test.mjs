// Group B review regressions: strict validation of the raw public color policy.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { createPipeline, createRenderer } from '../dist/index.js'
import { doc, frame, codes } from './color-evidence-fixture.mjs'

const YAML = 'id: c\noutputs: [{id: a, name: A, file: a.png}]'
const sourceDoc = () => doc({ imageResources: { iccProfile: Uint8Array.of(1, 2, 3) } })
const counting = (calls) => createRenderer({ render: (request) => {
  calls.push(request)
  return { ...frame(request.area.width, request.area.height), colorEvidence: { state: 'converted', output: 'srgb' } }
} })

const rejected = async (color, label) => {
  const calls = []
  const result = await createPipeline(YAML).run(sourceDoc(), { renderer: counting(calls), color })
  assert.equal(result.status, 'rejected', label + ' ' + JSON.stringify(result.diagnostics))
  assert.deepEqual(codes(result), [['INVALID_COLOR_POLICY', 'error']], label)
  assert.deepEqual(result.artifacts, [], label + ' zero products')
  assert.deepEqual(result.colors, [], label + ' zero color records')
  assert.equal(calls.length, 0, label + ' zero renders')
  assert.equal('colorSource' in result.targets[0], false, label + ' no color source collected')
  return result
}

test('an extra field on the raw policy cannot sneak through extracted known fields', async () => {
  await rejected({ mode: 'report', extra: 1 }, 'extra field')
  await rejected({ mode: 'strict', extra: 1 }, 'extra field strict')
  await rejected({ mode: 'report', untagged: 'assume-srgb', extra: 1 }, 'extra field with switch')
})

test('raw policy structure is validated before values are fixed: prototypes, getters and throws', async () => {
  // Inherited fields are not own contract fields.
  const inherited = Object.create({ extra: 1 })
  inherited.mode = 'report'
  await rejected(inherited, 'inherited extra field')
  const inheritedMode = Object.create({ mode: 'report' })
  await rejected(inheritedMode, 'inherited mode')

  // A hostile getter must be read at most once, and its value fixed from then on.
  let reads = 0
  const getter = { get mode() { reads++; return 'report' } }
  const calls = []
  const result = await createPipeline(YAML).run(sourceDoc(), { renderer: counting(calls), color: getter })
  assert.equal(reads, 1, 'single read of the raw policy field')
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.deepEqual(result.colors, [{ targetIndex: 0, evidence: { state: 'converted', output: 'srgb' }, decision: 'srgb' }])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].color, { target: 'srgb' })

  // A throwing getter must become a rejection, not escape as an exception.
  const hostile = { get mode() { throw new Error('hostile getter') } }
  await rejected(hostile, 'throwing getter')
  const badUntagged = { mode: 'report', get untagged() { throw new Error('hostile switch') } }
  await rejected(badUntagged, 'throwing untagged getter')
  // Symbol-keyed extras cannot be enumerated with Object.keys.
  const symbol = { mode: 'report', [Symbol('extra')]: 1 }
  await rejected(symbol, 'symbol extra field')
})

test('invalid policy never reaches plan colorSource or script validation', async () => {
  let scripts = 0
  const scriptYaml = 'id: c\nscript: ./hook.mjs\noutputs: [{id: a, name: A, file: a.png}]'
  const result = await createPipeline(scriptYaml, { scripts: { './hook.mjs': { validate: () => { scripts++; return [] } } } })
    .run(sourceDoc(), { renderer: counting([]), color: { mode: 'report', extra: 1 } })
  assert.equal(result.status, 'rejected')
  assert.equal(scripts, 0, 'script validation is not reached')
  assert.deepEqual(codes(result), [['INVALID_COLOR_POLICY', 'error']])
  assert.deepEqual(result.colors, [])
})

test('a cross-realm plain-object policy is accepted through the public run', async () => {
  // Node vm supplies another realm's ordinary object literal. Only the policy
  // option is cross-realm: the renderer, Psd and pipeline are all local.
  for (const [label, expression, expected] of [
    ['vm strict', '({ mode: "strict" })', { target: 'srgb' }],
    ['vm report with switch', '({ mode: "report", untagged: "assume-srgb" })', { target: 'srgb' }],
  ]) {
    const color = vm.runInNewContext(expression)
    assert.equal(Object.getPrototypeOf(color) === Object.prototype, false, label + ' really is cross-realm')
    const calls = []
    const result = await createPipeline(YAML).run(sourceDoc(), {
      renderer: counting(calls), color,
    })
    assert.equal(result.status, 'succeeded', label + ' ' + JSON.stringify(result.diagnostics))
    assert.deepEqual(codes(result), [], label)
    assert.deepEqual(result.colors, [
      { targetIndex: 0, evidence: { state: 'converted', output: 'srgb' }, decision: 'srgb' },
    ], label)
    assert.equal(calls.length, 1, label)
    assert.deepEqual(calls[0].color, expected, label)
    assert.deepEqual(result.artifacts.map((a) => a.name), ['a.png'], label)
  }
})

test('cross-realm policies still reject unknown, inherited and hostile fields', async () => {
  // A vm plain object must not weaken any existing rejection, and a getter in
  // that realm is still read exactly once with exception protection.
  for (const [label, expression] of [
    ['vm extra field', '({ mode: "strict", extra: 1 })'],
    ['vm inherited mode', 'Object.create({ mode: "strict" })'],
    ['vm inherited extra', 'Object.assign(Object.create({ extra: 1 }), { mode: "strict" })'],
    ['vm class instance', 'Object.assign(new (class X {}), { mode: "strict" })'],
    ['vm throwing getter', '({ get mode() { throw new Error("hostile") } })'],
    ['vm symbol extra', '({ mode: "strict", [Symbol("extra")]: 1 })'],
  ]) {
    const color = vm.runInNewContext(expression)
    await rejected(color, label)
  }
  let reads = 0
  const getterContext = vm.createContext({ report: () => { reads++; return 'strict' } })
  const getter = vm.runInContext('({ get mode() { return report() } })', getterContext)
  const calls = []
  const result = await createPipeline(YAML).run(sourceDoc(), { renderer: counting(calls), color: getter })
  assert.equal(reads, 1, 'cross-realm getter is read once')
  assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].color, { target: 'srgb' })
})

/** Copy the standard prototype's descriptors into a fresh null-parent object,
 * optionally renaming one key. Descriptor kinds and count stay identical. */
const copiedPrototype = (rename = {}) => {
  const forged = Object.create(null)
  const overrides = Object.assign(Object.create(null), rename)
  for (const key of Reflect.ownKeys(Object.prototype)) {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, key)
    const name = typeof key === 'string' ? (overrides[key] ?? key) : key
    Object.defineProperty(forged, name, descriptor)
  }
  return forged
}

test('review #3: a prototype with the same descriptor count and kinds is not a real Object prototype', async () => {
  const forged = copiedPrototype({ valueOf: 'extra' })
  assert.equal(Reflect.ownKeys(forged).length, Reflect.ownKeys(Object.prototype).length,
    'negative control really has the standard number of keys')
  assert.equal(Object.getPrototypeOf(forged), null, 'negative control has no parent prototype')
  // The forged prototype also carries a `constructor` pointing at the real
  // Object, so neither descriptor shape nor a name can stand in for the real
  // realm relationship.
  assert.equal(Object.getOwnPropertyDescriptor(forged, 'constructor')?.value, Object)
  const color = Object.assign(Object.create(forged), { mode: 'strict' })
  await rejected(color, 'equal-count renamed prototype')
  await rejected(Object.assign(Object.create(copiedPrototype()), { mode: 'strict' }),
    'exact-copy but caller-owned prototype')

  // An equal-count replacement with the standard key names but a forged
  // constructor relationship must also be refused.
  const fakeConstructor = copiedPrototype()
  Object.defineProperty(fakeConstructor, 'constructor', {
    value: function Object() {},
    writable: true, enumerable: false, configurable: true,
  })
  await rejected(Object.assign(Object.create(fakeConstructor), { mode: 'strict' }),
    'same-name forged constructor')

  // Real cross-realm and null-prototype policies remain valid positive controls.
  const crossRealm = vm.runInNewContext('({ mode: "strict" })')
  assert.equal(Object.getPrototypeOf(crossRealm) === Object.prototype, false)
  const calls = []
  const accepted = await createPipeline(YAML).run(sourceDoc(), {
    renderer: counting(calls), color: crossRealm,
  })
  assert.equal(accepted.status, 'succeeded', JSON.stringify(accepted.diagnostics))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].color, { target: 'srgb' })
  const nullProto = Object.assign(Object.create(null), { mode: 'strict' })
  const nullCalls = []
  const nullResult = await createPipeline(YAML).run(sourceDoc(), {
    renderer: counting(nullCalls), color: nullProto,
  })
  assert.equal(nullResult.status, 'succeeded', JSON.stringify(nullResult.diagnostics))
  assert.equal(nullCalls.length, 1)
})

test('review #3: prototype validation never reads or calls an untrusted getter', async () => {
  // A forged prototype can put a hostile getter on a standard-named key; the
  // prototype check must use descriptors only, never invoke it.
  const forged = copiedPrototype()
  let reads = 0
  Object.defineProperty(forged, 'valueOf', {
    get() { reads++; throw new Error('hostile prototype getter') },
    enumerable: false, configurable: true,
  })
  await rejected(Object.assign(Object.create(forged), { mode: 'strict' }), 'hostile prototype getter')
  assert.equal(reads, 0, 'untrusted prototype getter is never called')
})

test('review #4: a self-associated forgery is not the native Object prototype', async () => {
  // Copy every standard descriptor, replace `constructor` with an ordinary
  // function F whose own `prototype` points back at the forged object; `new F()`
  // then inherits exactly that look-alike prototype with only own mode:'strict'.
  const forged = copiedPrototype()
  function F() {}
  Object.defineProperty(forged, 'constructor', {
    value: F, writable: true, enumerable: false, configurable: true,
  })
  F.prototype = forged
  const color = new F()
  color.mode = 'strict'
  assert.equal(Object.getPrototypeOf(color), forged, 'negative control really inherits the forgery')
  assert.equal(forged.constructor.prototype, forged, 'forgery is self-associated')
  await rejected(color, 'self-associated forged constructor')

  // Real cross-realm and null-prototype policies stay valid.
  const crossRealm = vm.runInNewContext('({ mode: "strict" })')
  assert.equal(Object.getPrototypeOf(crossRealm) === Object.prototype, false)
  const calls = []
  const accepted = await createPipeline(YAML).run(sourceDoc(), {
    renderer: counting(calls), color: crossRealm,
  })
  assert.equal(accepted.status, 'succeeded', JSON.stringify(accepted.diagnostics))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].color, { target: 'srgb' })
  const nullProto = Object.assign(Object.create(null), { mode: 'strict' })
  const nullCalls = []
  const nullResult = await createPipeline(YAML).run(sourceDoc(), {
    renderer: counting(nullCalls), color: nullProto,
  })
  assert.equal(nullResult.status, 'succeeded', JSON.stringify(nullResult.diagnostics))
  assert.equal(nullCalls.length, 1)
})

test('review #4: hostile constructor accessors cannot escape prototype validation', async () => {
  // A callable Proxy can throw when `prototype` is read; a function with a
  // custom `prototype` accessor can do the same. Full prototype validation must
  // stay inside exception protection and use own descriptors only.
  const forged = copiedPrototype()
  let reads = 0
  const hostile = new Proxy(function () {}, {
    get(target, key) {
      if (key === 'prototype') { reads++; throw new Error('hostile prototype') }
      return Reflect.get(target, key)
    },
  })
  Object.defineProperty(forged, 'constructor', {
    value: hostile, writable: true, enumerable: false, configurable: true,
  })
  const color = Object.assign(Object.create(forged), { mode: 'strict' })
  await rejected(color, 'proxy constructor with throwing prototype')
  assert.equal(reads, 0, 'untrusted constructor accessor is never called')

  // An ordinary function's `prototype` is non-configurable; a callable Proxy
  // with a throwing `prototype` accessor is the constructor equivalent. Use a
  // second accessor variant on getOwnPropertyNames so no untrusted trap runs.
  const accessorPrototype = copiedPrototype()
  const Ctor = new Proxy(function () {}, {
    get(target, key) {
      if (key === 'prototype') { reads++; throw new Error('hostile prototype') }
      return Reflect.get(target, key)
    },
  })
  Object.defineProperty(accessorPrototype, 'constructor', {
    value: Ctor, writable: true, enumerable: false, configurable: true,
  })
  await rejected(Object.assign(Object.create(accessorPrototype), { mode: 'strict' }),
    'proxy with throwing prototype accessor')
  assert.equal(reads, 0, 'custom prototype accessor is never called')
})

test('review #5: freezing a realm Object or Object.prototype does not invalidate its plain objects', async () => {
  // `Object.freeze(Object)` flips writable/configurable flags on the realm's
  // native static methods without changing which realm it is. A legal ordinary
  // object from that realm must still be accepted. Only the policy option is
  // cross-realm; the renderer, Psd and pipeline are all local.
  for (const [label, expression] of [
    ['frozen Object', 'Object.freeze(Object); ({mode:"strict"})'],
    ['frozen Object.prototype', 'Object.freeze(Object.prototype); ({mode:"strict"})'],
    ['both frozen', 'Object.freeze(Object); Object.freeze(Object.prototype); ({mode:"strict", untagged:"assume-srgb"})'],
  ]) {
    const color = vm.runInNewContext(expression)
    assert.equal(Object.getPrototypeOf(color) === Object.prototype, false, label + ' really is cross-realm')
    const calls = []
    const result = await createPipeline(YAML).run(sourceDoc(), {
      renderer: counting(calls), color,
    })
    assert.equal(result.status, 'succeeded', label + ' ' + JSON.stringify(result.diagnostics))
    assert.deepEqual(codes(result), [], label)
    assert.deepEqual(result.colors, [
      { targetIndex: 0, evidence: { state: 'converted', output: 'srgb' }, decision: 'srgb' },
    ], label)
    assert.equal(calls.length, 1, label)
    assert.deepEqual(calls[0].color, { target: 'srgb' }, label)
    assert.deepEqual(result.artifacts.map((a) => a.name), ['a.png'], label)
  }
})

test('mutating the raw policy during an async render cannot change the fixed values', async () => {
  const color = { mode: 'strict' }
  const pending = createRenderer({ render: async (request) => {
    await Promise.resolve()
    return frame(request.area.width, request.area.height)
  } })
  const run = createPipeline(YAML).run(sourceDoc(), { renderer: pending, color })
  color.extra = 1
  color.mode = 'report'
  color.untagged = 'assume-srgb'
  const result = await run
  assert.equal(result.status, 'rejected', JSON.stringify(result.diagnostics))
  assert.deepEqual(codes(result), [['COLOR_UNCONFIRMED', 'error']])
  assert.deepEqual(result.colors, [{ targetIndex: 0, evidence: { state: 'unknown', reason: 'missing-evidence' }, decision: 'blocked' }])
  assert.deepEqual(result.artifacts, [])
})
