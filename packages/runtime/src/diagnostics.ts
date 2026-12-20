import type { Diagnostic } from '@photoshop-pipeline/core'

/**
 * A renderer reports already-formed diagnostics for one target. The runtime
 * preserves their codes and locations, adding only the current output id.
 */
export class RenderDiagnosticError extends Error {
  readonly status: 'failed' | 'unsupported'
  readonly diagnostics: readonly Diagnostic[]

  constructor(status: 'failed' | 'unsupported', diagnostics: readonly Diagnostic[]) {
    super(diagnostics[0]?.message ?? status)
    this.name = 'RenderDiagnosticError'
    this.status = status
    this.diagnostics = diagnostics
  }
}
