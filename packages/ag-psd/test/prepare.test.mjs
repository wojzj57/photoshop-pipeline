import test from 'node:test'
import assert from 'node:assert/strict'
import { readPsd, writePsdUint8Array } from 'ag-psd'
import { parsePipeline } from '@photoshop-pipeline/core'
import { createPipeline } from '@photoshop-pipeline/runtime'
import { psdRenderer } from '../dist/index.js'

test('unsupported preparation on an empty group is reported before empty handling', async () => {
  const psd = readPsd(
    writePsdUint8Array({
      width: 3,
      height: 3,
      children: [{ name: 'Blank', children: [] }],
    }),
    { useRawData: true, skipCompositeImageData: true },
  )
  const renderer = psdRenderer(psd, {
    render() {
      throw new Error('Empty group should not be rendered')
    },
  })
  for (const action of ['merge', 'convertToSmartObject']) {
    const pipeline = parsePipeline(`id: empty-prepare
outputs:
  - id: a
    name: Blank
    with: document
    prepare: [{${action}: true}]
    file: a.png
`)
    const result = await createPipeline(pipeline).run(psd, { renderer })
    assert.equal(result.status, 'unsupported', action)
    assert.deepEqual(result.artifacts, [])
  }
})
