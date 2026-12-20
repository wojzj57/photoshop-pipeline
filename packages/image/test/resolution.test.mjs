import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeImage, decodeImage } from '../dist/codecs.js'
import { pixelsPerMetre, densityIssue, densityIssues } from '../dist/schema.js'
import { writePngOptions } from '../dist/png-chunks.js'

// Independent test-side CRC-32 (bitwise, no lookup table from production code).
const testCrc = (bytes, from, to) => {
  let c = 0xffffffff
  for (let i = from; i < to; i++) {
    c ^= bytes[i]
    for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

// Independent parser: verifies every chunk boundary, CRC, ordering and pHYs field.
function parsePng(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10]
  assert.deepEqual([...bytes.subarray(0, 8)], signature)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunks = []
  let at = 8
  while (at < bytes.length) {
    assert.ok(bytes.length - at >= 12, 'truncated header')
    const length = view.getUint32(at)
    assert.ok(length <= 0x7fffffff)
    const end = at + 12 + length
    assert.ok(end <= bytes.length, 'truncated chunk')
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8))
    assert.equal(testCrc(bytes, at + 4, at + 8 + length), view.getUint32(at + 8 + length), 'CRC ' + type)
    chunks.push({ type, length, data: bytes.subarray(at + 8, at + 8 + length), at })
    at = end
  }
  assert.equal(at, bytes.length, 'no trailing bytes')
  assert.equal(chunks[0].type, 'IHDR')
  assert.equal(chunks[0].length, 13)
  assert.equal(chunks.filter((c) => c.type === 'IHDR').length, 1)
  assert.equal(chunks.at(-1).type, 'IEND')
  assert.equal(chunks.at(-1).length, 0)
  assert.equal(chunks.filter((c) => c.type === 'IEND').length, 1)
  const idat = chunks.map((c, i) => [c, i]).filter(([c]) => c.type === 'IDAT')
  assert.ok(idat.length >= 1, 'at least one IDAT')
  assert.deepEqual(idat.map(([, i]) => i), idat.map((_, k) => idat[0][1] + k), 'IDAT consecutive')
  for (const { type } of chunks) {
    if (type === 'pHYs' || type === 'PLTE' || type === 'iCCP' || type === 'sRGB' || type === 'gAMA' || type === 'cHRM')
      assert.ok(chunks.findIndex((c) => c.type === type) < idat[0][1], type + ' before IDAT')
  }
  const phys = chunks.filter((c) => c.type === 'pHYs')
  if (phys.length) {
    assert.equal(phys.length, 1)
    assert.equal(phys[0].length, 9)
    assert.equal(phys[0].data[8], 1, 'metre unit')
  }
  return { chunks, phys: phys[0] }
}

const physValue = (chunk) => {
  const view = new DataView(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength)
  return { x: view.getUint32(0), y: view.getUint32(4), unit: chunk.data[8] }
}

const raster = (extra = 3) => {
  const width = 3
  const height = 2
  const data = new Uint8ClampedArray([
    220, 12, 50, 255, 11, 60, 200, 100, 0, 0, 0, 0, 255, 100, 0, 255, 3, 4, 5, 64, 9, 9, 9, 0,
  ])
  const backing = new Uint8ClampedArray(data.length + extra * 2).fill(77)
  backing.set(data, extra)
  return { width, height, data: backing.subarray(extra, extra + data.length), expected: data }
}

test('pixelsPerMetre converts PPI, PPCM and mixed axes with independent constants', () => {
  assert.deepEqual(pixelsPerMetre({ x: { value: 72, unit: 'PPI' }, y: { value: 72, unit: 'PPI' } }), {
    x: 2835,
    y: 2835,
  })
  assert.deepEqual(pixelsPerMetre({ x: { value: 300, unit: 'PPI' }, y: { value: 300, unit: 'PPI' } }), {
    x: 11811,
    y: 11811,
  })
  assert.deepEqual(pixelsPerMetre({ x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } }), {
    x: 2835,
    y: 5669,
  })
  assert.deepEqual(pixelsPerMetre({ x: { value: 30, unit: 'PPCM' }, y: { value: 60, unit: 'PPCM' } }), {
    x: 3000,
    y: 6000,
  })
  assert.deepEqual(pixelsPerMetre({ x: { value: 72, unit: 'PPI' }, y: { value: 30, unit: 'PPCM' } }), {
    x: 2835,
    y: 3000,
  })
  // Boundaries: round-to-nearest with positive halves up, exact uint32 maximum.
  assert.deepEqual(pixelsPerMetre({ x: { value: 1.125, unit: 'PPCM' }, y: { value: 1.125, unit: 'PPCM' } }), {
    x: 113,
    y: 113,
  })
  assert.deepEqual(
    pixelsPerMetre({ x: { value: 21474836.47, unit: 'PPCM' }, y: { value: 21474836.47, unit: 'PPCM' } }),
    { x: 2147483647, y: 2147483647 },
  )
  assert.throws(() => pixelsPerMetre({ x: { value: 0.004, unit: 'PPCM' }, y: { value: 30, unit: 'PPCM' } }), RangeError)
  assert.throws(
    () => pixelsPerMetre({ x: { value: 21474836.48, unit: 'PPCM' }, y: { value: 30, unit: 'PPCM' } }),
    RangeError,
  )
  for (const value of [0, -1, NaN, Infinity, -Infinity, '300', null, undefined]) {
    assert.throws(
      () => pixelsPerMetre({ x: { value, unit: 'PPI' }, y: { value: 72, unit: 'PPI' } }),
      RangeError,
    )
    assert.throws(
      () => pixelsPerMetre({ x: { value: 72, unit: 'PPI' }, y: { value, unit: 'PPI' } }),
      RangeError,
    )
  }
  for (const unit of ['ppi', 'PX', undefined, 1]) {
    assert.throws(() => pixelsPerMetre({ x: { value: 72, unit }, y: { value: 72, unit: 'PPI' } }), RangeError)
    assert.throws(() => pixelsPerMetre({ x: { value: 72, unit: 'PPI' }, y: { value: 72, unit } }), RangeError)
  }
  assert.throws(() => pixelsPerMetre({ x: { value: 72, unit: 'PPI' } }), RangeError)
  assert.throws(() => pixelsPerMetre(null), RangeError)
  assert.throws(() => pixelsPerMetre({ x: null, y: { value: 72, unit: 'PPI' } }), RangeError)
  assert.match(densityIssue({ x: { value: 0, unit: 'PPI' }, y: { value: 72, unit: 'PPI' } }, 'resolution'), /x/)
})

test('independent encoding writes one pHYs and preserves every RGBA byte', async () => {
  const input = raster()
  const baseline = await encodeImage(input, 'png')
  const parsed = parsePng(baseline)
  assert.equal(parsed.phys, undefined, 'baseline jSquash PNG has no pHYs')
  const decoded = await decodeImage(baseline)
  assert.deepEqual([...decoded.data], [...input.expected])
  assert.deepEqual([...input.data], [...input.expected], 'input unchanged')

  const cases = [
    [{ x: { value: 72, unit: 'PPI' }, y: { value: 72, unit: 'PPI' } }, 2835, 2835],
    [{ x: { value: 300, unit: 'PPI' }, y: { value: 300, unit: 'PPI' } }, 11811, 11811],
    [{ x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } }, 2835, 5669],
    [{ x: { value: 30, unit: 'PPCM' }, y: { value: 60, unit: 'PPCM' } }, 3000, 6000],
    [{ x: { value: 72, unit: 'PPI' }, y: { value: 30, unit: 'PPCM' } }, 2835, 3000],
    [{ x: { value: 1.125, unit: 'PPCM' }, y: { value: 1.125, unit: 'PPCM' } }, 113, 113],
    [{ x: { value: 21474836.47, unit: 'PPCM' }, y: { value: 21474836.47, unit: 'PPCM' } }, 2147483647, 2147483647],
  ]
  for (const [resolution, x, y] of cases) {
    const bytes = await encodeImage(input, 'png', undefined, { resolution })
    const result = parsePng(bytes)
    assert.deepEqual(physValue(result.phys), { x, y, unit: 1 })
    assert.equal(bytes.length - baseline.length, 21, 'pHYs adds exactly 21 bytes')
    assert.deepEqual([...(await decodeImage(bytes)).data], [...input.expected])
    assert.deepEqual(result.chunks.filter((c) => c.type !== 'pHYs').map((c) => c.type), parsed.chunks.map((c) => c.type))
  }
  // PPI readback error is within 0.0127 PPI; PPCM within 0.005 PPCM.
  for (const [value, unit, ppm] of [[300, 'PPI', 11811], [72, 'PPI', 2835], [30, 'PPCM', 3000]]) {
    const readback = unit === 'PPI' ? ppm * 0.0254 : ppm / 100
    assert.ok(Math.abs(readback - value) <= (unit === 'PPI' ? 0.0127 : 0.005) + 1e-6)
  }
})

test('the encoded density is frozen before the first await', async () => {
  const input = raster()
  const shared = { x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } }
  const pending = [encodeImage(input, 'png', undefined, { resolution: shared })]
  shared.x.value = 300
  shared.y.unit = 'PPCM'
  pending.push(encodeImage(input, 'png', undefined, { resolution: shared }))
  shared.x.value = 30
  shared.y.value = 60
  const [first, second] = await Promise.all(pending)
  assert.deepEqual(physValue(parsePng(first).phys), { x: 2835, y: 5669, unit: 1 })
  assert.deepEqual(physValue(parsePng(second).phys), { x: 11811, y: 14400, unit: 1 })
  // A late illegal mutation cannot make an originally legal call fail.
  const late = { x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } }
  const accepted = encodeImage(input, 'png', undefined, { resolution: late })
  late.x.value = -1
  assert.deepEqual(physValue(parsePng(await accepted).phys), { x: 2835, y: 5669, unit: 1 })
})

test('an out-of-range density rejects with RangeError even when PNG WASM is unavailable', async () => {
  const { spawnSync } = await import('node:child_process')
  const program = `
    import { configureImageCodecs, encodeImage } from '@photoshop-pipeline/image'
    configureImageCodecs({ wasmBaseUrl: 'file:///D:/photoshop-pipeline-missing-png-wasm/' })
    const image = { width: 1, height: 1, data: new Uint8ClampedArray([1, 2, 3, 255]) }
    for (const value of [0.004, 21474836.48]) {
      try {
        await encodeImage(image, 'png', undefined, { resolution: { x: { value, unit: 'PPCM' }, y: { value: 30, unit: 'PPCM' } } })
        console.log('no error')
      } catch (error) {
        console.log(error.name, error.message)
      }
    }
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.equal(lines.length, 2)
  assert.ok(lines.every((line) => line.startsWith('RangeError')), result.stdout)
  assert.ok(lines.every((line) => /pixels per metre is out of PNG range/.test(line)), result.stdout)
})

test('class options exposing resolution through a prototype getter keep the density', async () => {
  const input = raster()
  class Options {
    get resolution() {
      return { x: { value: 72, unit: 'PPI' }, y: { value: 144, unit: 'PPI' } }
    }
  }
  const options = new Options()
  assert.equal(Object.keys(options).length, 0, 'resolution is not an own enumerable key')
  const bytes = await encodeImage(input, 'png', undefined, options)
  assert.deepEqual(physValue(parsePng(bytes).phys), { x: 2835, y: 5669, unit: 1 })
})

test('conversion range errors are reported for every affected axis in one rejection', () => {
  for (const [resolution, axes] of [
    [{ x: { value: 0.01, unit: 'PPI' }, y: { value: 0.01, unit: 'PPI' } }, ['x', 'y']],
    [{ x: { value: 0, unit: 'PPI' }, y: { value: 0.01, unit: 'PPI' } }, ['x', 'y']],
    [{ x: { value: 0.01, unit: 'PPI' }, y: { value: 21474836.48, unit: 'PPCM' } }, ['x', 'y']],
  ]) {
    assert.throws(
      () => pixelsPerMetre(resolution),
      (error) => {
        assert.ok(error instanceof RangeError)
        for (const axis of axes) assert.match(error.message, new RegExp(axis + ' (density|pixels per metre)'))
        return true
      },
    )
  }
})

test('independent encoding reads each density axis once and validates the written integer', async () => {
  const input = raster()
  const readOnce = (resolution) => encodeImage(input, 'png', undefined, { resolution })
  const firstLegal = (() => {
    let reads = 0
    return {
      get x() { return { value: reads++ === 0 ? 30 : 21474836.48, unit: 'PPCM' } },
      y: { value: 30, unit: 'PPCM' },
    }
  })()
  assert.deepEqual(physValue(parsePng(await readOnce(firstLegal)).phys), { x: 3000, y: 3000, unit: 1 })
  const valueGetter = (() => {
    let reads = 0
    return {
      x: { get value() { return reads++ === 0 ? 30 : 21474836.48 }, unit: 'PPCM' },
      y: { value: 30, unit: 'PPCM' },
    }
  })()
  assert.deepEqual(physValue(parsePng(await readOnce(valueGetter)).phys), { x: 3000, y: 3000, unit: 1 })
  const firstIllegal = (() => {
    let reads = 0
    return {
      x: { get value() { return reads++ === 0 ? 0 : 72 }, unit: 'PPI' },
      y: { value: 72, unit: 'PPI' },
    }
  })()
  await assert.rejects(readOnce(firstIllegal), RangeError)
  const changed = (() => {
    let reads = 0
    return {
      x: { get value() { return reads++ === 0 ? 72 : 300 }, unit: 'PPI' },
      y: { value: 144, unit: 'PPI' },
    }
  })()
  assert.deepEqual(physValue(parsePng(await readOnce(changed)).phys), { x: 2835, y: 5669, unit: 1 })
  assert.ok(2835 <= 0x7fffffff && 5669 <= 0x7fffffff, 'written integers are within PNG range')
})
