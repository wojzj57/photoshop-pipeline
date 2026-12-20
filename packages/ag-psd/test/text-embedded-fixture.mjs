// Placement fixtures for Issue #6. Admission follows the real #1 index budget:
// the first instance of a shared file is admitted, later identical placements
// are refused when MAX_EXPANDED_LAYERS is exhausted. No file is corrupted and
// no index is mocked; the fixtures are small (hundreds of layers, not 100k).
import { writePsdUint8Array } from 'ag-psd'
import { solid } from './text-fixture.mjs'

export const FILE_ID = '20953ddb-9391-11ec-b4f1-c15674f50bc4'
export const REJECTED_ID = '20953ddb-9391-11ec-b4f1-c15674f50bc6'
export const embeddedTextFileId = FILE_ID

/** A tiny inner PSD with one text face and an optional nested placement. */
export function innerTextBytes({ nestedRejected = false } = {}) {
  const children = [{
    id: 40,
    name: 'InnerText',
    left: 1,
    top: 1,
    right: 3,
    bottom: 3,
    text: { text: 'Inner', style: { font: { name: 'Face-B' } } },
    imageData: solid(2, 2),
  }]
  const files = []
  if (nestedRejected) {
    const placed = (id) => ({ id, type: 'raster', width: 1, height: 1,
      transform: [0, 0, 1, 0, 1, 1, 0, 1] })
    const ids = Array.from({ length: 10 }, (_, i) =>
      '20953ddb-9391-11ec-b4f1-c15674f5' + String(i).padStart(4, '0'))
    // Ten valid nested PSDs: MAX_DEPTH=8 makes the deepest placement's contents
    // genuinely unavailable while its outer original bytes remain decodable.
    let bytes = writePsdUint8Array({ width: 1, height: 1, children: [{
      name: 'Leaf', left: 0, top: 0, right: 1, bottom: 1,
      imageData: solid(1, 1), text: { text: 'Deep', style: { font: { name: 'Face-C' } } },
    }] })
    for (let i = 9; i >= 0; i--) {
      const inner = bytes
      bytes = writePsdUint8Array({
        width: 1, height: 1,
        linkedFiles: [{ id: ids[i], name: 'depth.psd', data: inner }],
        children: [{ name: 'SO' + i, left: 0, top: 0, right: 1, bottom: 1,
          imageData: solid(1, 1), placedLayer: placed(ids[i]) }],
      })
    }
    children.push({
      id: 41,
      name: 'Nested',
      left: 0,
      top: 0,
      right: 1,
      bottom: 1,
      imageData: solid(1, 1),
      placedLayer: placed(REJECTED_ID),
    })
    files.push({ id: REJECTED_ID, name: 'nested.psb', data: bytes })
  }
  return writePsdUint8Array({ width: 4, height: 3, children, ...(files.length ? { linkedFiles: files } : {}) })
}

/** 500 metadata layers: 200 admitted placements reach the 100k budget. */
export function budgetFillerBytes() {
  const children = Array.from({ length: 500 }, (_, i) => ({
    name: 'Filler' + i,
    ...(i === 0 ? {
      text: { text: 'Deep', style: { font: { name: 'Face-C' } } },
      imageData: solid(1, 1),
      left: 0, top: 0, right: 1, bottom: 1,
    } : {}),
  }))
  return writePsdUint8Array({ width: 1, height: 1, children })
}

const placement = (id, name, fileId = FILE_ID, hidden = false) => ({
  id,
  name,
  ...(hidden ? { hidden } : {}),
  left: 2,
  top: 1,
  right: 6,
  bottom: 4,
  imageData: solid(4, 3),
  placedLayer: { id: fileId, type: 'raster', width: 4, height: 3,
    transform: [2, 1, 6, 1, 6, 4, 2, 4] },
})

/**
 * All 201 placements of one shared 500-layer embedded PSD stay inside a group,
 * so the final document still carries the full budget pressure: the first
 * instance is admitted, instances 2..200 consume the same cached result, and
 * instance 201 exceeds MAX_EXPANDED_LAYERS (100000).
 */
export function budgetPlacementPsd() {
  const placements = Array.from({ length: 201 }, (_, i) => placement(1000 + i, 'Instance' + i))
  return {
    width: 12,
    height: 8,
    linkedFiles: [{ id: FILE_ID, name: 'inner.psb', data: budgetFillerBytes() }],
    children: [{ id: 900, name: 'Mixed', children: placements }],
  }
}

/** Two placements of one shared text PSD, plus a group containing a third. */
export function embeddedTextPsd({ innerText = true, nestedRejected = false } = {}) {
  const bytes = innerText
    ? innerTextBytes({ nestedRejected })
    : writePsdUint8Array({ width: 4, height: 3, children: [{
      id: 40, name: 'InnerText', left: 1, top: 1, right: 3, bottom: 3, imageData: solid(2, 2),
    }] })
  return {
    width: 12,
    height: 8,
    linkedFiles: [{ id: FILE_ID, name: 'inner.psb', data: bytes }],
    children: [
      placement(201, 'First'),
      placement(202, 'Second'),
      { id: 203, name: 'Panel', children: [placement(204, 'Third')] },
    ],
  }
}

export const placementYaml = `id: embedded-text
outputs:
  - id: first
    name: First
    type: smartObject
    with: document
    file: first.png
  - id: second
    name: Second
    type: smartObject
    with: document
    file: second.png
`
