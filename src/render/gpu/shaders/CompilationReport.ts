import type { ShaderDiagnostic, ShaderStage } from './ShaderDiagnostic.js';

/** Immutable CPU report; this records evidence, not an invented successful native compilation. */
export interface CompilationReport {
  readonly status: 'ready' | 'failed';
  readonly moduleKey: string;
  readonly stage: ShaderStage;
  readonly deviceGeneration: string | number;
  readonly diagnostics: readonly ShaderDiagnostic[];
  readonly messageCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly infoCount: number;
}
/** Already admitted diagnostic rows; unknown diagnostics must first cross createShaderDiagnostic. */
export interface CompilationReportOptions {
  readonly status: 'ready' | 'failed';
  readonly moduleKey: string;
  readonly stage: ShaderStage;
  readonly deviceGeneration: string | number;
  readonly diagnostics?: readonly ShaderDiagnostic[];
}

/** Known compiler failure carrying an already admitted immutable CPU report, never a native module. */
export class ShaderCompilationError extends Error {
  readonly compilationReport: CompilationReport;
  readonly code: string;
  readonly diagnostic: ShaderDiagnostic;
  /**
   * @param message Concrete native/compiler error message.
   * @param report Failed immutable report from the real compiler boundary.
   * @throws TypeError for a contradictory ready report.
   */
  constructor(message: string, report: CompilationReport) {
    super(message);
    if (report.status !== 'failed') {
      throw new TypeError('A compilation error requires a failed report.');
    }
    this.name = 'ShaderCompilationError';
    this.compilationReport = report;
    this.diagnostic = report.diagnostics.find((item) => item.severity === 'error')!;
    this.code = this.diagnostic.code;
    Object.freeze(this);
  }
}

/**
 * Merge admitted immutable diagnostic rows without cloning/revalidating each row at another internal layer.
 * @param groups Diagnostic arrays in deterministic CPU/GPU/capability order, with omitted groups allowed.
 * @returns New frozen array retaining the already immutable rows.
 * @throws TypeError if a supplied group is not an array.
 */
export function mergeCompilationDiagnostics(
  ...groups: readonly (readonly ShaderDiagnostic[] | undefined)[]
): readonly ShaderDiagnostic[] {
  const diagnostics: ShaderDiagnostic[] = [];
  for (const group of groups) {
    if (group === undefined) {
      continue;
    }
    if (!Array.isArray(group)) {
      throw new TypeError('Compilation diagnostic group must be an array.');
    }
    diagnostics.push(...group);
  }
  return Object.freeze(diagnostics);
}

/**
 * Count admitted diagnostics and publish a detached report container with a consistent ready/failed state.
 * @param options Prepared module identity, stage, device generation and rows admitted by createShaderDiagnostic.
 * @returns Frozen report retaining only CPU data; source and native acceptance remain independently verifiable.
 * @throws TypeError when a ready report has errors or a failed report lacks an error diagnostic.
 */
export function createCompilationReport(options: CompilationReportOptions): CompilationReport {
  const diagnostics = Object.freeze((options.diagnostics ?? []).slice());
  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === 'error') {
      errorCount++;
    } else if (diagnostic.severity === 'warning') {
      warningCount++;
    } else if (diagnostic.severity === 'info') {
      infoCount++;
    }
  }
  if (options.status === 'failed' && errorCount === 0) {
    throw new TypeError('A failed compilation report requires an error diagnostic.');
  }
  if (options.status === 'ready' && errorCount !== 0) {
    throw new TypeError('A ready compilation report cannot contain errors.');
  }
  return Object.freeze({
    status: options.status,
    moduleKey: options.moduleKey,
    stage: options.stage,
    deviceGeneration: options.deviceGeneration,
    diagnostics,
    messageCount: diagnostics.length,
    errorCount,
    warningCount,
    infoCount,
  });
}
