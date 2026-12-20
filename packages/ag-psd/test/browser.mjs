// Served by scripts/test-browser.mjs to exercise the public browser bundles.
import { psdRenderer, readPsd, initializeCanvas } from './ag-psd.mjs'
import { parsePipeline, createPipeline } from './pipeline.mjs'

const load = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer())

export async function exercisePsd(fixtures) {
  if (typeof document === 'undefined') initializeCanvas((w, h) => new OffscreenCanvas(w, h))
  for (const { url, yaml } of fixtures) {
    const psd = readPsd(await load(url), {
      useRawData: true,
      skipThumbnail: true,
      skipCompositeImageData: true,
    })
    const pipeline = parsePipeline(yaml)
    const runtime = createPipeline(pipeline)
    const { status, targets } = await runtime.validate(psd)
    if (status !== 'succeeded' || targets.length !== pipeline.outputs.length)
      throw new Error('PSD validation failed')

    const engine = {
      render() {
        throw new Error('Unexpected engine call')
      },
    }
    const unsupported = { ...pipeline.outputs[0], prepare: [{ merge: true }] }
    const rejected = await createPipeline({ ...pipeline, outputs: [unsupported] }).run(psd, {
      renderer: psdRenderer(psd, engine),
    })
    if (rejected.status !== 'unsupported') throw new Error('PSD and runtime error classes differ')
  }
}
