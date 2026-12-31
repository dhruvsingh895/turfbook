export interface PgErrorLike {
  code?: string;
  constraint?: string;
  detail?: string;
  message?: string;
}

/** Narrow an unknown thrown value to a PostgreSQL error with the given SQLSTATE (and optional constraint name). */
export function isPgError(error: unknown, code: string, constraint?: string): error is PgErrorLike {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as PgErrorLike;
  if (candidate.code !== code) return false;
  return constraint === undefined || candidate.constraint === constraint;
}
