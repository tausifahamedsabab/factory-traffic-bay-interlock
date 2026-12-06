export type DomainErrorCode =
  | 'INVALID_SIGNAL_TRANSITION'
  | 'CONFLICTING_GREEN_SIGNAL'
  | 'JUNCTION_NOT_FOUND'
  | 'JUNCTION_ALREADY_EXISTS'
  | 'INVALID_JUNCTION_STATE'
  | 'CONTROLLER_UNSAFE'
  | 'TRANSITION_IN_PROGRESS'
  | 'TRANSITION_NOT_DUE'
  | 'DUPLICATE_EVENT'
  | 'STALE_SEQUENCE_NUMBER'
  | 'VEHICLE_NOT_QUEUED'
  | 'VEHICLE_ALREADY_QUEUED'
  | 'QUEUE_INVARIANT_VIOLATION';

export class DomainError extends Error {
  public readonly code: DomainErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: DomainErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export function isDomainError(error: unknown): error is DomainError {
  return error instanceof DomainError;
}
