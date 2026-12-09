import React, { lazy } from 'react';
import {
  DEFAULT_TRADE_CACHE_PREFIXES,
  PRELOAD_RELOAD_GUARD_KEY,
  getCurrentBuildId,
  performCleanVersionReload,
} from './appVersionGuard';

export interface LazyWithRetryOptions {
  /** Nombre legible del módulo para diagnóstico y deduplicación del resguardo de recarga. */
  chunkName: string;
  /** Reintentos cortos antes de considerar fallo persistente de red/despliegue (default: 2). */
  retries?: number;
  /** Espera base en ms entre reintentos (default: 400ms -> 400ms, 1000ms). */
  baseDelayMs?: number;
  /** Si true (default), intenta una recarga limpia única tras agotar los reintentos. */
  autoReloadOnFailure?: boolean;
  /** Inyección para pruebas determinísticas. */
  sleep?: (ms: number) => Promise<void>;
  /** Inyección para pruebas determinísticas. */
  triggerReload?: (signature: string) => Promise<boolean>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof (t as { unref?: () => void }).unref === 'function') {
      (t as { unref: () => void }).unref();
    }
  });

/**
 * Etiqueta cualquier error lanzado directamente por `import()` dinámico como `ChunkLoadError`.
 * Esto garantiza detección 100 % confiable incluso en Safari iOS (`TypeError: Load failed`)
 * y Android WebView (`TypeError: Failed to fetch`) sin falsos positivos en llamadas API.
 */
export function tagAsChunkLoadError(err: unknown, chunkName: string): Error & { isChunkLoadError: true; chunkName: string } {
  const baseMessage =
    err instanceof Error && err.message
      ? err.message
      : typeof err === 'string' && err
        ? err
        : 'Failed to load dynamic module chunk';
  const wrapped = new Error(`ChunkLoadError (${chunkName}): ${baseMessage}`) as Error & {
    isChunkLoadError: true;
    chunkName: string;
    cause?: unknown;
  };
  wrapped.name = 'ChunkLoadError';
  wrapped.isChunkLoadError = true;
  wrapped.chunkName = chunkName;
  if (err !== undefined) {
    wrapped.cause = err;
  }
  return wrapped;
}

/**
 * Ejecuta un `import()` dinámico con reintentos cortos (micro-cortes 4G/supermercados)
 * y auto-recuperación limpia ante chunks obsoletos tras un despliegue en Render.
 */
export async function importWithChunkRetry<T>(
  importer: () => Promise<T>,
  options: LazyWithRetryOptions
): Promise<T> {
  const retries = Math.max(0, Math.min(4, options.retries ?? 2));
  const baseDelayMs = Math.max(50, options.baseDelayMs ?? 400);
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await importer();
    } catch (err) {
      lastError = err;
      // Si el navegador reporta offline explícito, no desperdiciar reintentos en espera larga
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        break;
      }
      if (attempt < retries) {
        const delay = Math.round(baseDelayMs * Math.pow(2.5, attempt));
        await sleep(delay);
      }
    }
  }

  const taggedError = tagAsChunkLoadError(lastError, options.chunkName);

  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  if (options.autoReloadOnFailure !== false && isOnline) {
    const signature = `lazy-chunk:${options.chunkName}:${getCurrentBuildId() || 'current'}`;
    const triggerReload =
      options.triggerReload ??
      ((sig: string) =>
        performCleanVersionReload({
          reason: 'preload-error',
          targetSignature: sig,
          guardKey: PRELOAD_RELOAD_GUARD_KEY,
          cachePrefixes: DEFAULT_TRADE_CACHE_PREFIXES,
          swScope: '/',
          cooldownMs: 30 * 1000,
        }));

    try {
      const reloaded = await triggerReload(signature);
      if (reloaded && typeof window !== 'undefined' && !options.triggerReload) {
        // Dar margen breve al navegador para completar `location.reload()` sin parpadear ErrorBoundary
        await sleep(3500);
      }
    } catch {
      // Si falló la recarga limpia, propagar el error etiquetado al ErrorBoundary
    }
  }

  throw taggedError;
}

/**
 * Reemplazo resiliente de `React.lazy(...)` que tolera micro-cortes móviles y despliegues nuevos.
 */
export function lazyWithRetry<T extends React.ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
  chunkName: string
): React.LazyExoticComponent<T> {
  return lazy(() => importWithChunkRetry(importer, { chunkName }));
}
