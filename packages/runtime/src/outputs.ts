import type { Output, Pipeline, PlannedTarget } from '@photoshop-pipeline/core'
import type { Edit, ImageFormat } from '@photoshop-pipeline/image'

export type Variables = Record<string, string | number>

export interface FilePlan {
  name: string
  format: ImageFormat
  quality?: number
}
interface Branch {
  edits: Edit[]
  files: FilePlan[]
}
export interface ExportPlan {
  target: PlannedTarget
  common: Edit[]
  branches: Branch[]
}

function expand(pipeline: Pipeline, edits: Output['edit']): Edit[] {
  return (edits ?? []).flatMap((step) => ('preset' in step ? pipeline.presets![step.preset] : [step]))
}

function parts(edits: Edit[]): number {
  return edits.reduce(
    (count, step) => ('split' in step ? count * (step.split.columns ?? 1) * (step.split.rows ?? 1) : count),
    1,
  )
}

function filename(template: string, vars: Variables): string {
  const name = template.replace(/\{([^{}]+)\}/g, (_, key: string) => {
    const value = vars[key]
    if (!Object.hasOwn(vars, key) || !['string', 'number'].includes(typeof value)) {
      throw new Error('Missing variable {' + key + '}')
    }
    if (/[/\\]/.test(String(value))) throw new Error('Path separator in {' + key + '}')
    return String(value)
  })
  for (const segment of name.split('/')) {
    if (
      !segment ||
      /[\\:*?"<>|{}\u0000-\u001f]|[. ]$/.test(segment) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(segment)
    ) {
      throw new Error('Invalid output path: ' + name)
    }
  }
  return name
}

// Resolve the entire output set, including tile indices, before requesting pixels.
export function planFiles(
  pipeline: Pipeline,
  targets: PlannedTarget[],
  variables: Variables = {},
): ExportPlan[] {
  const seen = new Set<string>()
  const directories = new Set<string>()
  return targets.map((target) => {
    const { output, index } = target
    const common = expand(pipeline, output.edit)
    const branches = (output.variants ?? [{ file: output.file! }]).map((variant) => {
      const edits = expand(pipeline, variant.edit)
      const count = parts(common) * parts(edits)
      if (count > 10_000) throw new Error('Too many tiles for ' + output.id)
      const files = Array.from({ length: count }, (_, i) => {
        const name = filename(variant.file, {
          ...variables,
          id: output.id,
          name: target.name,
          index,
          part: i + 1,
        })
        const key = name.normalize('NFC').toLowerCase()
        if (seen.has(key)) throw new Error('Duplicate output path: ' + name)
        if (directories.has(key)) throw new Error('Output path is also a directory: ' + name)
        for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) {
          const dir = key.slice(0, i)
          if (seen.has(dir)) throw new Error('Output path is also a directory: ' + dir)
          directories.add(dir)
        }
        seen.add(key)
        const format: ImageFormat = /\.png$/i.test(name) ? 'png' : /\.webp$/i.test(name) ? 'webp' : 'jpeg'
        return { name, format, quality: variant.quality ?? output.quality }
      })
      return { edits, files }
    })
    return { target, common, branches }
  })
}
