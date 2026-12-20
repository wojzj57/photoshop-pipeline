import { readPsd, writePsdUint8Array } from 'ag-psd'

const solid = (width, height, color) => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(color, i)
  return { width, height, data }
}

/**
 * Two placements of one shared embedded file. The inner document has a
 * two-step smart object (`Step2`) whose data cannot be read, a group with a
 * marker and a unique-ID layer. Outer and inner documents reuse names and IDs.
 * `ag-psd` children are top-to-bottom; panel indices are their reverse.
 */
export function createSharedInsideFixture() {
  const id = '20953ddb-9391-11ec-b4f1-c15674f50bc4'
  const secondId = '20953ddb-9391-11ec-b4f1-c15674f50bc6'
  const unreadable = Uint8Array.of(1, 2, 3, 4, 5)
  const inner = writePsdUint8Array({
    width: 4,
    height: 3,
    linkedFiles: [{ id: secondId, name: 'second.psd', data: unreadable }],
    children: [
      { name: 'Folder', children: [
        { id: 40, name: 'Inner', left: 1, top: 1, right: 3, bottom: 3, imageData: solid(2, 2, [0, 255, 255, 255]) },
        { name: 'Mark', left: 2, top: 1, right: 3, bottom: 2, imageData: solid(1, 1, [0, 255, 255, 255]) },
      ] },
      {
        id: 41,
        name: 'Step2',
        left: 0,
        top: 0,
        right: 1,
        bottom: 1,
        imageData: solid(1, 1, [0, 255, 255, 255]),
        placedLayer: {
          id: secondId,
          type: 'raster',
          width: 1,
          height: 1,
          transform: [0, 0, 1, 0, 1, 1, 0, 1],
        },
      },
    ],
  })
  const placement = (name, hidden = false, originalId = 40) => ({
    id: originalId,
    name,
    hidden,
    left: 2,
    top: 1,
    right: 6,
    bottom: 4,
    imageData: solid(4, 3, [0, 255, 255, 255]),
    placedLayer: { id, type: 'raster', width: 4, height: 3, transform: [2, 1, 6, 1, 6, 4, 2, 4] },
  })
  return readPsd(
    writePsdUint8Array({
      width: 8,
      height: 7,
      linkedFiles: [{ id, name: 'inner.psd', data: inner }],
      children: [placement('Second'), placement('First', true, 140)],
    }),
    { useRawData: true, skipCompositeImageData: true, skipThumbnail: true },
  )
}

/** Same shared file, but both placements and the inner layer are named `Inner`. */
export function createNameCollisionFixture() {
  const id = '20953ddb-9391-11ec-b4f1-c15674f50bc4'
  const inner = writePsdUint8Array({
    width: 4,
    height: 3,
    children: [
      { id: 40, name: 'Inner', left: 1, top: 1, right: 3, bottom: 3, imageData: solid(2, 2, [0, 255, 255, 255]) },
      {
        id: 41,
        name: 'Step2',
        left: 0,
        top: 0,
        right: 1,
        bottom: 1,
        imageData: solid(1, 1, [0, 255, 255, 255]),
        placedLayer: {
          id: '20953ddb-9391-11ec-b4f1-c15674f50bc5',
          type: 'raster',
          width: 1,
          height: 1,
          transform: [0, 0, 1, 0, 1, 1, 0, 1],
        },
      },
    ],
  })
  const placement = (originalId, hidden) => ({
    id: originalId,
    name: 'Inner',
    hidden,
    left: 2,
    top: 1,
    right: 6,
    bottom: 4,
    imageData: solid(4, 3, [0, 255, 255, 255]),
    placedLayer: { id, type: 'raster', width: 4, height: 3, transform: [2, 1, 6, 1, 6, 4, 2, 4] },
  })
  return readPsd(
    writePsdUint8Array({
      width: 8,
      height: 7,
      linkedFiles: [{ id, name: 'inner.psd', data: inner }],
      children: [placement(40, false), placement(140, true)],
    }),
    { useRawData: true, skipCompositeImageData: true, skipThumbnail: true },
  )
}

/**
 * Both placements share one readable inner PSD; its smart object points to a
 * second readable PSD. This allows two-step `inside` chains to succeed.
 */
export function createTwoStepFixture() {
  const firstId = '20953ddb-9391-11ec-b4f1-c15674f50bc4'
  const secondId = '20953ddb-9391-11ec-b4f1-c15674f50bc5'
  const deep = writePsdUint8Array({
    width: 2,
    height: 1,
    children: [{ id: 60, name: 'Deep', left: 1, top: 0, right: 2, bottom: 1, imageData: solid(1, 1, [0, 255, 255, 255]) }],
  })
  const inner = writePsdUint8Array({
    width: 4,
    height: 3,
    linkedFiles: [{ id: secondId, name: 'deep.psd', data: deep }],
    children: [
      { id: 50, name: 'Step', left: 0, top: 0, right: 1, bottom: 1, imageData: solid(1, 1, [0, 255, 255, 255]),
        placedLayer: { id: secondId, type: 'raster', width: 2, height: 1, transform: [0, 0, 2, 0, 2, 1, 0, 1] } },
    ],
  })
  const placement = (name, originalId) => ({
    id: originalId,
    name,
    left: 2, top: 1, right: 6, bottom: 4,
    imageData: solid(4, 3, [0, 255, 255, 255]),
    placedLayer: { id: firstId, type: 'raster', width: 4, height: 3, transform: [2, 1, 6, 1, 6, 4, 2, 4] },
  })
  return readPsd(
    writePsdUint8Array({
      width: 8, height: 7,
      linkedFiles: [{ id: firstId, name: 'inner.psd', data: inner }],
      children: [placement('Second', 41), placement('First', 40)],
    }),
    { useRawData: true, skipCompositeImageData: true, skipThumbnail: true },
  )
}
