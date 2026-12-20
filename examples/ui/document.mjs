import { writePsdUint8Array } from 'ag-psd'

const rect = (name, id, left, top, width, height, extra = {}) => ({
  name,
  id,
  left,
  top,
  right: left + width,
  bottom: top + height,
  ...extra,
})
const group = (name, id, children) => ({ name, id, children: [...children].reverse() })
/** Closed four-knot vector rectangle for a shape marker. */
const vectorRect = (left, top, right, bottom) => ({
  paths: [
    {
      open: false,
      fillRule: 'non-zero',
      knots: [
        [left, top],
        [right, top],
        [right, bottom],
        [left, bottom],
      ].map(([x, y]) => ({ linked: false, points: [x, y, x, y, x, y] })),
    },
  ],
})
const units = (value) => ({ units: 'Pixels', value })
const shapeMarker = (left, top, width, height) => ({
  hidden: true,
  vectorFill: {},
  vectorMask: vectorRect(left + 1, top + 1, left + width - 1, top + height - 1),
  vectorOrigination: {
    keyDescriptorList: [
      {
        keyOriginType: 1,
        keyOriginShapeBoundingBox: {
          top: units(top + 1),
          left: units(left + 1),
          bottom: units(top + height - 1),
          right: units(left + width - 1),
        },
      },
    ],
  },
})

/** A Psd-shaped document for the host-neutral Pipeline demo. */
export function createDocument() {
  const linkedId = 'b1588388-534c-4ea7-bc68-249f6e394edb'
  const inner = writePsdUint8Array({
    width: 160,
    height: 80,
    children: [
      group('标题', 60, [
        rect('标题Icon', 61, 10, 20, 40, 40, {
          imageData: { width: 40, height: 40, data: new Uint8ClampedArray(40 * 40 * 4) },
        }),
      ]),
    ],
  })
  const button = group('按钮', 10, [
    group('Btn_R', 11, [rect('Button pixels', 12, 110, 210, 80, 40)]),
    rect('标记_Btn_R', 13, 100, 200, 120, 60, shapeMarker(100, 200, 120, 60)),
  ])
  const icons = group('图标', 20, [
    rect('Icon_Sun', 21, 80, 80, 40, 40),
    rect('Icon_Moon', 22, 180, 80, 30, 40, {
      placedLayer: {
        id: linkedId,
        type: 'raster',
        width: 30,
        height: 40,
        transform: [180, 80, 210, 80, 210, 120, 180, 120],
      },
    }),
    rect('标记_Icon_Sun', 23, 76, 76, 48, 48, shapeMarker(76, 76, 48, 48)),
    rect('标记_Icon_Moon', 24, 176, 76, 48, 48, shapeMarker(176, 76, 48, 48)),
  ])
  const cardId = '30d35c44-49c8-433c-ad31-a2f0fb65edf1'
  const card = rect('卡片', 30, 300, 100, 160, 80, {
    placedLayer: {
      id: cardId,
      type: 'raster',
      width: 160,
      height: 80,
      transform: [300, 100, 460, 100, 460, 180, 300, 180],
    },
  })
  return {
    width: 1920,
    height: 1080,
    children: [group('导出', 1, [button, icons, card])],
    linkedFiles: [{ id: cardId, name: 'card.psd', data: inner }],
  }
}
