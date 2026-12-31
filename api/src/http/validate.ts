import type { RequestHandler } from 'express';
import type { ZodError, ZodType } from 'zod';
import { AppError } from './errors';

export interface ValidationSchemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

interface FieldIssue {
  path: string;
  message: string;
}

export function toFieldIssues(error: ZodError, location: 'body' | 'query' | 'params'): FieldIssue[] {
  const fields: FieldIssue[] = [];
  for (const issue of error.issues) {
    if (issue.code === 'unrecognized_keys') {
      const keys = (issue as { keys?: string[] }).keys ?? [];
      for (const key of keys) {
        fields.push({ path: location === 'params' ? `params.${key}` : key, message: 'Unknown field.' });
      }
      continue;
    }
    const base = issue.path.map(String).join('.');
    const path = base ? (location === 'params' ? `params.${base}` : base) : location;
    fields.push({ path, message: issue.message });
  }
  return fields;
}

/**
 * Validates params/query/body and stores the parsed values in res.locals.params,
 * res.locals.query and res.locals.body. Unknown body fields are rejected by the
 * strict schemas, so clients cannot smuggle fields like `role`.
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req, res, next) => {
    const fields: FieldIssue[] = [];

    let params: unknown;
    if (schemas.params) {
      const result = schemas.params.safeParse(req.params);
      if (result.success) params = result.data;
      else fields.push(...toFieldIssues(result.error, 'params'));
    }

    let query: unknown;
    if (schemas.query) {
      const result = schemas.query.safeParse(req.query);
      if (result.success) query = result.data;
      else fields.push(...toFieldIssues(result.error, 'query'));
    }

    let body: unknown;
    if (schemas.body) {
      const result = schemas.body.safeParse(req.body === undefined ? {} : req.body);
      if (result.success) body = result.data;
      else fields.push(...toFieldIssues(result.error, 'body'));
    }

    if (fields.length > 0) {
      return next(
        new AppError(400, 'VALIDATION_ERROR', 'Request validation failed.', {
          details: { fields },
        }),
      );
    }

    if (schemas.params) res.locals.params = params;
    if (schemas.query) res.locals.query = query;
    if (schemas.body) res.locals.body = body;
    next();
  };
}
