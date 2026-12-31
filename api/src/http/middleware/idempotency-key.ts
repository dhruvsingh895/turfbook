import type { RequestHandler } from 'express';
import { validationError } from '../errors';

const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{8,255}$/;

/**
 * Reads and validates the Idempotency-Key header (8-255 printable non-space
 * ASCII characters) and stores it in res.locals.idempotencyKey.
 */
export const requireIdempotencyKey: RequestHandler = (req, res, next) => {
  const value = req.get('Idempotency-Key');
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    return next(
      validationError(
        'Idempotency-Key',
        'Idempotency-Key header is required and must be 8 to 255 printable ASCII characters without spaces.',
      ),
    );
  }
  res.locals.idempotencyKey = value;
  next();
};
