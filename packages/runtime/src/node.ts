import { readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parsePipeline, type Pipeline } from '@photoshop-pipeline/core'
import type { PipelineScript } from './index.js'

/** Opt in to executing a trusted pipeline's local MJS. This is not a sandbox. */
export async function loadTrustedPipeline(path: string): Promise<{
  pipeline: Pipeline
  scripts: Record<string, PipelineScript>
}> {
  const yamlFile = await realpath(path)
  const pipeline = parsePipeline(await readFile(yamlFile, 'utf8'))
  const scripts: Record<string, PipelineScript> = {}
  if (pipeline.script) {
    const root = dirname(yamlFile)
    const file = await realpath(resolve(root, pipeline.script))
    const local = relative(root, file)
    if (isAbsolute(local) || local.split(sep)[0] === '..' || !file.endsWith('.mjs')) {
      throw new Error('Expected a local .mjs under the pipeline directory')
    }
    const script = await import(pathToFileURL(file).href)
    if (typeof script.validate !== 'function' && typeof script.variables !== 'function') {
      throw new Error('Script must export validate or variables')
    }
    scripts[pipeline.script] = script
  }
  return { pipeline, scripts }
}
