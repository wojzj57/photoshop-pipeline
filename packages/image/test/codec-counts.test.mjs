import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildCountedSdk, resolveFeatureDetectEsm, snapshot } from './codec-counts.mjs'
import { runCodecCountScenario, sourceBytes } from './codec-count-scenario.mjs'
import { exerciseDirectionalTrim, expectRect } from './trim-cross-platform.mjs'

const root = resolve(import.meta.dirname, '../../..')
const srcDir = resolve(root, 'packages/image/src')
const distBrowser = resolve(root, 'dist/browser')
const wasmBase = new URL('../dist/wasm/', import.meta.url).href

async function noTestArtifacts(label) {
  for (const dir of [srcDir, root, distBrowser]) {
    const leftovers = (await readdir(dir)).filter((name) => name.includes('codec-counts'))
    assert.deepEqual(leftovers, [], label + ' in ' + dir)
  }
}

/** Read-only snapshot of real source/dist files, used to prove tests never write there. */
async function sourceSnapshot() {
  const entries = await readdir(srcDir, { withFileTypes: true })
  const files = entries.filter((e) => e.isFile()).map((e) => e.name).sort()
  return Object.fromEntries(
    await Promise.all(files.map(async (name) => [name, await readFile(resolve(srcDir, name))])),
  )
}

async function sameSnapshot(before, label) {
  assert.deepEqual(await sourceSnapshot(), before, label)
}

/**
 * Shared sentinel initialization and cleanup for the failed-init tests: the
 * directory is registered for cleanup immediately after mkdir, and the write
 * happens inside the protected block. Both the normal and failure-injection
 * cases call this same function, so a regression in its cleanup is caught.
 */
async function withSentinel(body, { write = writeFile } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pipeline-codec-counts-sentinel-'))
  try {
    const planted = resolve(dir, '.codec-counts-png-encode.mjs')
    const marker = '// pre-existing content; must survive a failed build\n'
    await write(planted, marker)
    return await body({ dir, planted, marker })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('a test-only build counts one PNG encode per artifact, no decode, and a live decode control', async () => {
  const build = await buildCountedSdk()
  try {
    const api = await import(pathToFileURL(build.outfile).href)
    const report = await runCodecCountScenario(api, { configure: wasmBase, bytes: sourceBytes })
    assert.deepEqual(report.fluent, { encode: 1, decode: 0, width: 7, height: 6 })
    assert.deepEqual(report.run, { encode: 3, decode: 0, renders: 1, artifacts: 3 })
    assert.deepEqual(report.control, { encode: 0, decode: 1 })
    assert.equal(report.sourceUnchanged, true)
    assert.deepEqual(report.geometry, [['rb.png', 7, 6], ['all.png', 5, 5], ['padded.png', 8, 6]])
  } finally {
    await build.cleanup()
  }
})

test('two successful concurrent builds use independent outputs', async () => {
  const before = await sourceSnapshot()
  const acquired = []
  const builds = await Promise.allSettled(
    [buildCountedSdk(), buildCountedSdk()].map(async (p) => {
      const b = await p
      acquired.push(b)
      return b
    }),
  )
  try {
    assert.deepEqual(builds.map((b) => b.status), ['fulfilled', 'fulfilled'])
    assert.equal(acquired.length, 2)
    assert.notEqual(acquired[0].outfile, acquired[1].outfile)
    assert.notDeepEqual(acquired[0].bytes, acquired[1].bytes) // distinct default asset URLs
    for (const build of acquired) {
      const api = await import(pathToFileURL(build.outfile).href)
      const report = await runCodecCountScenario(api, { configure: wasmBase, bytes: sourceBytes })
      assert.deepEqual(report.run, { encode: 3, decode: 0, renders: 1, artifacts: 3 })
      assert.deepEqual(report.control, { encode: 0, decode: 1 })
    }
    await noTestArtifacts('concurrent build residue')
    await sameSnapshot(before, 'source files unchanged after concurrent builds')
  } finally {
    await Promise.all(acquired.map((b) => b.cleanup()))
  }
})

test('a failing concurrent build leaves no stranded temp resource', async () => {
  const before = await sourceSnapshot()
  // Register each successful build as soon as it resolves, so a failure in the
  // other one cannot strand a temporary directory.
  const acquired = []
  const builds = await Promise.allSettled(
    [buildCountedSdk(), buildCountedSdk({ failDuringInit: true })].map(async (p) => {
      const b = await p
      acquired.push(b)
      return b
    }),
  )
  try {
    assert.equal(builds[0].status, 'fulfilled')
    assert.equal(builds[1].status, 'rejected')
    assert.equal(acquired.length, 1)
    const [build] = acquired
    assert.notEqual(build.outfile, '') // isolated temp output
    const api = await import(pathToFileURL(build.outfile).href)
    const report = await runCodecCountScenario(api, { configure: wasmBase, bytes: sourceBytes })
    assert.deepEqual(report.run, { encode: 3, decode: 0, renders: 1, artifacts: 3 })
    assert.deepEqual(report.control, { encode: 0, decode: 1 })
    await noTestArtifacts('concurrent build residue')
    await sameSnapshot(before, 'source files unchanged after concurrent builds')
  } finally {
    await Promise.all(acquired.map((b) => b.cleanup()))
  }
})

test('a failed initialization leaves a temp-dir sentinel intact and no src/dist residue', async () => {
  const before = await sourceSnapshot()
  // The sentinel lives in an isolated test-owned temp directory, never in the
  // real src directory; the test only reads real src/dist before and after.
  await withSentinel(async ({ planted, marker }) => {
    await assert.rejects(() => buildCountedSdk({ platform: 'browser', failDuringInit: true }))
    assert.equal(await readFile(planted, 'utf8'), marker, 'pre-existing temp sentinel unchanged')
    await noTestArtifacts('failed init residue')
    await sameSnapshot(before, 'source files unchanged after failed init')
  })
})

test('the official browser bundle accepts directional trim (not only the counted build)', async () => {
  const api = await import(pathToFileURL(resolve(root, 'dist/browser/pipeline.mjs')).href)
  api.configureImageCodecs({ wasmBaseUrl: pathToFileURL(resolve(root, 'packages/image/dist/wasm/')).href })
  const report = await exerciseDirectionalTrim(api)
  assert.deepEqual(report.raw, [7, 6])
  assert.deepEqual(report.yaml, [['title.png', 7, 6]])
  assert.deepEqual(report.geometry, [
    ['rb.png', 7, 6, 'image/png'],
    ['all.png', 5, 5, 'image/png'],
    ['padded.png', 8, 6, 'image/png'],
    ['rb.jpg', 7, 6, 'image/jpeg'],
    ['rb.webp', 7, 6, 'image/webp'],
  ])
  assert.equal(report.renders, 2)
})

test('a later variant failure follows an already-encoded first branch', async () => {
  const build = await buildCountedSdk()
  try {
    const api = await import(pathToFileURL(build.outfile).href)
    api.configureImageCodecs({ wasmBaseUrl: new URL('../dist/wasm/', import.meta.url).href })
    const source = { width: 10, height: 8, data: new Uint8ClampedArray(10 * 8 * 4) }
    source.data.set([1, 2, 3, 255], (1 * 10 + 6) * 4)
    source.data.set([4, 5, 6, 255], (5 * 10 + 3) * 4)
    source.data.set([7, 8, 9, 255], (2 * 10 + 2) * 4)
    const psd = { width: 10, height: 8, children: [{ id: 1, name: 'A', left: 2, top: 2, right: 7, bottom: 6 }] }
    let renders = 0
    const renderer = api.createRenderer({
      render() {
        renders++
        return { width: 10, height: 8, data: new Uint8ClampedArray(source.data) }
      },
    })
    // snapshot() returns zero-valued counters before the bundle's first codec
    // call, so this case also works when run alone with --test-name-pattern.
    const before = snapshot()
    const result = await api
      .createPipeline({
        id: 'failing',
        outputs: [
          {
            id: 'art',
            name: 'A',
            with: 'document',
            variants: [
              { file: 'ok.png', edit: [{ trim: { right: true, bottom: true } }] },
              { file: 'bad/{part}.png', edit: [{ trim: { right: true, bottom: true } }, { split: { columns: 8 } }] },
            ],
          },
        ],
      })
      .run(psd, { renderer })
    const counts = snapshot()
    assert.equal(result.status, 'failed')
    assert.equal(result.diagnostics[0].code, 'EXPORT_FAILED')
    assert.equal(result.diagnostics[0].outputId, 'art')
    assert.equal(renders, 1)
    assert.deepEqual(result.artifacts, [])
    assert.equal(counts.encode - before.encode, 1, 'first branch was encoded')
    assert.equal(counts.decode - before.decode, 0)
    assert.deepEqual(counts.inputs.slice(before.inputs.length), [[7, 6]])
  } finally {
    await build.cleanup()
  }
})

test('byte input to a fluent trim decodes exactly once and encodes once', async () => {
  const build = await buildCountedSdk()
  try {
    const api = await import(pathToFileURL(build.outfile).href)
    api.configureImageCodecs({ wasmBaseUrl: new URL('../dist/wasm/', import.meta.url).href })
    const source = { width: 10, height: 8, data: new Uint8ClampedArray(sourceBytes()) }
    // Warm the encoder outside the measured interval; input bytes are real PNG.
    const input = await api.encodeImage(source, 'png')
    const c = globalThis.__pngCodecCounts
    const before = { encode: c.encode, decode: c.decode, outputs: c.outputs.length }
    const bytes = await api.image(input).trim({ right: true, bottom: true }).png()
    const delta = {
      encode: c.encode - before.encode,
      decode: c.decode - before.decode,
      outputs: c.outputs.slice(before.outputs),
    }
    assert.deepEqual(delta, { encode: 1, decode: 1, outputs: [[10, 8]] })
    const r = await api.decodeImage(bytes)
    assert.deepEqual([r.width, r.height], [7, 6])
    assert.deepEqual([...r.data], expectRect(0, 0, 7, 6))
  } finally {
    await build.cleanup()
  }
})

test('the shared resolver finds the WebP peer in an alternate node_modules layout', async () => {
  // Simulate a custom virtualStoreDir without touching this workspace's install:
  // copy only the two relevant package folders into a temp store, then call the
  // exact helper used by buildCountedSdk for both encoder locations.
  const { createRequire } = await import('node:module')
  const { cp, readFile } = await import('node:fs/promises')
  const { dirname, relative } = await import('node:path')
  const requireImage = createRequire(resolve(root, 'packages/image/package.json'))
  const encoder = requireImage.resolve('@jsquash/webp/encode.js')
  const esm = resolveFeatureDetectEsm(encoder)
  // Ownership is checked against the peer package directory resolved from the
  // encoder itself, so a custom virtualStoreDir outside root/node_modules works.
  const peerRoot = dirname(createRequire(encoder).resolve('wasm-feature-detect/package.json'))
  const peerEsm = relative(peerRoot, esm).replace(/\\/g, '/')
  assert.ok(!peerEsm.startsWith('..') && !peerEsm.includes('/..'), 'default ESM belongs to its peer package')
  assert.equal(peerEsm, 'dist/esm/index.js', 'ESM entry inside the peer package')
  const original = await readFile(esm)
  const store = await mkdtemp(join(tmpdir(), 'pipeline-custom-store-'))
  try {
    const webpDir = resolve(store, 'store/@jsquash+webp@1.5.0/node_modules/@jsquash/webp')
    const featureDir = resolve(store, 'store/@jsquash+webp@1.5.0/node_modules/wasm-feature-detect')
    await cp(dirname(encoder), webpDir, { recursive: true })
    // Package root is three levels up from dist/esm/index.js.
    await cp(resolve(esm, '../../..'), featureDir, { recursive: true })
    const localEncoder = resolve(webpDir, 'encode.js')
    const localEsm = resolveFeatureDetectEsm(localEncoder)
    const localPeerRoot = dirname(createRequire(localEncoder).resolve('wasm-feature-detect/package.json'))
    const localPeerEsm = relative(localPeerRoot, localEsm).replace(/\\/g, '/')
    assert.ok(localPeerRoot.startsWith(store), 'alternate peer resolved inside the temp store')
    assert.ok(!localPeerEsm.startsWith('..') && !localPeerEsm.includes('/..'), 'alternate ESM belongs to its peer')
    assert.equal(localPeerEsm, peerEsm, 'both layouts use the same package-relative ESM entry')
    assert.deepEqual(await readFile(localEsm), original)
    assert.notEqual(localEsm, esm)
  } finally {
    await rm(store, { recursive: true, force: true })
  }
})

test('browser harness cleanup covers WASM-read and listen failures in an isolated temp root', async () => {
  const { spawnSync } = await import('node:child_process')
  const tempRoot = await mkdtemp(join(tmpdir(), 'pipeline-cleanup-check-'))
  try {
    // A directory owned by another concurrent instance must not be mistaken for
    // leaked state: only this test's exclusive root is inspected.
    const otherInstance = resolve(tempRoot, 'pipeline-codec-counts-other-process')
    await (await import('node:fs/promises')).mkdir(otherInstance)
    for (const key of ['PIPELINE_TEST_FAIL_WASM_READ', 'PIPELINE_TEST_FAIL_LISTEN']) {
      const r = spawnSync(process.execPath, ['scripts/test-browser.mjs'], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, [key]: '1', PIPELINE_TEST_TEMP_ROOT: tempRoot },
      })
      assert.notEqual(r.status, 0, key + ' should fail')
      assert.match(r.stderr, /Injected (WASM read|listen) failure/, key + ' error')
    }
    assert.deepEqual(
      (await readdir(tempRoot)).filter((n) => n.startsWith('pipeline-codec-counts-')),
      ['pipeline-codec-counts-other-process'],
      'only the unrelated directory remains',
    )
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('a failed sentinel write propagates the error and reclaims its temp directory', async () => {
  const failure = new Error('Injected sentinel write failure')
  let created
  await assert.rejects(
    () =>
      withSentinel(
        () => { throw new Error('body must not run after a failed write') },
        {
          write: async (planted) => {
            created = resolve(planted, '..')
            throw failure
          },
        },
      ),
    failure,
  )
  assert.ok(created, 'shared initializer created its own directory')
  assert.ok(!(await readdir(tmpdir())).includes(created.split(/[\\/]/).at(-1)), 'temp directory reclaimed')
})
