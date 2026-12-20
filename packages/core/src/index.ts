import { parseDocument } from 'yaml'
import { pipelineSchema, type Pipeline } from './schema.js'

export * from './schema.js'
export * from './plan.js'
export * from './document.js'
export type { Psd, Layer } from 'ag-psd'

export function parsePipeline(source: string): Pipeline {
  const doc = parseDocument(source, { strict: true, uniqueKeys: true })
  const error = doc.errors[0] ?? doc.warnings[0]
  if (error) throw error
  return pipelineSchema.parse(doc.toJS({ maxAliasCount: 50 }))
}
