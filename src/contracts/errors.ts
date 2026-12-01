/**
 * Unified error type for all contract validation failures.
 *
 * Every parser or canonicalization failure throws this class with a specific
 * message that includes the field path and the offending value.
 */
export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractError';
  }
}
