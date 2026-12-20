// Application-owned reader initialization for the flat smartObjectCanvas path.
// Each probe runs in a fresh Node process so the ag-psd reader's global canvas
// state cannot leak between the "uninitialized" and "initialized" cases.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = new URL('../../../', import.meta.url)
const fixture = pathToFileURL(fileURLToPath(new URL('./fixture.mjs', import.meta.url))).href
const adapter = pathToFileURL(fileURLToPath(new URL('../dist/index.js', import.meta.url))).href

const program = (initialized) => `
import { readPsd, initializeCanvas } from 'ag-psd'
import { createPipeline } from '@photoshop-pipeline/runtime'
import { psdRenderer } from ${JSON.stringify(adapter)}
import { createFlatFixture } from ${JSON.stringify(fixture)}
import { decodeImage } from '@photoshop-pipeline/image'

if (${JSON.stringify(initialized)}) {
  // ag-psd requires the first argument; raw-only readers reject Canvas surfaces.
  initializeCanvas(
    () => { throw new Error('Canvas surface not provided') },
    (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
  )
}

const { bytes, yaml } = createFlatFixture()
const psd = readPsd(bytes, {
  useRawData: true,
  skipCompositeImageData: true,
  skipThumbnail: true,
})
let calls = 0
let observed
const engine = {
  async render(target, options) {
    calls++
    observed = {
      width: target.width,
      height: target.height,
      isPsd: !('name' in target),
      hasImageData: !!target.imageData,
      composite: target.imageData ? [...target.imageData.data] : null,
      crop: options.crop,
      format: options.format,
    }
    return {
      width: target.width,
      height: target.height,
      data: new Uint8ClampedArray([255, 13, 117, 255]),
    }
  },
}
const result = await createPipeline(yaml).run(psd, { renderer: psdRenderer(psd, engine) })
console.log('OUTCOME', JSON.stringify({
  status: result.status,
  codes: result.diagnostics.map((d) => d.code),
  message: result.diagnostics[0]?.message ?? null,
  artifacts: result.artifacts.length,
  calls,
  observed,
}))
if (result.artifacts.length) {
  const image = await decodeImage(result.artifacts[0].data)
  console.log('DECODED', JSON.stringify({
    name: result.artifacts[0].name,
    width: image.width,
    height: image.height,
    rgba: [...image.data],
  }))
}
`

const probe = (initialized) => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program(initialized)], {
    cwd: fileURLToPath(root),
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim().split('\n')
}

test('flat smartObjectCanvas needs an application-owned reader initialization', () => {
  const lines = probe(false)
  const outcome = JSON.parse(lines.find((line) => line.startsWith('OUTCOME ')).slice(8))
  assert.equal(outcome.status, 'unsupported')
  assert.deepEqual(outcome.codes, ['UNSUPPORTED'])
  assert.match(outcome.message, /Embedded PSD composite unavailable: Error: Canvas not initialized/)
  assert.equal(outcome.artifacts, 0)
  assert.equal(outcome.calls, 0, 'engine must not be called before the composite is decoded')
  assert.equal(outcome.observed, undefined, 'no engine observation in the failed process')
  assert.equal(lines.some((line) => line.startsWith('DECODED ')), false)
})

test('allocateImageData-only initialization makes the flat composite renderable', () => {
  const lines = probe(true)
  const outcome = JSON.parse(lines.find((line) => line.startsWith('OUTCOME ')).slice(8))
  assert.equal(outcome.status, 'succeeded')
  assert.deepEqual(outcome.codes, [])
  assert.equal(outcome.artifacts, 1)
  assert.equal(outcome.calls, 1)
  assert.deepEqual([outcome.observed.width, outcome.observed.height], [1, 1])
  assert.equal(outcome.observed.isPsd, true, 'smartObjectCanvas renders the inner document')
  assert.equal(outcome.observed.hasImageData, true)
  assert.deepEqual(outcome.observed.composite, [255, 13, 117, 255])
  assert.equal(outcome.observed.crop, 'bounds')
  assert.equal(outcome.observed.format, 'raw')
  const decoded = JSON.parse(lines.find((line) => line.startsWith('DECODED ')).slice(8))
  assert.deepEqual(decoded, {
    name: 'flat.png', width: 1, height: 1, rgba: [255, 13, 117, 255],
  })
})
