import type { Locator, Pipeline, SelectionCandidate } from '../src/schema.js'
import type { IndexedLayer, LayerRef } from '../src/document.js'

/**
 * Compile-only contract: refs returned by the SDK can be reused verbatim in a
 * full Pipeline object. Checked by `pnpm typecheck`; no emit, no runtime import.
 */
declare const candidate: SelectionCandidate
declare const indexed: IndexedLayer

const ref: LayerRef = candidate.ref
const within: Locator = { name: '辅助', ref }
const exclude: Locator[] = [{ path: '版面/辅助', ref: indexed.ref }]
const pipeline = {
  id: 'typed',
  outputs: [{ id: 'icon', name: '图标', within, excludeSubtrees: exclude, file: 'icon.png' }],
} satisfies Pipeline

export type RefContractPipeline = typeof pipeline
