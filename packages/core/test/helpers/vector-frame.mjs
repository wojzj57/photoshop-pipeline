import { readPsd, writePsdUint8Array } from 'ag-psd'

export const CANVAS = { width: 600, height: 600 }
/** 8.24 fixed-point step for one axis of the owning document. */
export const step = (size) => size / 2 ** 24
export const encode = (value, size) => Math.trunc(value / step(size))
export const decode = (integer, size) => integer * step(size)

export const RAW_READ = {
  useRawData: true,
  skipCompositeImageData: true,
  skipThumbnail: true,
}

export const FRAME = { left: 176, top: 478, right: 234, bottom: 536 }
export const SAVED = { x: 175, y: 477, width: 60, height: 60 }
export const UNIT = (value) => ({ units: 'Pixels', value })
export const PIXELS = { left: 176, top: 478, right: 234, bottom: 536 }

/** Four distinct corner anchors in panel-path order, with coincident handles. */
export function knots(box = FRAME, changes = {}) {
  const { left, top, right, bottom } = { ...box, ...changes }
  const corners = [
    [left, top],
    [right, top],
    [right, bottom],
    [left, bottom],
  ]
  return corners.map(([x, y]) => ({ linked: false, points: [x, y, x, y, x, y] }))
}

export function path(changes = {}) {
  return {
    open: false,
    fillRule: 'non-zero',
    knots: knots(FRAME, changes.knots),
    ...changes.path,
  }
}

export const shapeBoundingBox = (box = FRAME, changes = {}) => ({
  top: UNIT(box.top),
  left: UNIT(box.left),
  bottom: UNIT(box.bottom),
  right: UNIT(box.right),
  ...changes,
})

export function corners(box = FRAME) {
  const { left, top, right, bottom } = box
  return [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ]
}

export const origination = (box = FRAME, changes = {}) => ({
  keyDescriptorList: [
    {
      keyOriginType: 1,
      keyOriginShapeBoundingBox: shapeBoundingBox(box, changes.box ?? {}),
      keyOriginBoxCorners: corners(box),
      ...changes.item,
    },
  ],
  ...changes.origin,
})

export function solid(width, height, color = [10, 20, 30, 255]) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(color, i)
  return { width, height, data }
}

/** The marker's saved pixels intentionally extend one pixel beyond the vector frame. */
export function markerLayer(changes = {}) {
  return {
    id: 701,
    name: '框_图标',
    hidden: true,
    left: SAVED.x,
    top: SAVED.y,
    right: SAVED.x + SAVED.width,
    bottom: SAVED.y + SAVED.height,
    imageData: solid(SAVED.width, SAVED.height, [200, 30, 40, 255]),
    vectorFill: { type: 'color', color: { r: 200, g: 30, b: 40 } },
    vectorStroke: {
      strokeEnabled: true,
      lineWidth: UNIT(1),
      content: { type: 'color', color: { r: 0, g: 0, b: 0 } },
    },
    vectorMask: { paths: [path()], fillStartsWithAllPixels: false },
    vectorOrigination: origination(),
    ...changes,
  }
}

export function targetLayer(changes = {}) {
  return {
    id: 702,
    name: '图标',
    left: 180,
    top: 481,
    right: 182,
    bottom: 484,
    imageData: solid(2, 3, [17, 101, 213, 255]),
    ...changes,
  }
}

/**
 * A 600 x 600 PSD with a hidden shape marker inside a hidden parent group,
 * a separate target whose pixels begin at (180, 481), and a namesake in an
 * embedded document with a different canvas.
 */
export function vectorPsd(changes = {}) {
  const fileId = '20953ddb-9391-11ec-b4f1-c15674f50bc4'
  const inner = writePsdUint8Array({
    width: 120,
    height: 80,
    children: [
      {
        id: 901,
        name: '内层图标',
        left: 4,
        top: 4,
        right: 6,
        bottom: 6,
        imageData: solid(2, 2, [9, 9, 9, 255]),
      },
      markerLayer({ id: 902, name: '框_图标' }),
    ],
  })
  const psd = {
    ...CANVAS,
    linkedFiles: [{ id: fileId, name: 'inner.psd', data: inner }],
    children: [
      {
        id: 700,
        name: '辅助',
        hidden: true,
        children: [
          { name: '标记', hidden: true, children: [markerLayer()] },
        ],
      },
      {
        id: 703,
        name: '正式',
        children: [
          { name: '素材组', children: [targetLayer()] },
        ],
      },
      {
        id: 704,
        name: '智能',
        left: 0,
        top: 0,
        right: 10,
        bottom: 10,
        imageData: solid(10, 10),
        placedLayer: {
          id: fileId,
          type: 'raster',
          width: 120,
          height: 80,
          transform: [0, 0, 10, 0, 10, 10, 0, 10],
        },
      },
    ],
    ...changes,
  }
  return psd
}

export const VECTOR_YAML = `id: vector-frame
outputs:
  - id: icon
    name: 图标
    with:
      vectorRect: { name: 框_图标 }
    file: icon.png
`

export const MARKER_YAML = `id: ordinary-marker
outputs:
  - id: icon
    name: 图标
    with: { name: 框_图标 }
    file: icon.png
`

export const RECT_YAML = `id: explicit-rect
outputs:
  - id: icon
    name: 图标
    with: { x: 176, y: 478, width: 58, height: 58 }
    file: icon.png
`

/** Write then read a real ag-psd PSD byte buffer. */
export function roundTrip(psd = vectorPsd(), options) {
  const bytes = writePsdUint8Array(psd, options)
  return { bytes, psd: readPsd(bytes, RAW_READ) }
}

/** Locate the hidden shape marker in a real read-back document. */
export function markerOf(psd) {
  return psd.children.find((l) => l.name === '辅助').children[0].children[0]
}

/** Mutate the single shape marker in an in-memory fixture, then write and read it. */
export function withMarker(mutate, changes) {
  const source = vectorPsd(changes)
  const marker = source.children[0].children[0].children[0]
  mutate(marker)
  return roundTrip(source).psd
}

/** Mutate a real read-back Layer, for states the writer cannot serialize. */
export function withReadMarker(mutate) {
  const psd = roundTrip().psd
  mutate(markerOf(psd))
  return psd
}

/** The first error diagnostic of a vectorRect plan, with an injected core API. */
export function vectorIssue(psd, yaml = VECTOR_YAML, api = undefined) {
  const core = api ?? globalThis.vectorFrameCore
  if (!core) throw new Error('vector frame helper requires a core API')
  const result = core.planPipeline(core.parsePipeline(yaml), psd)
  return { result, issue: result.diagnostics.find((d) => d.severity === 'error') }
}

/** A PSD whose vector marker overlaps the target group (for cross-platform rejection). */
export function overlapPsd() {
  const source = vectorPsd()
  const marker = source.children[0].children[0].children[0]
  source.children[0].children[0].children = []
  source.children[1].children[0].children.push({ ...marker, id: 799 })
  return roundTrip(source).psd
}

/** One output whose frame exceeds the runtime's 32768 single-side limit. */
export const OVERSIZE_YAML = `id: oversize
outputs:
  - id: icon
    name: 图标
    with: { x: 0, y: 0, width: 32769, height: 10 }
    file: icon.png
`

/** Same-named layers in the root and in an embedded instance with a different canvas. */
export const INSIDE_YAML = `id: inside-vector
outputs:
  - id: icon
    inside: { name: 智能 }
    name: 内层图标
    with:
      vectorRect: { name: 框_图标 }
    file: icon.png
`

/** each + {name} interpolation + hidden duplicate + an optional missing marker. */
export const EACH_YAML = `id: each-vector
outputs:
  - id: icon
    name: 素材组
    each: { mode: leaves }
    with:
      vectorRect: { name: "框_{name}", within: { path: 辅助/标记 } }
    file: "{name}.png"
`

/** Byte buffers for the browser/Worker scenario, built with the same real PSD writer. */
export function roundTripBytes() {
  return roundTrip().bytes
}
export function overlapBytes() {
  const source = vectorPsd()
  const marker = source.children[0].children[0].children[0]
  source.children[0].children[0].children = []
  source.children[1].children[0].children.push({ ...marker, id: 799 })
  return writePsdUint8Array(source)
}

/** D: the same PSD, but the shape marker and both of its parent groups are visible. */
export function visibleMarkerPsd() {
  const source = vectorPsd()
  source.children[0].hidden = false
  source.children[0].children[0].hidden = false
  source.children[0].children[0].children[0].hidden = false
  return source
}
export function visibleMarkerBytes() {
  return writePsdUint8Array(visibleMarkerPsd())
}
