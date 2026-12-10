/** Local waiting-policy rejection, distinct from a failed HTTP request or decoder. */
export class ResourceAdmissionError extends Error {
  readonly retryable = true;

  /**
   * Describe why work was removed before native execution; retry remains the demand owner's decision.
   * @param reason priority-capacity for ordinary displacement, queue-resized for an explicit policy shrink.
   * @returns A retryable local error, with no implied network or decoder attempt.
   */
  constructor(readonly reason: 'priority-capacity' | 'queue-resized') {
    super(
      reason === 'queue-resized'
        ? 'Resource waiting queue was resized.'
        : 'Resource waiting priority capacity is full.'
    );
    this.name = 'ResourceAdmissionError';
  }
}
