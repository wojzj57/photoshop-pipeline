import { writePsdUint8Array } from 'ag-psd'

function solid(width, height, color) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(color, i)
  return { width, height, data }
}

/** A small real PSD shared by the Node, browser page and Worker checks. */
export function createFixture() {
  const red = {
    id: 101,
    name: 'Red',
    left: 3,
    top: 2,
    right: 6,
    bottom: 4,
    imageData: solid(3, 2, [255, 0, 0, 255]),
  }
  const blue = {
    id: 102,
    name: 'Blue',
    left: 4,
    top: 3,
    right: 6,
    bottom: 5,
    imageData: solid(2, 2, [0, 0, 255, 255]),
    hidden: true,
  }
  const psd = {
    width: 12,
    height: 10,
    children: [
      { id: 100, name: 'Palette', children: [red, blue] },
      {
        name: 'Edge',
        children: [
          { name: 'Overhang', left: -2, top: -1, imageData: solid(4, 2, [255, 0, 255, 255]) },
          { name: 'Translucent', left: -1, top: 2, imageData: solid(1, 1, [42, 77, 131, 128]) },
        ],
      },
      {
        id: 103,
        name: 'Marker',
        left: 2,
        top: 1,
        right: 9,
        bottom: 7,
        imageData: solid(7, 6, [255, 255, 0, 255]),
        hidden: true,
      },
      {
        id: 104,
        name: 'Green',
        left: 8,
        top: 2,
        right: 10,
        bottom: 5,
        imageData: solid(2, 3, [0, 255, 0, 255]),
      },
      {
        id: 105,
        name: 'Half',
        left: 1,
        top: 1,
        right: 2,
        bottom: 2,
        imageData: solid(1, 1, [42, 77, 131, 128]),
      },
    ],
  }
  const yaml = `id: adapter-real
outputs:
  - id: group
    name: Palette
    type: group
    with: { name: Marker, visible: false }
    file: group.png
  - id: prepared
    name: Palette
    type: group
    with: { name: Marker }
    prepare:
      - { hide: { name: Red } }
      - { show: { name: Blue } }
    file: prepared.png
  - id: single
    name: Green
    type: image
    with: { x: 7, y: 1, width: 4, height: 5 }
    file: single.png
  - id: hidden
    name: Blue
    type: image
    with: { x: 3, y: 2, width: 4, height: 4 }
    file: hidden.png
  - id: half
    name: Half
    type: image
    with: { x: 0, y: 0, width: 3, height: 3 }
    file: half.png
  - id: edge
    name: Edge
    with: { x: -3, y: -2, width: 7, height: 6 }
    file: edge.png
`
  return { bytes: writePsdUint8Array(psd), yaml }
}

/** A PSD without a layer tree, whose RGB composite is the only pixel source. */
export function createFlatFixture() {
  const id = '872ba370-befe-4d8f-8b14-4d62a798eaf9'
  const inner = Uint8Array.of(
    56,
    66,
    80,
    83,
    0,
    1,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    3,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    1,
    0,
    8,
    0,
    3,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    255,
    13,
    117,
  )
  const bytes = writePsdUint8Array({
    width: 2,
    height: 2,
    linkedFiles: [{ id, name: 'flat.psd', data: inner }],
    children: [
      {
        id: 301,
        name: 'Flat',
        left: 0,
        top: 0,
        right: 1,
        bottom: 1,
        imageData: solid(1, 1, [255, 13, 117, 255]),
        placedLayer: { id, type: 'raster', width: 1, height: 1, transform: [0, 0, 1, 0, 1, 1, 0, 1] },
      },
    ],
  })
  return {
    bytes,
    yaml: `id: embedded-flat
outputs:
  - id: flat
    name: Flat
    type: smartObject
    with: smartObjectCanvas
    onEmpty: export
    file: flat.png
`,
  }
}

/** An embedded PSB with an addressable inner layer. */
export function createEmbeddedFixture() {
  const id = '20953ddb-9391-11ec-b4f1-c15674f50bc4'
  const inner = writePsdUint8Array(
    {
      width: 4,
      height: 3,
      children: [
        {
          id: 202,
          name: 'Cyan',
          left: 1,
          top: 1,
          right: 3,
          bottom: 3,
          imageData: solid(2, 2, [0, 255, 255, 255]),
        },
      ],
    },
    { psb: true },
  )
  const bytes = writePsdUint8Array({
    width: 8,
    height: 7,
    linkedFiles: [{ id, name: 'inner.psb', data: inner }],
    children: [
      {
        id: 201,
        name: 'Smart',
        left: 2,
        top: 1,
        right: 6,
        bottom: 4,
        imageData: solid(4, 3, [0, 255, 255, 255]),
        placedLayer: {
          id,
          type: 'raster',
          width: 4,
          height: 3,
          transform: [2, 1, 6, 1, 6, 4, 2, 4],
        },
      },
    ],
  })
  const yaml = `id: embedded-psb
outputs:
  - id: canvas
    name: Smart
    type: smartObject
    with: smartObjectCanvas
    file: smart.png
  - id: inner
    inside: { name: Smart }
    name: Cyan
    with: document
    file: inner.png
`
  return { bytes, yaml }
}
