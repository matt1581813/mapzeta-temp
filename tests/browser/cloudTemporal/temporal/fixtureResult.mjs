/** Keep diagnostic evidence beside the error: ShaderDiagnosticError is deliberately frozen.
 * @param {unknown} error Original shader, native, or fixture failure.
 * @param {object} [evidence] Partial case results and the actual cleanup ledger.
 * @returns {{error: string, evidence: object}} Cloneable Worker failure envelope without mutating the error.
 */
export function createFixtureFailure(error, evidence) {
  return {
    error: error?.stack ?? String(error),
    evidence: {
      ...error?.evidence,
      ...evidence,
      diagnostic: error?.diagnostic ?? evidence?.diagnostic ?? error?.evidence?.diagnostic,
    },
  };
}
