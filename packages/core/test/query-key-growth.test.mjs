import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import vm from 'node:vm'
import { pipelineSchema, planPipeline } from '../dist/index.js'
import { densityIssues } from '@photoshop-pipeline/image/schema'
import { indexPsd, resolveLayer } from '../dist/document.js'
import { compilePattern } from '../dist/pattern.js'
import { resolveVectorRect } from '../dist/vector-frame.js'

/**
 * #3: observe the private query cache directly, without adding any public
 * debug interface. `plan.js` is ESM with only relative imports, so strip the
 * imports and run it in a fresh vm context where the cache's `Map.set` can be
 * watched. The probe records every key the real `select()` stores.
 */
async function instrumentedPlan() {
  const source = await readFile(new URL('../dist/plan.js', import.meta.url), 'utf8')
  const body = source.replace(/^import .*$/gm, '').replace(/^export /gm, '')
  const keys = []
  const instrumentedMap = class extends Map {
    set(key, value) {
      if (typeof key === 'string' && typeof value?.result === 'object' && value.result !== null)
        keys.push(key)
      return super.set(key, value)
    }
  }
  const context = vm.createContext({
    JSON, Map: instrumentedMap, WeakMap, Set, Array, Object, Number, String,
    Boolean, Math, Error, TypeError, RegExp, Symbol, Reflect, Promise,
    Uint8Array, Uint8ClampedArray, console,
    densityIssues, indexPsd, resolveLayer, compilePattern, resolveVectorRect,
  })
  vm.runInContext(body, context)
  const run = vm.runInContext('planPipeline', context)
  return {
    keys,
    plan(pipeline, psd) {
      keys.length = 0
      return run(pipeline, psd)
    },
  }
}

/** N interpolations of a marker selector with M fixed exclusion roots. */
function fixture(n, m, markerName) {
  const boundaries = Array.from({ length: m }, (_, i) => ({ name: 'Markers', ref: { indices: [i] } }))
  const psd = {
    width: n + m,
    height: 1,
    children: [
      {
        name: 'Icons',
        children: Array.from({ length: n }, (_, i) => ({
          name: 'Icon_' + i, left: i, top: 0, right: i + 1, bottom: 1,
        })),
      },
      ...Array.from({ length: m }, () => ({
        name: 'Markers', children: [{ name: 'Mark', left: 0, top: 0, right: 1, bottom: 1 }],
      })),
    ],
  }
  const pipeline = pipelineSchema.parse({
    id: 'keys',
    outputs: [
      {
        id: 'icons', name: 'Icons', each: {},
        with: { name: markerName, required: false, excludeSubtrees: boundaries },
        file: '{index}.png',
      },
      { id: 'alone', name: 'Icon_0', with: 'bounds', file: 'alone.png', onEmpty: 'export' },
    ],
  })
  return { psd, pipeline, configBytes: JSON.stringify(pipeline.outputs[0].with).length }
}

test('#3: query cache keys grow with distinct queries, not with their fixed boundary list', async () => {
  const probe = await instrumentedPlan()
  const growth = []
  for (const [n, m] of [[100, 100], [200, 200], [400, 400]]) {
    const { psd, pipeline, configBytes } = fixture(n, m, 'M_{name}')
    const plan = probe.plan(pipeline, psd)
    // The real planner still succeeds: N distinct interpolations, one independent target.
    assert.equal(plan.diagnostics.length, 0, 'no diagnostics')
    assert.equal(plan.targets.length, 1)
    assert.equal(plan.targets[0].output.id, 'alone')
    assert.equal(probe.keys.length, n + 2, 'one cached query per distinct interpolation')
    // The first key is the output's own query, which legitimately contains the
    // single fixed boundary declaration from the pipeline; the product-level
    // bug is about the N marker-query keys, one per interpolated {name}.
    const markerKeys = probe.keys.slice(1)
    growth.push({
      n,
      m,
      configBytes,
      outputKeyChars: probe.keys[0].length,
      totalKeyChars: markerKeys.reduce((sum, key) => sum + key.length, 0),
      maxKeyChars: Math.max(...markerKeys.map((key) => key.length)),
    })
  }
  // Positive control: fixed boundaries are indeed O(M) of the config and must
  // not be copied once per N query key. A product-level key store would be
  // O(N*M), i.e. quadratic in these jointly growing sizes.
  for (const g of growth) assert.ok(g.configBytes > 40 * g.m, 'boundary list really scales with M')
  assert.ok(
    growth[2].totalKeyChars < growth[0].totalKeyChars * 8,
    'total key space must stay near-linear in distinct queries: ' + JSON.stringify(growth),
  )
  assert.ok(
    growth[2].maxKeyChars < growth[0].maxKeyChars * 1.5,
    'a single key must not scale with the exclusion list: ' + JSON.stringify(growth),
  )
  // Negative control: the SAME scenario still reports a failed fixed boundary
  // once and stops every dependent frame lookup without losing other diagnostics.
  const { psd, pipeline } = fixture(200, 200, 'M_{name}')
  const failedPipeline = pipelineSchema.parse({
    id: 'keys',
    outputs: [{
      ...pipeline.outputs[0],
      with: {
        ...pipeline.outputs[0].with,
        excludeSubtrees: [...pipeline.outputs[0].with.excludeSubtrees, { name: 'Missing' }],
      },
    }, pipeline.outputs[1]],
  })
  const failed = probe.plan(failedPipeline, psd)
  assert.equal(failed.diagnostics.length, 1)
  assert.equal(failed.diagnostics[0].code, 'LAYER_NOT_FOUND')
  assert.equal(failed.diagnostics[0].selection.at, 'outputs[0].with.excludeSubtrees[200]')
  assert.equal(failed.targets.length, 1)
  assert.ok(probe.keys.length < 10, 'one fatal boundary stops repeated query resolution')
})

test('#3: one O(M) boundary serialization is legal, repeated O(N*M) serialization is not', async () => {
  const probe = await instrumentedPlan()
  const growth = []
  for (const [n, m] of [[100, 100], [200, 200], [400, 400]]) {
    const { psd, pipeline, configBytes } = fixture(n, m, 'M_{name}')
    const original = JSON.stringify
    let serializedChars = 0
    let boundarySerializations = 0
    try {
      JSON.stringify = function (...args) {
        const text = original.apply(this, args)
        if (typeof text === 'string') {
          serializedChars += text.length
          // Only serializations of the fixed boundary list itself count as
          // repeated boundary cost; index/path keys are ordinary O(1) strings.
          if (text.length > configBytes / 2) boundarySerializations++
        }
        return text
      }
      probe.plan(pipeline, psd)
    } finally {
      JSON.stringify = original
    }
    growth.push({ n, m, configBytes, serializedChars, boundarySerializations })
  }
  // A single O(M) serialization of the fixed boundary set is expected and
  // allowed. It must not be repeated once per N interpolation.
  for (const g of growth)
    assert.ok(g.boundarySerializations < 3, `boundaries serialized per query: ${JSON.stringify(growth)}`)
  for (let i = 1; i < growth.length; i++) {
    const small = growth[i - 1], big = growth[i]
    assert.ok(
      big.serializedChars / small.serializedChars < 6,
      `serialized chars grew product-like: ${JSON.stringify(growth)}`,
    )
    assert.equal(big.configBytes > small.configBytes, true)
  }
  // Negative control: the SAME config in a product-level key store would
  // serialize O(N*M) characters. Compute that exact store from the observed
  // marker keys, so the regression cannot pass by weakening the assertion.
  const { psd, pipeline } = fixture(400, 400, 'M_{name}')
  const plan = probe.plan(pipeline, psd)
  assert.equal(plan.diagnostics.length, 0)
  const boundaryText = JSON.stringify(pipeline.outputs[0].with.excludeSubtrees)
  const productStoreChars = probe.keys.slice(1).reduce((sum, key) => sum + key.length + boundaryText.length, 0)
  assert.ok(boundaryText.length > 40 * 400, 'fixed boundary list really is O(M)')
  assert.ok(
    productStoreChars > 40 * 400 * 400,
    'a product-level key store would be genuinely quadratic',
  )
})

test('#3: fixed boundary evidence is retained once across repeated queries', async () => {
  const probe = await instrumentedPlan()
  const { psd, pipeline, configBytes } = fixture(400, 400, 'M_{name}')
  const plan = probe.plan(pipeline, psd)
  assert.equal(plan.diagnostics.length, 0)
  assert.equal(probe.keys.length, 402)
  // No key stores a serialization of the 400 exclusion roots.
  for (const key of probe.keys.slice(1))
    assert.ok(key.length < configBytes / 8, `marker key repeats fixed boundaries: ${key.length} chars`)
  // Distinct interpolation results keep their own query entries.
  assert.equal(new Set(probe.keys).size, probe.keys.length, 'distinct queries stay independent')
})
