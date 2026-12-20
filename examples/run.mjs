import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createPipeline,
  createRenderer,
  placeRaster,
  UnsupportedRenderError,
} from '@photoshop-pipeline/runtime'
import { loadTrustedPipeline } from '@photoshop-pipeline/runtime/node'
import { decodeImage } from '@photoshop-pipeline/image'
import { createDocument } from './ui/document.mjs'

const dir = fileURLToPath(new URL('./ui/', import.meta.url))
const { pipeline, scripts } = await loadTrustedPipeline(resolve(dir, 'pipeline.yaml'))
const psd = createDocument()
const colors = {
  11: [25, 122, 100],
  21: [252, 175, 40],
  22: [64, 75, 150],
  61: [195, 78, 80],
}
const bounds = {
  11: { x: 110, y: 210, width: 80, height: 40 },
  21: { x: 80, y: 80, width: 40, height: 40 },
  22: { x: 180, y: 80, width: 30, height: 40 },
  61: { x: 10, y: 20, width: 40, height: 40 },
}

const renderer = createRenderer({
  render({ layer, area, prepare }) {
    if (prepare.length) throw new UnsupportedRenderError('Demo renderer does not prepare layers')
    const color = colors[layer.id]
    const frame = bounds[layer.id]
    if (!color || !frame) throw new UnsupportedRenderError('No demo pixels for layer ' + layer.id)
    const { width, height } = frame
    const data = new Uint8ClampedArray(width * height * 4)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const dx = x + 0.5 - width / 2,
          dy = y + 0.5 - height / 2
        const circle = (dx / (width / 2)) ** 2 + (dy / (height / 2)) ** 2 <= 1
        const filled =
          layer.id === 11
            ? Math.hypot(Math.max(0, Math.abs(dx) - 32), Math.max(0, Math.abs(dy) - 12)) <= 8
            : layer.id === 22
              ? circle && Math.hypot(dx - 8, dy + 4) > 15
              : circle
        if (filled) data.set([...color, 255], (y * width + x) * 4)
      }
    return placeRaster({ width, height, data }, frame, area)
  },
})

const result = await createPipeline(pipeline, { scripts }).run(psd, {
  renderer,
  documentName: '活动_春日.psd',
})
if (result.status !== 'succeeded') throw new Error(JSON.stringify(result.diagnostics))
const output = fileURLToPath(new URL('../dist/demo/', import.meta.url))
for (const artifact of result.artifacts) {
  const file = resolve(output, artifact.name)
  const pixels = await decodeImage(artifact.data)
  if (pixels.width !== artifact.width || pixels.height !== artifact.height) throw new Error(file)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, artifact.data)
  console.log(artifact.name, pixels.width + ' × ' + pixels.height)
}
console.log('离线示例输出目录', output)
