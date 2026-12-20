// Node-side node:test wrapper for the shared receipt-bridge review scenario.
import test from 'node:test'
import * as core from '@photoshop-pipeline/core'
import * as runtime from '@photoshop-pipeline/runtime'
import { psdRenderer } from '../dist/index.js'
import { runReceiptReview, verifyReceiptReview } from './receipt-browser-review.mjs'

test('controlled PsdEngine receipt bridge matches the fixed expectations in Node', async () => {
  const outcome = await runReceiptReview({ ...core, ...runtime, psdRenderer })
  verifyReceiptReview(outcome, 'Node')
})
