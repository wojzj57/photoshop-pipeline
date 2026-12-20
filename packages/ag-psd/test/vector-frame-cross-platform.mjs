// Browser-safe deep comparison; the Node test files use node:assert separately.
const assert = {
  deepEqual(a, b, message) {
    if (JSON.stringify(a) !== JSON.stringify(b))
      throw new Error(message || 'Values differ: ' + JSON.stringify([a, b]))
  },
  equal(a, b, message) {
    if (a !== b) throw new Error(message || 'Expected ' + b + ', got ' + a)
  },
}

/** The deterministic 2 x 3 target used by the #2 vector-frame checks. */
export const TARGET_BOUNDS = { left: 180, top: 481, right: 182, bottom: 484 }
export const TARGET_COLOR = [17, 101, 213, 255]
export const TRANSPARENT = [0, 0, 0, 0]

/** The shape marker's fixed fill, distinct from both the target and transparency. */
export const MARKER_COLOR = [200, 30, 40, 255]
/** Fresh colour used only by the negative control's injected visible marker. */
export const INJECTED_COLOR = [93, 240, 17, 255]

/** Walk the exact tree the engine was handed, including the owning document. */
function visibleLayers(target, options) {
  const found = []
  const colourOf = (layer) => layer.name === '图标'
    ? TARGET_COLOR
    : layer.vectorFill?.color
      ? [layer.vectorFill.color.r, layer.vectorFill.color.g, layer.vectorFill.color.b, 255]
      : undefined
  const walk = (layer, hidden) => {
    const off = hidden || layer.hidden === true
    const color = off ? undefined : colourOf(layer)
    if (color)
      found.push({
        name: layer.name,
        visible: true,
        color,
        left: layer.left, top: layer.top, right: layer.right, bottom: layer.bottom,
      })
    for (const child of layer.children ?? []) walk(child, off)
  }
  if (target.children) walk(target, false)
  else walk(target, target.hidden === true)
  // The isolated owner has exactly the subtree the engine can composite; its
  // siblings are still real evidence of what the engine sees.
  if (options?.document?.children && target.children !== options.document.children) {
    for (const child of options.document.children) {
      if (child !== target) walk(child, false)
    }
  }
  return found
}

/**
 * The #2 cross-platform engine. Pixels are a deterministic function of the
 * layers AND visibility the engine actually sees, not a hardcoded fill: every
 * visible colour layer contributes its own distinguishable RGBA inside its
 * bounds, so a marker that took part in compositing must change the output.
 */
export function vectorEngine(calls) {
  return {
    render(layer, options) {
      const layers = visibleLayers(layer, options)
      calls.push({
        name: layer.name,
        left: layer.left,
        top: layer.top,
        right: layer.right,
        bottom: layer.bottom,
        crop: options.crop,
        format: options.format,
        documentWidth: options.document.width,
        documentHeight: options.document.height,
        visibleColorLayers: layers.map(({ name, color }) => ({ name, color })),
      })
      const width = layer.right - layer.left
      const height = layer.bottom - layer.top
      // The engine reports bounds-cropped pixels: document coordinates map to
      // (u - layer.left, v - layer.top), then placeRaster shifts them into area.
      const originX = layer.left, originY = layer.top
      const data = new Uint8ClampedArray(width * height * 4)
      for (const { color, left, top, right, bottom } of layers) {
        if (![left, top, right, bottom].every(Number.isFinite)) continue
        for (let y = Math.max(originY, top); y < Math.min(originY + height, bottom); y++) {
          for (let x = Math.max(originX, left); x < Math.min(originX + width, right); x++) {
            data.set(color, ((y - originY) * width + (x - originX)) * 4)
          }
        }
      }
      return { width, height, data }
    },
  }
}

/**
 * Independently specified, full-RGBA expectation for one output frame.
 * Frame coordinates are document coordinates; only the intersection with the
 * target bounds is opaque, every other pixel stays fully transparent.
 */
export function expectedFrame(area, { width, height }) {
  assert.deepEqual([width, height], [area.width, area.height], 'decoded geometry must match the frame')
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = Math.max(0, TARGET_BOUNDS.top - area.y); y < Math.min(height, TARGET_BOUNDS.bottom - area.y); y++) {
    for (let x = Math.max(0, TARGET_BOUNDS.left - area.x); x < Math.min(width, TARGET_BOUNDS.right - area.x); x++) {
      data.set(TARGET_COLOR, (y * width + x) * 4)
    }
  }
  return [...data]
}

/** Full-RGBA expectation when a visible marker really reaches the engine. */
export function expectedLeakedFrame(area, { width, height }, color, bounds) {
  const data = new Uint8ClampedArray(expectedFrame(area, { width, height }))
  for (let y = Math.max(0, bounds.top - area.y); y < Math.min(height, bounds.bottom - area.y); y++) {
    for (let x = Math.max(0, bounds.left - area.x); x < Math.min(width, bounds.right - area.x); x++) {
      data.set(color, (y * width + x) * 4)
    }
  }
  return [...data]
}

const byteFromUrl = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer())

/** One scenario shared by the Node bundle, Chromium page and the module Worker. */
export async function exerciseVectorFrame(api, helper, reader, source = async (url) => byteFromUrl(url)) {
  const calls = []
  globalThis.vectorFrameCore = api
  const bytes = await source('/vector-frame.psd')
    .then((buffer) => new Uint8Array(buffer))
  const psd = reader.readPsd(bytes, { ...helper.RAW_READ, skipLayerImageData: true })
  const direct = api.planPipeline(api.parsePipeline(helper.VECTOR_YAML), psd)
  const checked = await api.createPipeline(helper.VECTOR_YAML).validate(psd)
  assert.deepEqual(checked.targets[0].area, direct.targets[0].area)
  assert.deepEqual(checked.targets[0].area, { x: 176, y: 478, width: 58, height: 58 })
  assert.equal(checked.status, 'succeeded')
  assert.deepEqual(checked.artifacts, [])

  // Reread the same bytes with raw channels intact, then render all three frames.
  const raw = reader.readPsd(bytes, helper.RAW_READ)
  const renderer = api.psdRenderer(raw, vectorEngine(calls))
  const outcomes = []
  for (const [index, yaml] of [helper.VECTOR_YAML, helper.RECT_YAML, helper.MARKER_YAML].entries()) {
    const area = api.planPipeline(api.parsePipeline(yaml), raw).targets[0].area
    const result = await api.createPipeline(yaml).run(raw, { renderer })
    assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics))
    assert.equal(result.artifacts.length, 1)
    const image = await api.decodeImage(result.artifacts[0].data)
    // Local acceptance is a complete RGBA comparison against an independent
    // expectation, including every transparent pixel of the frame.
    assert.deepEqual(
      [...image.data],
      expectedFrame(area, image),
      `frame ${index} full RGBA (including transparent areas)`,
    )
    outcomes.push({
      width: image.width,
      height: image.height,
      rgba: [...image.data],
      digest: await digestRgba(image),
    })
  }
  assert.equal(calls.length, 3)
  for (const call of calls) {
    assert.equal(call.name, '图标')
    assert.deepEqual([call.left, call.top, call.right, call.bottom], [180, 481, 182, 484])
    assert.equal(call.crop, 'bounds')
    assert.equal(call.format, 'raw')
    assert.deepEqual([call.documentWidth, call.documentHeight], [600, 600])
    // Only the target's own colour reaches the engine, never the marker's fill.
    assert.deepEqual(call.visibleColorLayers, [{ name: '图标', color: TARGET_COLOR }])
  }
  assert.deepEqual(outcomes[0], outcomes[1], 'vector and explicit rect must be pixel-identical')
  assert.deepEqual([outcomes[0].width, outcomes[0].height], [58, 58])
  assert.deepEqual([outcomes[2].width, outcomes[2].height], [60, 60])

  // D: a fixed fill alone cannot prove a visible marker stayed out of the
  // composite. Read the real PSD whose marker AND its parent groups are visible,
  // and let the engine produce pixels from the layers it actually sees. The
  // marker's own colour is distinct, so any participation must show up.
  const revealedBytes = await source('/vector-frame-visible-marker.psd')
  const revealed = reader.readPsd(revealedBytes, helper.RAW_READ)
  const visibleCalls = []
  const revealedRenderer = api.psdRenderer(revealed, vectorEngine(visibleCalls))
  const visibleResult = await api.createPipeline(helper.VECTOR_YAML).run(revealed, { renderer: revealedRenderer })
  assert.equal(visibleResult.status, 'succeeded', JSON.stringify(visibleResult.diagnostics))
  const visibleArea = api.planPipeline(api.parsePipeline(helper.VECTOR_YAML), revealed).targets[0].area
  const visibleImage = await api.decodeImage(visibleResult.artifacts[0].data)
  assert.deepEqual([...visibleImage.data], expectedFrame(visibleArea, visibleImage), 'visible marker still leaks no colour')
  assert.equal(visibleCalls.length, 1)
  assert.deepEqual(visibleCalls[0].visibleColorLayers, [{ name: '图标', color: TARGET_COLOR }])
  const revealedDigest = await digestRgba(visibleImage)

  // Negative control: inject a NEW visible coloured layer into the isolated
  // engine document. The same engine naturally composites it, producing distinct
  // pixels; this proves the visibility-driven engine can detect participation.
  const negativeCalls = []
  const injectedEngine = {
    render(layer, options) {
      const bounds = { left: 180, top: 481, right: 182, bottom: 484 }
      const injected = {
        name: 'Injected', hidden: false,
        ...bounds,
        vectorFill: { color: { r: INJECTED_COLOR[0], g: INJECTED_COLOR[1], b: INJECTED_COLOR[2] } },
      }
      options.document.children = [...(options.document.children ?? []), injected]
      return vectorEngine(negativeCalls).render(layer, options)
    },
  }
  const negativeResult = await api.createPipeline(helper.VECTOR_YAML).run(
    raw, { renderer: api.psdRenderer(raw, injectedEngine) },
  )
  assert.equal(negativeResult.status, 'succeeded', JSON.stringify(negativeResult.diagnostics))
  const negativeImage = await api.decodeImage(negativeResult.artifacts[0].data)
  assert.deepEqual(
    [...negativeImage.data],
    expectedLeakedFrame(
      api.planPipeline(api.parsePipeline(helper.VECTOR_YAML), raw).targets[0].area,
      negativeImage, INJECTED_COLOR, { left: 180, top: 481, right: 182, bottom: 484 },
    ),
    'negative control must produce distinguishable pixels from a visible colour layer',
  )
  assert.deepEqual(negativeCalls[0].visibleColorLayers, [
    { name: '图标', color: TARGET_COLOR }, { name: 'Injected', color: INJECTED_COLOR },
  ])
  if (JSON.stringify([...negativeImage.data]) === JSON.stringify([...visibleImage.data]))
    throw new Error('positive and negative controls produced the same pixels')
  const negativeDigest = await digestRgba(negativeImage)
  assert.equal(negativeDigest === revealedDigest, false)

  // A rejected vector marker and an oversized frame produce no engine call, no artifact.
  const before = calls.length
  const overlapBytes = await source('/vector-frame-overlap.psd')
  const overlap = reader.readPsd(overlapBytes, helper.RAW_READ)
  const rejection = await api.createPipeline(
    helper.VECTOR_YAML.replace('name: 图标', 'name: 素材组'),
  ).run(overlap, { renderer })
  assert.equal(rejection.status, 'rejected')
  assert.deepEqual(rejection.artifacts, [])
  assert.deepEqual(
    rejection.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code),
    ['VECTOR_FRAME_OVERLAP'],
  )
  const unsupported = await api.createPipeline(helper.OVERSIZE_YAML).run(raw, { renderer })
  assert.equal(unsupported.status, 'unsupported')
  assert.deepEqual(unsupported.artifacts, [])
  assert.equal(calls.length, before, 'no engine call for failed batches')

  // The planned target is still the public shape, without any vector detail.
  const request = api.planPipeline(api.parsePipeline(helper.VECTOR_YAML), raw).targets[0]
  assert.equal('vectorRect' in request, false)
  // Only the compact full-RGBA digests cross host boundaries; local assertions
  // above already compared every byte.
  return {
    frames: outcomes.map(({ digest }) => digest),
    revealed: revealedDigest,
    negative: negativeDigest,
    visibleColorLayers: visibleCalls[0].visibleColorLayers,
    negativeColorLayers: negativeCalls[0].visibleColorLayers,
    calls,
    checked: checked.targets[0].area,
    requestKeys: Object.keys(request).sort(),
  }
}

/** SHA-256 over the complete RGBA8 sequence, available in Node, pages and Workers. */
async function digestRgba(image) {
  const bytes = image.data instanceof Uint8ClampedArray ? image.data : new Uint8ClampedArray(image.data)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('')
}
