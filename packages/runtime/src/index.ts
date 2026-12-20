import {
  parsePipeline,
  pipelineSchema,
  planPipeline,
  watchDocument,
  type Diagnostic,
  type Pipeline,
  type Plan,
  type Psd,
} from '@photoshop-pipeline/core'
import { applyEdits, assertRaster, encodeImage, type PixelResolution, type Raster } from '@photoshop-pipeline/image'
import { planFiles, type ExportPlan, type Variables } from './outputs.js'
import { RenderDiagnosticError } from './diagnostics.js'
import { UnsupportedRenderError, validRenderArea } from './rasters.js'
import { renderRequest, type Renderer } from './renderer.js'
import { scriptDocument, type ReadonlyDocument } from './script.js'
import {
  appendFailedRecord, decideColor, engineCodeOf, failedEvidenceFrom,
  normalizeEvidence, safeDocumentChangeReason, safeFailureReasonFor, snapshotColorPolicy, SKIPPED_RECORD,
  COLOR_CONVERSION_FAILED, COLOR_INVALID_EVIDENCE, COLOR_INVALID_PROFILE, INVALID_COLOR_POLICY,
  type ColorEvidence, type ColorPolicy, type ColorRecord,
} from './color-evidence.js'

export { createRenderer, type RenderedRaster, type Renderer, type RenderRequest } from './renderer.js'
export {
  COLOR_CONVERSION_FAILED, COLOR_INVALID_EVIDENCE, COLOR_INVALID_PROFILE, INVALID_COLOR_POLICY,
  checkColorPolicy, decideColor, normalizeEvidence, failedEvidenceFrom, appendFailedRecord,
  type ColorEvidence, type ColorPolicy, type ColorRecord,
} from './color-evidence.js'
export type { LayerRef, Rect, RenderAction } from '@photoshop-pipeline/core'
export type { Raster } from '@photoshop-pipeline/image'
export { assertRenderArea, placeRaster, UnsupportedRenderError } from './rasters.js'
export { RenderDiagnosticError } from './diagnostics.js'
export { planFiles, type ExportPlan, type Variables } from './outputs.js'

type Awaitable<T> = T | Promise<T>
export interface ScriptContext {
  readonly psd: ReadonlyDocument
  readonly documentName?: string
  variables: Variables
}
export interface PipelineScript {
  validate?(ctx: ScriptContext): Awaitable<Diagnostic[]>
  variables?(ctx: ScriptContext): Awaitable<Variables>
}

export interface PipelineOptions {
  scripts?: Record<string, PipelineScript>
}
export interface ValidationOptions {
  variables?: Variables
  documentName?: string
}
export interface RunOptions extends ValidationOptions {
  renderer?: Renderer
  color?: ColorPolicy
}
export interface Artifact {
  name: string
  mediaType: string
  width: number
  height: number
  data: Uint8Array
  targetIndex?: number
}
export interface Result extends Plan {
  status: 'succeeded' | 'rejected' | 'unsupported' | 'failed'
  artifacts: Artifact[]
  colors?: ColorRecord[]
}

function problem(plan: Plan, status: Result['status'], code: string, reason: unknown): Result {
  const message = reason instanceof Error ? reason.message : String(reason)
  return {
    ...plan,
    status,
    artifacts: [],
    diagnostics: [...plan.diagnostics, { severity: 'error', code, message }],
  }
}

/** 90°/270° rotations exchange the output axes and therefore the density axes. */
function rotatedResolution(
  resolution: PixelResolution | undefined,
  edits: ExportPlan['common'],
): PixelResolution | undefined {
  if (!resolution) return undefined
  const quarterTurns = edits.reduce(
    (count, step) => ('rotate' in step && (step.rotate === 90 || step.rotate === 270) ? count + 1 : count),
    0,
  )
  return quarterTurns % 2 ? { x: resolution.y, y: resolution.x } : resolution
}

async function exportTarget(
  frame: Raster,
  job: ExportPlan,
  artifacts: Artifact[],
  decision?: 'srgb' | 'assumed-srgb' | 'unmarked',
  targetIndex?: number,
): Promise<void> {
  const common = job.common.length ? await applyEdits(frame, job.common) : [frame]
  const inherited = rotatedResolution(job.target.sourceResolution, job.common)
  for (const { edits, files } of job.branches) {
    const branch = rotatedResolution(inherited, edits)
    let position = 0
    for (const original of common) {
      const images = edits.length ? await applyEdits(original, edits) : [original]
      for (const image of images) {
        const { name, format, quality } = files[position++]
        // The same fourth parameter carries #4 density and #5 declaration.
        const color: 'srgb' | 'unmarked' | undefined =
          decision === 'srgb' || decision === 'assumed-srgb' ? 'srgb' : decision === 'unmarked' ? 'unmarked' : undefined
        const png = format === 'png' && (branch || color) ? { ...(branch ? { resolution: branch } : {}), ...(color ? { color } : {}) } : undefined
        const data = await encodeImage(image, format, quality, png)
        artifacts.push({
          name, mediaType: 'image/' + format, width: image.width, height: image.height, data,
          ...(targetIndex === undefined ? {} : { targetIndex }),
        })
      }
    }
  }
}

/** Attach accumulated colour records and diagnostics to every early return. */
function withColors<T extends { diagnostics: unknown[] }>(result: T, records: ColorRecord[] | undefined): T {
  return records ? { ...result, colors: records } : result
}

function hasContent(image: Raster): boolean {
  for (let i = 3; i < image.data.length; i += 4) if (image.data[i]) return true
  return false
}

function validDiagnostic(value: Diagnostic): boolean {
  return (
    value &&
    typeof value.code === 'string' &&
    typeof value.message === 'string' &&
    ['info', 'warning', 'error'].includes(value.severity)
  )
}

export function createPipeline(source: string | Pipeline, options: PipelineOptions = {}) {
  const definition = typeof source === 'string' ? parsePipeline(source) : pipelineSchema.parse(source)
  async function invoke(run: boolean, psd: Psd, settings: RunOptions): Promise<Result> {
    const { variables: values, documentName, renderer } = settings
    // Validate the caller's raw policy structure first, then freeze its plain
    // values once before any validation or await: one run uses one immutable
    // policy even if the caller's object is mutated while a render is pending.
    const raw = settings.color
    const { policy: color, issue: policyIssue } = snapshotColorPolicy(raw)
    // A returned target can expose its output definition. Isolate it from later runs.
    const pipeline = structuredClone(definition)
    const plan = planPipeline(pipeline, psd, { colorSource: run && raw !== undefined && !policyIssue })
    const { targets, diagnostics } = plan
    const records: ColorRecord[] | undefined = run && raw !== undefined ? [] : undefined
    const finish = <T extends Result>(result: T): T => withColors(result, records)
    for (const { area, name, layerId, output } of targets) {
      if (!validRenderArea(area))
        diagnostics.push({
          severity: 'error',
          code: 'UNSUPPORTED',
          message: 'Invalid or oversized render area for ' + name,
          layerId,
          outputId: output.id,
        })
    }
    let variables = { ...values }
    let metadata: ReadonlyDocument | undefined
    const context = (): ScriptContext => ({
      psd: (metadata ??= scriptDocument(psd)),
      documentName,
      variables: { ...variables },
    })
    const key = pipeline.script
    const script =
      key && options.scripts && Object.hasOwn(options.scripts, key) ? options.scripts[key] : undefined
    if (key && !script) return finish(problem(plan, 'unsupported', 'UNSUPPORTED', 'Script not registered: ' + key))
    const unchanged = !policyIssue && (script || (run && targets.length)) ? watchDocument(psd) : () => true
    const changed = () =>
      problem(plan, 'failed', 'DOCUMENT_CHANGED', 'Document changed during pipeline execution')
    try {
      if (policyIssue) {
        diagnostics.push({ severity: 'error', code: INVALID_COLOR_POLICY, message: policyIssue })
        return finish({ ...plan, status: 'rejected', artifacts: [] })
      }
      if (script && typeof script.validate !== 'function' && typeof script.variables !== 'function') {
        throw new Error('Script must export validate or variables')
      }
      if (script?.validate) {
        const issues = await script.validate(context())
        if (!unchanged()) return finish(changed())
        if (!Array.isArray(issues) || !issues.every(validDiagnostic))
          throw new Error('Invalid script diagnostics')
        diagnostics.push(...issues)
      }
    } catch (error) {
      return finish(problem(plan, 'failed', 'SCRIPT_ERROR', error))
    }
    const enabled = color !== undefined
    const errors = diagnostics.filter((d) => d.severity === 'error')
    const artifacts: Artifact[] = []
    if (errors.length) {
      const status = errors.some((d) => d.code === 'UNSUPPORTED') ? 'unsupported' : 'rejected'
      return finish({ ...plan, status, artifacts })
    }
    if (!run || !targets.length) return finish({ ...plan, status: 'succeeded', artifacts })

    try {
      if (script?.variables) {
        const derived = await script.variables(context())
        if (!unchanged()) return finish(changed())
        if (
          !derived ||
          typeof derived !== 'object' ||
          Array.isArray(derived) ||
          !Object.values(derived).every((value) => typeof value === 'string' || Number.isFinite(value))
        ) {
          throw new Error('Script variables must be a record of strings or finite numbers')
        }
        variables = { ...variables, ...derived }
      }
    } catch (error) {
      return finish(problem(plan, 'failed', 'SCRIPT_ERROR', error))
    }
    let jobs: ExportPlan[]
    try {
      jobs = planFiles(pipeline, targets, variables)
    } catch (error) {
      return finish(problem(plan, 'rejected', 'OUTPUT_NAME', error))
    }
    if (typeof renderer?.render !== 'function')
      return finish(problem(plan, 'unsupported', 'UNSUPPORTED', 'No renderer supplied'))

    /** Blocking colour diagnostic with target identity and a short reason. */
    const reportColor = (job: ExportPlan, index: number, verdict: ReturnType<typeof decideColor>): void => {
      const { output, layerId } = job.target
      const diagnostic = verdict.diagnostic
      if (!diagnostic) return
      diagnostics.push({
        severity: diagnostic.severity,
        code: diagnostic.code,
        message: diagnostic.code + ' for ' + output.id,
        outputId: output.id,
        layerId,
        path: `targets[${index}]`,
      })
    }

    for (const [index, job] of jobs.entries()) {
      const { output, name, layerId, area } = job.target
      const colorsEnabled = enabled
      try {
        if (colorsEnabled && job.target.colorSource === 'invalid') {
          const value: ColorEvidence = { state: 'failed', reason: COLOR_INVALID_PROFILE }
          records!.push({ targetIndex: index, evidence: value, decision: 'blocked' })
          diagnostics.push({
            severity: 'error', code: COLOR_INVALID_PROFILE, message: 'Invalid source ICC profile',
            outputId: output.id, layerId, path: `targets[${index}]`,
          })
          return finish({ ...plan, status: 'failed', artifacts: [] })
        }
        const raster = await renderer.render(renderRequest(job.target, colorsEnabled ? { target: 'srgb' } : undefined))
        assertRaster(raster)
        if (raster.width !== area.width || raster.height !== area.height) {
          throw new Error('Rendered dimensions do not match the requested area')
        }
        const value: ColorEvidence | undefined = colorsEnabled
          ? normalizeEvidence((raster as { colorEvidence?: unknown }).colorEvidence)
          : undefined
        const verdict = colorsEnabled ? decideColor(color!, value!, job.target.colorSource) : undefined
        // Hard failures and invalid receipts outrank onEmpty (RFC l.90).
        const failed = colorsEnabled && verdict!.diagnostic?.code === COLOR_CONVERSION_FAILED
        if (colorsEnabled && failed) {
          const evidence: ColorEvidence = value!.state === 'failed' ? value! : { state: 'failed', reason: COLOR_CONVERSION_FAILED }
          records!.push(...appendFailedRecord(records!, index, evidence).slice(records!.length))
          reportColor(job, index, verdict!)
          if (verdict!.diagnostic) {
            diagnostics[diagnostics.length - 1].message = safeFailureReasonFor(undefined, evidence)
          }
          return finish({ ...plan, status: 'failed', artifacts: [] })
        }
        if (colorsEnabled && verdict!.diagnostic?.code === COLOR_INVALID_EVIDENCE) {
          records!.push({ targetIndex: index, evidence: value!, decision: verdict!.decision })
          reportColor(job, index, verdict!)
          return finish({ ...plan, status: verdict!.status ?? 'failed', artifacts: [] })
        }
        // Only delivered targets enter the strict/report admission table;
        // skip and error must follow onEmpty even with no colour evidence.
        const admitted = output.onEmpty === 'export' || hasContent(raster)
        if (colorsEnabled && admitted && verdict!.blocked) {
          records!.push({ targetIndex: index, evidence: value!, decision: verdict!.decision })
          reportColor(job, index, verdict!)
          return finish({ ...plan, status: verdict!.status ?? 'failed', artifacts: [] })
        }
        if (!admitted) {
          const reject = output.onEmpty === 'error'
          diagnostics.push({
            code: 'EMPTY_LAYER',
            severity: reject ? 'error' : 'warning',
            outputId: output.id,
            layerId,
            message: 'No visible pixels: ' + name,
          })
          if (colorsEnabled) {
            records!.push(reject
              ? { targetIndex: index, evidence: value!, decision: 'blocked' }
              : SKIPPED_RECORD(index, value!))
          }
          if (reject) return finish({ ...plan, status: 'rejected', artifacts: [] })
          continue
        }
        if (colorsEnabled) {
          records!.push({ targetIndex: index, evidence: value!, decision: verdict!.decision })
          if (verdict!.diagnostic) reportColor(job, index, verdict!)
        }
        await exportTarget(
          raster, job, artifacts,
          verdict?.decision === 'srgb' || verdict?.decision === 'assumed-srgb' || verdict?.decision === 'unmarked'
            ? verdict.decision : undefined,
          colorsEnabled ? index : undefined,
        )
      } catch (error) {
        // #5/#6: one render can return both a text diagnostic error and a
        // failed colour receipt. Preserve every text location first, then add
        // exactly one colour failure and one failed / blocked record.
        const partial = failedEvidenceFrom(error)
        const code = (error as { code?: unknown })?.code
        const colorEvidence = (error as { colorEvidence?: unknown })?.colorEvidence
        const attached: ColorEvidence | undefined = colorsEnabled && colorEvidence !== undefined
          ? normalizeEvidence(colorEvidence) : undefined
        // Preserve a valid engine code from the error or its failed receipt;
        // never quote the raw engine message (it can hold a local PSD path).
        const engineCode = colorsEnabled
          ? engineCodeOf((error as { engineCode?: unknown })?.engineCode) ??
            engineCodeOf(partial && 'engineCode' in partial ? partial.engineCode : undefined) ??
            engineCodeOf(attached && 'engineCode' in attached ? attached.engineCode : undefined)
          : undefined
        // Only a genuinely malformed explicit colour field (normalizeEvidence's
        // COLOR_INVALID_EVIDENCE sentinel, or a contradiction with a known ICC
        // source) is an invalid colour result. Valid converted/already-srgb/
        // untagged/unknown receipts with real text errors keep their own verdict.
        const invalidReceipt = colorsEnabled && error instanceof RenderDiagnosticError &&
          colorEvidence !== undefined && attached?.state !== 'failed' &&
          (('reason' in attached! && attached!.reason === COLOR_INVALID_EVIDENCE) ||
            (job.target.colorSource === 'icc' && attached?.state === 'untagged'))
        const joint = colorsEnabled && (partial || code === COLOR_CONVERSION_FAILED ||
          (error instanceof RenderDiagnosticError && attached?.state === 'failed') || invalidReceipt)
        if (error instanceof RenderDiagnosticError) {
          diagnostics.push(
            ...error.diagnostics.map((item) => ({ ...item, outputId: output.id, ...(layerId ? { layerId } : {}) })),
          )
          if (!joint) return finish({ ...plan, status: error.status, artifacts: [] })
        }
        if (joint) {
          const found = partial ?? (attached?.state === 'failed' ? attached : undefined)
          // A raw receipt reason is untrusted; use the same short safe reason in
          // the record and the diagnostic, and keep the valid engine code.
          const reason = invalidReceipt && !found ? COLOR_INVALID_EVIDENCE : safeFailureReasonFor(error, found)
          const withReason = (item: ColorEvidence): ColorEvidence =>
            'reason' in item ? { ...item, reason, ...(engineCode ? { engineCode } : {}) }
              : { ...item, ...(engineCode ? { engineCode } : {}) }
          const evidence: ColorEvidence = found
            ? withReason(found)
            : { state: 'failed', reason, ...(engineCode ? { engineCode } : {}) }
          records!.push(...appendFailedRecord(records!, index, evidence).slice(records!.length))
          diagnostics.push({
            severity: 'error', code: invalidReceipt && !found ? COLOR_INVALID_EVIDENCE : COLOR_CONVERSION_FAILED,
            message: reason,
            outputId: output.id, layerId, path: `targets[${index}]`,
          })
          return finish({ ...plan, status: 'failed', artifacts: [] })
        }
        if (colorsEnabled && code === 'DOCUMENT_CHANGED') {
          diagnostics.push({
            severity: 'error', code: 'DOCUMENT_CHANGED', message: safeDocumentChangeReason((error as Error)?.message),
            outputId: output.id, layerId, path: `targets[${index}]`,
          })
          return finish({ ...plan, status: 'failed', artifacts: [] })
        }
        const message = error instanceof Error ? error.message : String(error)
        const unsupported = error instanceof UnsupportedRenderError
        diagnostics.push({
          code: unsupported ? 'UNSUPPORTED' : 'EXPORT_FAILED',
          severity: 'error',
          outputId: output.id,
          layerId,
          message,
        })
        return finish({ ...plan, status: unsupported ? 'unsupported' : 'failed', artifacts: [] })
      }
    }
    if (!unchanged()) return finish(changed())
    return finish({ ...plan, status: 'succeeded', artifacts })
  }
  return {
    validate: (psd: Psd, options: ValidationOptions = {}) => invoke(false, psd, options),
    run: (psd: Psd, options: RunOptions = {}) => invoke(true, psd, options),
  }
}
