// Small HTTP helpers: typed errors, input coercion, SQLite error translation.
import type { NextFunction, Request, Response } from 'express';

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const bad = (msg: string) => new HttpError(400, msg);
export const notFound = (what: string) => new HttpError(404, `${what} not found`);

type Handler = (req: Request, res: Response) => unknown;
/** Wraps a sync/async handler so thrown errors reach the error middleware. */
export const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  try {
    const out = fn(req, res);
    if (out instanceof Promise) out.catch(next);
  } catch (e) {
    next(e);
  }
};

export function reqStr(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v.trim()) throw bad(`${field} is required`);
  return v.trim();
}
export function optStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}
export function optInt(v: unknown, field: string): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n)) throw bad(`${field} must be a whole number`);
  return n;
}
export function reqInt(v: unknown, field: string): number {
  const n = optInt(v, field);
  if (n === null) throw bad(`${field} is required`);
  return n;
}
export function bool01(v: unknown, dflt = 1): number {
  if (v === undefined || v === null || v === '') return dflt;
  return v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0;
}
export const idParam = (req: Request) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n)) throw bad('Invalid id');
  return n;
};

/** Translates thrown errors (incl. SQLite constraints) into readable JSON responses. */
export function errorMiddleware(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  const e = err as { code?: string; message?: string };
  const code = e?.code ?? '';
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    const col = /UNIQUE constraint failed: \w+\.(\w+)/.exec(e.message ?? '')?.[1];
    return res.status(409).json({ error: col ? `That ${col.replace(/_/g, ' ')} is already in use` : 'Duplicate record' });
  }
  if (code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
    return res.status(409).json({ error: 'This record is linked to other records (or references a missing record). Archive it instead, or remove the links first.' });
  }
  if (code === 'SQLITE_CONSTRAINT_CHECK' || code === 'SQLITE_CONSTRAINT_NOTNULL') {
    return res.status(400).json({ error: `Invalid value: ${e.message}` });
  }
  if (code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large (max 20 MB)' });
  // Other multer upload-shape errors (extra files, unexpected field name, too many parts).
  if ((err as Error)?.name === 'MulterError') {
    return res.status(400).json({ error: code === 'LIMIT_UNEXPECTED_FILE' || code === 'LIMIT_FILE_COUNT'
      ? 'Upload exactly one file in the "file" field' : `Invalid upload (${code || 'bad multipart request'})` });
  }
  // express.json / body-parser errors carry their own client status (400 malformed JSON, 413 too large, 415 charset).
  const parser = err as { type?: string; status?: number; expose?: boolean };
  if (typeof parser?.type === 'string' && parser.expose && parser.status && parser.status >= 400 && parser.status < 500) {
    const msg = parser.type === 'entity.parse.failed' ? 'Request body is not valid JSON'
      : parser.type === 'entity.too.large' ? 'Request body is too large (max 1 MB)' : 'Invalid request body';
    return res.status(parser.status).json({ error: msg });
  }
  if (err instanceof Error && /must be a valid date/.test(err.message)) return res.status(400).json({ error: err.message });
  console.error(err);
  return res.status(500).json({ error: 'Internal error. The details are in the Property Hub console window.' });
}

// ---- input limits -----------------------------------------------------------

/** Short single-line fields (names, codes, titles); everything else is treated as free text. */
const SHORT_FIELDS = new Set([
  'name', 'title', 'code', 'asset_code', 'display_name', 'ref', 'serial_no', 'category', 'team', 'role_label',
  'email', 'provider_name', 'inspector_name', 'operator_name', 'section', 'link_role',
]);
export const MAX_SHORT_TEXT = 200;
export const MAX_LONG_TEXT = 20000;

/** Rejects over-long strings anywhere in a request body (JSON or multipart text fields). */
export function checkTextLimits(body: unknown, at = ''): void {
  if (typeof body === 'string') return;
  if (Array.isArray(body)) { body.forEach((v, i) => checkTextLimits(v, `${at}[${i}]`)); return; }
  if (!body || typeof body !== 'object') return;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const field = at ? `${at}.${k}` : k;
    if (typeof v === 'string') {
      const max = SHORT_FIELDS.has(k) ? MAX_SHORT_TEXT : MAX_LONG_TEXT;
      if (v.length > max) throw bad(`${k.replace(/_/g, ' ')} is too long (${v.length} characters; maximum ${max})`);
    } else if (v && typeof v === 'object') {
      checkTextLimits(v, field);
    }
  }
}
export const textLimits = (req: Request, _res: Response, next: NextFunction) => {
  try { checkTextLimits(req.body); next(); } catch (e) { next(e); }
};

// ---- local-only request guard --------------------------------------------------

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
function hostnameOf(value: string): string | null {
  try { return new URL(value.includes('://') ? value : `http://${value}`).hostname.toLowerCase(); } catch { return null; }
}
/**
 * The app has no login and listens on 127.0.0.1 only. This blocks DNS-rebinding (a web page whose
 * hostname resolves to 127.0.0.1) and cross-site form/upload posts from other web pages:
 * the Host must be a loopback name, and state-changing requests from a browser must come from
 * a loopback origin.
 */
export const localOnly = (req: Request, res: Response, next: NextFunction) => {
  const host = hostnameOf(req.headers.host ?? '');
  if (!host || !LOOPBACK.has(host)) {
    return res.status(403).json({ error: 'Property Hub only accepts requests addressed to 127.0.0.1 or localhost.' });
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const o = origin === 'null' ? null : hostnameOf(origin);
      if (!o || !LOOPBACK.has(o)) return res.status(403).json({ error: 'Cross-site request refused.' });
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).json({ error: 'Cross-site request refused.' });
  }
  next();
};
