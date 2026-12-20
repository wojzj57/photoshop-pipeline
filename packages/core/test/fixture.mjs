import { readPsd, writePsdUint8Array } from 'ag-psd'

const solid = (width, height, color) => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(color, i)
  return { width, height, data }
}
export const leaf = (name, extra = {}) => {
  const { left = 1, top = 0, right = 2, bottom = 1, imageData, ...rest } = extra
  return {
    name,
    left,
    top,
    right,
    bottom,
    imageData: imageData ?? solid(right - left, bottom - top, [255, 0, 0, 255]),
    ...rest,
  }
}
const group = (name, children, extra = {}) => ({ name, children, ...extra })

/**
 * RFC #1's panel-order example. `ag-psd` stores children top-to-bottom while
 * Panel indices come from its reverse, so the tree is declared in reverse here.
 * Mutators are applied before the public byte round trip.
 */
export function createLayerSelectionFixture(...mutators) {
  const psd = {
    width: 4,
    height: 2,
    children: [
      group('存档', [group('辅助', [leaf('图标')])]),
      group('版面', [
        group('正式', [leaf('图标')]),
        group('备份', [group('旧版', [leaf('图标')])], { hidden: true }),
        leaf('图标', { hidden: true }),
        group('辅助', [group('定位', [
          leaf('图标', { hidden: true, left: 2, top: 0, right: 4, bottom: 2 }),
        ])], { hidden: true }),
      ]),
    ],
  }
  for (const mutate of mutators) mutate(psd)
  return readPsd(writePsdUint8Array(psd), {
    useRawData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  })
}

/** Root-level panel order lookup used by acceptance assertions. */
export function panelLayer(psd, ...indices) {
  let children = psd.children
  let layer
  for (const index of indices) {
    layer = children[children.length - 1 - index]
    children = layer.children
  }
  return layer
}

export const RFC_PIPELINE = `id: icons
outputs:
  - id: icon
    name: 图标
    within: { name: 版面 }
    excludeSubtrees: [{ path: 版面/辅助 }]
    effectiveVisibleOnly: true
    with:
      name: "{name}"
      within: { path: 版面/辅助 }
    file: icon.png
`

/** First RFC example target and marker, in the current document's panel indices. */
export const RFC_TARGET = { indices: [0, 3, 0] }
export const RFC_MARKER = { indices: [0, 0, 0, 0] }
