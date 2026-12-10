import type { ShaderDiagnostic } from './ShaderDiagnostic.js';

/** Immutable CPU-only evidence for a real native render/compute pipeline preparation. */
export interface PipelineReport {
  readonly status: 'ready' | 'failed';
  readonly pipelineKey: string;
  readonly deviceGeneration: string | number;
  readonly diagnostics: readonly ShaderDiagnostic[];
  readonly messageCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly infoCount: number;
}
/** Actual native pipeline failure with admitted CPU evidence, without retaining the native descriptor or device. */
export class PipelineCompilationError extends Error {
  readonly pipelineReport: PipelineReport;
  readonly diagnostic: ShaderDiagnostic;
  readonly code: string;
  /**
   * @param report Failed immutable report whose first error is the primary cause.
   * @throws TypeError for a contradictory ready report.
   */
  constructor(report: PipelineReport) {
    const primary = report.diagnostics.find((item) => item.severity === 'error');
    if (report.status !== 'failed' || primary === undefined) {
      throw new TypeError('Pipeline error requires a failed report with an error diagnostic.');
    }
    super(primary.message);
    this.name = 'PipelineCompilationError';
    this.pipelineReport = report;
    this.diagnostic = primary;
    this.code = primary.code;
    Object.freeze(this);
  }
}
/**
 * Publish admitted CPU pipeline diagnostics, without recapturing rows at internal layers.
 * @param identity Actual native pipeline key and immutable device generation.
 * @param status Native preparation outcome.
 * @param rows Already admitted immutable diagnostics in report order.
 * @returns Frozen independent report container/counts.
 * @throws TypeError if error diagnostics contradict the stated outcome.
 */
export function createPipelineReport(
  identity: { readonly pipelineKey: string; readonly deviceGeneration: string | number },
  status: 'ready' | 'failed',
  rows: readonly ShaderDiagnostic[] = []
): PipelineReport {
  const diagnostics = Object.freeze(rows.slice());
  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  for (const row of diagnostics) {
    if (row.severity === 'error') {
      errorCount++;
    } else if (row.severity === 'warning') {
      warningCount++;
    } else if (row.severity === 'info') {
      infoCount++;
    }
  }
  if ((status === 'failed') !== errorCount > 0) {
    throw new TypeError('Pipeline status contradicts its error diagnostics.');
  }
  return Object.freeze({
    status,
    pipelineKey: identity.pipelineKey,
    deviceGeneration: identity.deviceGeneration,
    diagnostics,
    messageCount: diagnostics.length,
    errorCount,
    warningCount,
    infoCount,
  });
}
