// Controlled, offline fixtures for Issue #6. These are NOT real font evidence:
// the engine assertions here are explicit contract reports produced in-process.
import { writePsdUint8Array } from 'ag-psd'

export const solid = (width, height, color = [42, 77, 131, 255]) => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(color, i)
  return { width, height, data }
}

export const textLayer = (id, name, bounds, extra = {}) => ({
  id,
  name,
  ...bounds,
  text: { text: name, style: { font: { name: 'Face-A' } } },
  imageData: solid(bounds.right - bounds.left, bounds.bottom - bounds.top),
  ...extra,
})

/** Group with a visible text, a hidden text and a hidden group with a visible child. */
export function textDocument() {
  return {
    width: 100,
    height: 20,
    children: [
      {
        id: 10,
        name: 'Group',
        children: [
          textLayer(11, 'Title', { left: 0, top: 0, right: 20, bottom: 10 }),
          textLayer(12, 'Sub', { left: 20, top: 0, right: 40, bottom: 10 }, { hidden: true }),
          {
            id: 13,
            name: 'HiddenGroup',
            hidden: true,
            children: [textLayer(14, 'Nested', { left: 40, top: 0, right: 60, bottom: 10 })],
          },
          { id: 16, name: 'VisibleGroup', children: [
            textLayer(17, 'InnerText', { left: 70, top: 0, right: 80, bottom: 10 }),
          ] },
        ],
      },
      textLayer(15, 'Outside', { left: 60, top: 0, right: 80, bottom: 10 }),
    ],
  }
}

export const directYaml = `id: text-direct
outputs:
  - id: title
    name: Title
    file: title.png
`
export const groupYaml = `id: text-group
outputs:
  - id: group
    name: Group
    with: document
    file: group.png
`
export const eachGroupYaml = `id: text-each
outputs:
  - id: each
    name: Group
    each: { mode: descendants, type: group, visibleOnly: true }
    with: document
    file: group.png
`
export const showYaml = `id: text-show
outputs:
  - id: group
    name: Group
    with: document
    prepare: [{ show: { name: Sub } }, { show: { name: HiddenGroup } }]
    file: group.png
`
export const twoTargetsYaml = `id: text-two
outputs:
  - id: first
    name: Title
    file: first.png
  - id: second
    name: Outside
    file: second.png
`
export const documentFrameYaml = `id: text-document-frame
outputs:
  - id: shifted
    name: Title
    with: document
    file: moved.png
`
export const boundsYaml = `id: text-bounds
outputs:
  - id: shifted
    name: Title
    with: bounds
    file: moved.png
`
