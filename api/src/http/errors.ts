export interface AppErrorOptions {
  details?: unknown;
  headers?: Record<string, string>;
  cause?: unknown;
}

/** An expected, client-facing error. The error handler turns this into the standard error envelope. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly headers?: Record<string, string>;

  constructor(status: number, code: string, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = options.details;
    this.headers = options.headers;
  }
}

/** A single-field validation failure using the standard VALIDATION_ERROR details shape. */
export function validationError(field: string, message: string): AppError {
  return new AppError(400, 'VALIDATION_ERROR', 'Request validation failed.', {
    details: { fields: [{ path: field, message }] },
  });
}
