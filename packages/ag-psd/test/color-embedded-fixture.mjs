// Real ag-psd PSD/PSB bytes for #5 embedded colour-source isolation.
import { writePsdUint8Array } from 'ag-psd'
import { colorSamples } from '../../image/test/color-samples.mjs'

const solid = (width, height, color) => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(color, i)
  return { width, height, data }
}
export const ICC_OUTER = Uint8Array.of(11, 22, 33, 44)
export const ICC_INNER = Uint8Array.of(55, 66, 77, 88)
export const PSB_ID = '20953ddb-9391-11ec-b4f1-c15674f50bc4'
export const FLAT_ID = '872ba370-befe-4d8f-8b14-4d62a798eaf9'
export const PNG_ID = '872ba370-befe-4d8f-8b14-4d62a798eaf8'
export const JPEG_ID = '872ba370-befe-4d8f-8b14-4d62a798eaf7'

const info = (x, y) => ({ horizontalResolution: x, verticalResolution: y })
const resources = (icc) => (icc ? { imageResources: { iccProfile: icc, resolutionInfo: info(72, 144) } } : {})

/** An embedded PSB whose inner layer has the same id as an outer layer. */
export function embeddedPsb({ outerIcc, innerIcc, psb = true } = {}) {
  const inner = writePsdUint8Array({
    width: 4, height: 3, ...resources(innerIcc),
    children: [{ id: 201, name: 'Same', left: 1, top: 1, right: 3, bottom: 3, imageData: solid(2, 2, [0, 255, 255, 255]) }],
  }, { psb })
  return writePsdUint8Array({
    width: 8, height: 7, ...resources(outerIcc),
    linkedFiles: [{ id: PSB_ID, name: 'inner.psb', data: inner }],
    children: [
      {
        id: 201, name: 'Smart', left: 2, top: 1, right: 6, bottom: 4,
        imageData: solid(4, 3, [0, 255, 255, 255]),
        placedLayer: { id: PSB_ID, type: 'raster', width: 4, height: 3, transform: [2, 1, 6, 1, 6, 4, 2, 4] },
      },
      { id: 202, name: 'Same', left: 0, top: 0, right: 2, bottom: 2, imageData: solid(2, 2, [255, 0, 0, 255]) },
    ],
  })
}

/** A flat embedded PSD composite with its own (or no) ICC resource. */
export function embeddedFlat({ outerIcc, innerIcc } = {}) {
  const inner = writePsdUint8Array({
    width: 2, height: 2, ...resources(innerIcc),
    children: [{ id: 1, name: 'Flat', left: 0, top: 0, right: 2, bottom: 2, imageData: solid(2, 2, [255, 13, 117, 255]) }],
  })
  return writePsdUint8Array({
    width: 4, height: 4, ...resources(outerIcc),
    linkedFiles: [{ id: FLAT_ID, name: 'flat.psd', data: inner }],
    children: [{
      id: 301, name: 'Flat', left: 0, top: 0, right: 2, bottom: 2,
      imageData: solid(2, 2, [255, 13, 117, 255]),
      placedLayer: { id: FLAT_ID, type: 'raster', width: 2, height: 2, transform: [0, 0, 2, 0, 2, 2, 0, 2] },
    }],
  })
}

/** Embedded PNG/JPEG bytes reach decodeImage directly, never the host engine. */
export function embeddedBitmap({ kind = 'png', outerIcc, bytes } = {}) {
  const invalidJpeg = Uint8Array.of(255, 216, 255, 194, 0, 11, 8, 0, 2, 0, 2, 1, 1, 17, 0,
    255, 218, 0, 8, 1, 1, 0, 0, 63, 0, 1, 2, 255, 217)
  // The real decoder path is exercised with the repository's fixed PNG sample
  // or an encodeImage-produced JPEG; invalidJpeg stays as a negative control.
  const png = colorSamples().find(([id]) => id === 'plain')[1]
  const data = bytes ?? (kind === 'png' ? png : invalidJpeg)
  const id = kind === 'png' ? PNG_ID : JPEG_ID
  return {
    bytes: writePsdUint8Array({
      width: 4, height: 4, ...resources(outerIcc),
      linkedFiles: [{ id, name: 'a.' + kind, data }],
      children: [{
        id: 401, name: 'Bitmap', left: 0, top: 0, right: 3, bottom: 2,
        imageData: solid(3, 2, [1, 2, 3, 255]),
        placedLayer: { id, type: 'raster', width: 3, height: 2, transform: [0, 0, 3, 0, 3, 2, 0, 2] },
      }],
    }),
    id,
  }
}
