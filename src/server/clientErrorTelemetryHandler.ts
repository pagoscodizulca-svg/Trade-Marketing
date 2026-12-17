import type { Request, Response } from 'express';
import { z } from 'zod';
import { serverLogger, type Logger } from './logger';

export const CLIENT_ERROR_CATEGORIES = [
  'CHUNK_LOAD',
  'TYPE_ERROR',
  'RANGE_ERROR',
  'STORAGE_ERROR',
  'NETWORK_ERROR',
  'RENDER_ERROR',
] as const;

export type ClientErrorCategory = (typeof CLIENT_ERROR_CATEGORIES)[number];

export const CLIENT_ERROR_CODES = [
  'CHUNK_LOAD',
  'DOM_RECONCILE',
  'REALTIME_SUBSCRIBE',
  'STORAGE_BLOCKED',
  'TYPE_NULL_ACCESS',
  'RANGE_INVALID',
  'NETWORK_FETCH',
  'UNKNOWN_RENDER',
] as const;

export type ClientErrorDiagnosticCode = (typeof CLIENT_ERROR_CODES)[number];

function sanitizeIdentifierToken(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(trimmed)) return undefined;
  return trimmed.slice(0, maxLen) || undefined;
}

/**
 * Normaliza una ruta de navegador para observabilidad sin PII ni tokens:
 * descarta querystring/fragmento y enmascara UUIDs o identificadores largos.
 */
export function sanitizeClientRoutePath(raw: unknown): string {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) return '/';
  const withoutOrigin = input.replace(/^https?:\/\/[^/?#]+/i, '');
  const pathOnly = withoutOrigin.split(/[?#]/)[0] || '/';
  const masked = pathOnly
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid')
    .replace(/\/[A-Za-z0-9_-]{20,}(?=\/|$)/g, '/:token')
    .replace(/[^A-Za-z0-9/_:-]/g, '')
    .replace(/\/{2,}/g, '/');
  const normalized = masked.startsWith('/') ? masked : `/${masked}`;
  return normalized.slice(0, 120) || '/';
}

function sanitizeShortToken(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._:/ -]/g, '').slice(0, maxLen);
  return cleaned || undefined;
}

export function classifyUserAgentPlatform(userAgent: unknown): string {
  const ua = typeof userAgent === 'string' ? userAgent : '';
  if (!ua) return 'unknown';
  if (/iphone|ipad|ipod/i.test(ua)) {
    if (/crios/i.test(ua)) return 'iOS-Chrome';
    if (/fxios/i.test(ua)) return 'iOS-Firefox';
    if (/safari/i.test(ua)) return 'iOS-Safari';
    return 'iOS-WebView';
  }
  if (/android/i.test(ua)) {
    if (/;\s*wv\)/i.test(ua) || /version\/[\d.]+.*chrome/i.test(ua)) return 'Android-WebView';
    if (/chrome/i.test(ua)) return 'Android-Chrome';
    if (/firefox/i.test(ua)) return 'Android-Firefox';
    return 'Android-Other';
  }
  if (/windows|macintosh|linux|cros/i.test(ua)) return 'Desktop';
  return 'Other';
}

export const clientErrorPayloadSchema = z.object({
  errorId: z
    .string()
    .trim()
    .regex(/^ERR-[A-Z0-9]{4,16}-[A-Z0-9]{4}$/),
  category: z.enum(CLIENT_ERROR_CATEGORIES),
  errorCode: z.enum(CLIENT_ERROR_CODES).optional(),
  errorName: z.string().max(40).optional(),
  componentHint: z.string().max(64).optional(),
  autoRecovered: z.boolean().optional(),
  routePath: z.string().max(240).optional().default('/'),
  section: z.string().max(64).optional(),
  buildId: z.string().max(64).optional(),
  chunkName: z.string().max(64).optional(),
  online: z.boolean().optional(),
  isChunkError: z.boolean().optional(),
  viewportWidth: z.number().int().min(0).max(10000).optional(),
});

export type ClientErrorTelemetryPayload = z.infer<typeof clientErrorPayloadSchema>;

/**
 * Endpoint ligero y sin PII para correlacionar códigos `ERR-*` mostrados en `ErrorBoundary`
 * con los logs estructurados del servidor (Render). Jamás recibe ni registra stack traces,
 * mensajes crudos, tokens ni datos personales.
 */
export function createClientErrorTelemetryHandler(deps?: { logger?: Logger }) {
  const logger = deps?.logger ?? serverLogger;

  return (req: Request, res: Response): void => {
    res.setHeader('Cache-Control', 'no-store');
    const parsed = clientErrorPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload de diagnóstico inválido.' });
      return;
    }

    const data = parsed.data;
    const safeErrorName = sanitizeIdentifierToken(data.errorName, 32);
    const safeComponentHint = sanitizeIdentifierToken(data.componentHint, 48);

    logger.error('client_ui_error_boundary', {
      errorId: data.errorId,
      category: data.category,
      ...(data.errorCode ? { errorCode: data.errorCode } : {}),
      ...(safeErrorName ? { errorName: safeErrorName } : {}),
      ...(safeComponentHint ? { componentHint: safeComponentHint } : {}),
      ...(typeof data.autoRecovered === 'boolean' ? { autoRecovered: data.autoRecovered } : {}),
      routePath: sanitizeClientRoutePath(data.routePath),
      section: sanitizeShortToken(data.section, 48) ?? 'global',
      buildId: sanitizeShortToken(data.buildId, 48) ?? 'unknown',
      ...(data.chunkName ? { chunkName: sanitizeShortToken(data.chunkName, 48) } : {}),
      isChunkError: Boolean(data.isChunkError || data.category === 'CHUNK_LOAD'),
      ...(typeof data.online === 'boolean' ? { online: data.online } : {}),
      ...(typeof data.viewportWidth === 'number' ? { viewportWidth: data.viewportWidth } : {}),
      clientPlatform: classifyUserAgentPlatform(req.headers['user-agent']),
    });

    res.status(204).end();
  };
}

export const defaultClientErrorTelemetryHandler = createClientErrorTelemetryHandler();
