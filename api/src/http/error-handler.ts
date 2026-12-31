import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from '../logger';
import { AppError } from './errors';
import { toFieldIssues } from './validate';

interface BodyParserError {
  type?: string;
  status?: number;
  statusCode?: number;
  message?: string;
}

/**
 * Converts every thrown value into the standard error envelope:
 * { error: { code, message, details?, requestId } }.
 * Unexpected errors are logged server-side and returned as a generic 500.
 */
export function errorHandler(error: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error);
    return;
  }

  let appError: AppError;

  if (error instanceof AppError) {
    appError = error;
  } else if (error instanceof ZodError) {
    appError = new AppError(400, 'VALIDATION_ERROR', 'Request validation failed.', {
      details: { fields: toFieldIssues(error, 'body') },
    });
  } else {
    const candidate = (typeof error === 'object' && error !== null ? error : {}) as BodyParserError;
    if (candidate.type === 'entity.too.large') {
      appError = new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.');
    } else if (candidate.type === 'entity.parse.failed' || (error instanceof SyntaxError && candidate.status === 400)) {
      appError = new AppError(400, 'VALIDATION_ERROR', 'Malformed JSON body.');
    } else if (candidate.type === 'charset.unsupported' || candidate.type === 'encoding.unsupported') {
      appError = new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported request encoding.');
    } else {
      logger.error('http.unhandled_error', {
        requestId: req.requestId,
        method: req.method,
        path: req.originalUrl.split('?')[0],
        error,
      });
      appError = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side. Please try again.');
    }
  }

  if (appError.headers) {
    for (const [name, value] of Object.entries(appError.headers)) {
      res.setHeader(name, value);
    }
  }

  res.status(appError.status).json({
    error: {
      code: appError.code,
      message: appError.message,
      ...(appError.details !== undefined ? { details: appError.details } : {}),
      requestId: req.requestId,
    },
  });
}
