import React from 'react';
import { AlertTriangle, Compass, RefreshCw } from 'lucide-react';
import {
  DEFAULT_TRADE_CACHE_PREFIXES,
  PRELOAD_RELOAD_GUARD_KEY,
  getCurrentBuildId,
  isChunkLoadErrorMessage,
  performCleanVersionReload,
} from '../../lib/appVersionGuard';

export type ClientUiErrorCategory =
  | 'CHUNK_LOAD'
  | 'TYPE_ERROR'
  | 'RANGE_ERROR'
  | 'STORAGE_ERROR'
  | 'NETWORK_ERROR'
  | 'RENDER_ERROR';

export type ClientUiErrorCode =
  | 'CHUNK_LOAD'
  | 'DOM_RECONCILE'
  | 'REALTIME_SUBSCRIBE'
  | 'STORAGE_BLOCKED'
  | 'TYPE_NULL_ACCESS'
  | 'RANGE_INVALID'
  | 'NETWORK_FETCH'
  | 'UNKNOWN_RENDER';

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  onError?: (error: Error, info: React.ErrorInfo, errorId: string) => void;
  /** Cuando cambia esta clave (ej. cambio de pestaña), el boundary se reinicia automáticamente. */
  resetKey?: string | number;
  /** `fullscreen` para el root de la app; `section` para aislar una pestaña/módulo sin derribar la navegación. */
  variant?: 'fullscreen' | 'section';
  /** Etiqueta legible del módulo (ej. "Precios", "Merchandising") para modo `section`. */
  sectionLabel?: string;
  /** Identificador técnico corto para telemetría sin PII (ej. "precios", "global"). */
  sectionId?: string;
  /** Acción segura alternativa (ej. volver a la pestaña Ruta) cuando falla un módulo secundario. */
  onNavigateSafe?: () => void;
  /** Etiqueta del botón de navegación segura (default: "Ir a Ruta"). */
  safeNavLabel?: string;
}

export interface ErrorBoundaryState {
  hasError: boolean;
  errorId: string;
  isChunkError: boolean;
  retryCount: number;
  remountKey: number;
  isReloading: boolean;
}

export const LAST_UI_ERRORS_STORAGE_KEY = 'codizulca:last_ui_errors';

export function sanitizeClientPathForTelemetry(rawPath: string): string {
  const pathOnly = String(rawPath || '/').split(/[?#]/)[0] || '/';
  const masked = pathOnly
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid')
    .replace(/\/[A-Za-z0-9_-]{20,}(?=\/|$)/g, '/:token')
    .replace(/[^A-Za-z0-9/_:-]/g, '')
    .replace(/\/{2,}/g, '/');
  return (masked.startsWith('/') ? masked : `/${masked}`).slice(0, 120) || '/';
}

export function isDomReconcileError(error: unknown): boolean {
  const errName = error instanceof Error ? String(error.name || '') : '';
  const errMsg = error instanceof Error ? String(error.message || '') : String(error ?? '');
  return (
    /NotFoundError|HierarchyRequestError/i.test(errName) ||
    /removeChild|insertBefore|not a child of this node|object can not be found here/i.test(errMsg)
  );
}

export function classifyClientErrorCode(error: unknown): ClientUiErrorCode {
  if (isChunkLoadErrorMessage(error)) return 'CHUNK_LOAD';
  if (isDomReconcileError(error)) return 'DOM_RECONCILE';
  const errName = error instanceof Error ? String(error.name || '') : '';
  const errMsg = error instanceof Error ? String(error.message || '') : String(error ?? '');
  if (/postgres_changes|after ['"]?subscribe\(\)|websocket not available|realtime/i.test(errMsg)) {
    return 'REALTIME_SUBSCRIBE';
  }
  if (
    /QuotaExceededError|SecurityError|InvalidStateError/i.test(errName) ||
    /localStorage|sessionStorage|indexedDB|quota/i.test(errMsg)
  ) {
    return 'STORAGE_BLOCKED';
  }
  if (
    /TypeError/i.test(errName) ||
    /cannot read propert|undefined is not an object|null is not an object|is not a function/i.test(
      errMsg
    )
  ) {
    return 'TYPE_NULL_ACCESS';
  }
  if (/RangeError/i.test(errName)) return 'RANGE_INVALID';
  if (/NetworkError|AbortError/i.test(errName) || /network|failed to fetch|load failed/i.test(errMsg)) {
    return 'NETWORK_FETCH';
  }
  return 'UNKNOWN_RENDER';
}

export function sanitizeErrorNameForTelemetry(error: unknown): string | undefined {
  const raw = error instanceof Error ? String(error.name || '').trim() : '';
  if (!raw || !/^[A-Za-z][A-Za-z0-9_]{1,31}$/.test(raw)) return undefined;
  return raw;
}

const IGNORED_STACK_COMPONENTS = new Set([
  'ErrorBoundary',
  'Suspense',
  'Fragment',
  'StrictMode',
  'Anonymous',
]);

/**
 * Extrae únicamente el nombre simbólico del primer componente React en `info.componentStack`
 * (sin archivos, líneas, props ni texto libre), validado por allowlist estricto sin PII.
 */
export function extractComponentHintFromStack(componentStack?: string | null): string | undefined {
  if (typeof componentStack !== 'string' || !componentStack.trim()) return undefined;
  const lines = componentStack.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match =
      trimmed.match(/^(?:at|in)\s+([A-Z][A-Za-z0-9_]{1,47})\b/) ??
      trimmed.match(/^([A-Z][A-Za-z0-9_]{1,47})@/);
    const candidate = match?.[1];
    if (candidate && !IGNORED_STACK_COMPONENTS.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function classifyClientError(error: unknown): ClientUiErrorCategory {
  if (isChunkLoadErrorMessage(error)) return 'CHUNK_LOAD';
  const errName = error instanceof Error ? String(error.name || '') : '';
  const errMsg = error instanceof Error ? String(error.message || '') : String(error ?? '');
  if (/QuotaExceededError|SecurityError|InvalidStateError/i.test(errName) || /localStorage|sessionStorage|indexedDB|quota/i.test(errMsg)) {
    return 'STORAGE_ERROR';
  }
  if (/TypeError/i.test(errName)) return 'TYPE_ERROR';
  if (/RangeError/i.test(errName)) return 'RANGE_ERROR';
  if (/NetworkError|AbortError/i.test(errName) || /network|failed to fetch|load failed/i.test(errMsg)) {
    return 'NETWORK_ERROR';
  }
  return 'RENDER_ERROR';
}

function recordClientErrorDiagnostics(params: {
  errorId: string;
  category: ClientUiErrorCategory;
  errorCode: ClientUiErrorCode;
  errorName?: string;
  componentHint?: string;
  autoRecovered?: boolean;
  isChunkError: boolean;
  sectionId: string;
  chunkName?: string;
}): void {
  if (typeof window === 'undefined') return;
  const routePath = sanitizeClientPathForTelemetry(window.location?.pathname || '/');
  const buildId = getCurrentBuildId() || 'unknown';
  const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
  const viewportWidth = typeof window.innerWidth === 'number' ? Math.round(window.innerWidth) : undefined;

  const entry = {
    errorId: params.errorId,
    category: params.category,
    errorCode: params.errorCode,
    ...(params.errorName ? { errorName: params.errorName } : {}),
    ...(params.componentHint ? { componentHint: params.componentHint } : {}),
    ...(typeof params.autoRecovered === 'boolean' ? { autoRecovered: params.autoRecovered } : {}),
    routePath,
    section: params.sectionId,
    buildId,
    ...(params.chunkName ? { chunkName: params.chunkName } : {}),
    isChunkError: params.isChunkError,
    online,
    ...(typeof viewportWidth === 'number' ? { viewportWidth } : {}),
  };

  try {
    const raw = window.sessionStorage?.getItem(LAST_UI_ERRORS_STORAGE_KEY);
    const prev = raw ? (JSON.parse(raw) as unknown[]) : [];
    const safePrev = Array.isArray(prev) ? prev.slice(-4) : [];
    window.sessionStorage?.setItem(
      LAST_UI_ERRORS_STORAGE_KEY,
      JSON.stringify([...safePrev, { ...entry, atIso: new Date().toISOString() }])
    );
  } catch {
    // WebView privado o sessionStorage bloqueado: ignorar silenciosamente
  }

  try {
    const protocol = window.location?.protocol || '';
    const origin = window.location?.origin || '';
    if (
      typeof fetch === 'function' &&
      (protocol === 'https:' || protocol === 'http:') &&
      origin &&
      origin !== 'null'
    ) {
      void fetch('/api/client-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(entry),
        keepalive: true,
      }).catch(() => undefined);
    }
  } catch {
    // La telemetría jamás debe interferir con la recuperación de UI
  }
}

/**
 * ErrorBoundary global y por sección (P-06): evita la pantalla en blanco ante un error de render
 * y ofrece recuperación inteligente. Nunca muestra el stack ni el mensaje técnico al usuario
 * (solo un identificador de incidente correlacionable con logs sin PII).
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  private consecutiveFailures = 0;
  private domAutoRecoveredOnce = false;

  state: ErrorBoundaryState = {
    hasError: false,
    errorId: '',
    isChunkError: false,
    retryCount: 0,
    remountKey: 0,
    isReloading: false,
  };

  static getDerivedStateFromError(error?: unknown): ErrorBoundaryState {
    const isChunkError = error !== undefined ? isChunkLoadErrorMessage(error) : false;
    return {
      hasError: true,
      errorId: `ERR-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      isChunkError,
      retryCount: 0,
      remountKey: 0,
      isReloading: false,
    };
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey) {
      this.consecutiveFailures = 0;
      this.domAutoRecoveredOnce = false;
      if (this.state.hasError) {
        this.setState((prev) => ({
          hasError: false,
          errorId: '',
          isChunkError: false,
          isReloading: false,
          remountKey: prev.remountKey + 1,
        }));
      }
    }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    this.consecutiveFailures += 1;
    const isChunkError = isChunkLoadErrorMessage(error);
    const category = classifyClientError(error);
    const errorCode = classifyClientErrorCode(error);
    const errorName = sanitizeErrorNameForTelemetry(error);
    const componentHint = extractComponentHintFromStack(info?.componentStack);
    const chunkName =
      error && typeof (error as { chunkName?: unknown }).chunkName === 'string'
        ? String((error as { chunkName?: string }).chunkName).slice(0, 48)
        : undefined;

    const shouldAutoRecoverDom =
      errorCode === 'DOM_RECONCILE' &&
      !this.domAutoRecoveredOnce &&
      this.consecutiveFailures === 1;

    if (shouldAutoRecoverDom) {
      this.domAutoRecoveredOnce = true;
    }

    if (isChunkError && !this.state.isChunkError) {
      this.setState({ isChunkError: true });
    }

    // El detalle técnico va únicamente a la consola del navegador (jamás a la interfaz).
    console.error(
      '[ErrorBoundary]',
      this.state.errorId,
      category,
      errorCode,
      componentHint ?? 'unknown',
      error,
      info?.componentStack
    );
    this.props.onError?.(error, info, this.state.errorId);

    recordClientErrorDiagnostics({
      errorId: this.state.errorId,
      category,
      errorCode,
      errorName,
      componentHint,
      autoRecovered: shouldAutoRecoverDom,
      isChunkError,
      sectionId: this.props.sectionId || (this.props.variant === 'section' ? 'section' : 'global'),
      chunkName,
    });

    if (shouldAutoRecoverDom) {
      // Recuperación automática única ante mutación externa del DOM en iOS Safari (AutoFill / Translate)
      this.setState((prev) => ({
        hasError: false,
        errorId: '',
        isChunkError: false,
        isReloading: false,
        remountKey: prev.remountKey + 1,
      }));
      return;
    }

    if (isChunkError) {
      void performCleanVersionReload({
        reason: 'preload-error',
        targetSignature: `eb-chunk:${chunkName || 'app'}:${getCurrentBuildId() || 'current'}`,
        guardKey: PRELOAD_RELOAD_GUARD_KEY,
        cachePrefixes: DEFAULT_TRADE_CACHE_PREFIXES,
        swScope: '/',
        cooldownMs: 30 * 1000,
      });
    }
  }

  private handleReload = () => {
    this.setState({ isReloading: true });
    void performCleanVersionReload({
      reason: 'manual',
      targetSignature: `manual-eb:${Date.now()}`,
      cachePrefixes: DEFAULT_TRADE_CACHE_PREFIXES,
      swScope: '/',
    });
  };

  private handleRetry = () => {
    // En errores de chunk (promesa rechazada en caché de React.lazy) o fallos repetidos,
    // reintentar el mismo árbol vuelve a lanzar de inmediato: escalar a recarga limpia.
    if (this.state.isChunkError || this.consecutiveFailures >= 2) {
      this.handleReload();
      return;
    }
    this.setState((prev) => ({
      hasError: false,
      errorId: '',
      isChunkError: false,
      retryCount: prev.retryCount + 1,
      remountKey: prev.remountKey + 1,
      isReloading: false,
    }));
  };

  private handleNavigateSafe = () => {
    this.consecutiveFailures = 0;
    this.setState((prev) => ({
      hasError: false,
      errorId: '',
      isChunkError: false,
      isReloading: false,
      remountKey: prev.remountKey + 1,
    }));
    this.props.onNavigateSafe?.();
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      if (this.state.remountKey > 0) {
        return <React.Fragment key={this.state.remountKey}>{this.props.children}</React.Fragment>;
      }
      return this.props.children;
    }

    const isSection = this.props.variant === 'section';
    const descriptionCopy = this.state.isChunkError
      ? 'Detectamos una actualización reciente de la app o un corte de señal al cargar esta vista. Tus datos guardados no se han perdido. Pulsa Recargar para continuar.'
      : `La aplicación encontró un problema al mostrar esta pantalla${isSection && this.props.sectionLabel ? ` (${this.props.sectionLabel})` : ''}. Tus datos guardados no se han perdido. Si persiste, informa este código a soporte:`;

    return (
      <div
        role="alert"
        className={
          isSection
            ? 'w-full py-6 px-3 flex items-center justify-center'
            : 'min-h-screen bg-[#09090b] text-white flex items-center justify-center p-4'
        }
      >
        <div
          className={
            isSection
              ? 'max-w-md w-full rounded-2xl bg-white dark:bg-zinc-950 border border-red-500/30 p-5 text-center space-y-3.5 shadow-sm text-zinc-900 dark:text-white'
              : 'max-w-md w-full rounded-2xl bg-zinc-950 border border-red-500/30 p-6 text-center space-y-4'
          }
        >
          <AlertTriangle className="w-10 h-10 text-red-500 mx-auto" />
          <h1 className="text-lg font-extrabold">Ocurrió un error inesperado</h1>
          <p
            className={
              isSection ? 'text-xs text-zinc-600 dark:text-zinc-400' : 'text-xs text-zinc-400'
            }
          >
            {descriptionCopy}
          </p>
          <div className="space-y-1">
            <code
              className={
                isSection
                  ? 'inline-block px-2.5 py-1 rounded bg-red-50 dark:bg-zinc-900 text-[11px] font-mono text-red-700 dark:text-red-300'
                  : 'inline-block px-2 py-1 rounded bg-zinc-900 text-[11px] font-mono text-red-300'
              }
            >
              {this.state.errorId}
            </code>
            {isSection && (
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                El resto del portal sigue operativo
                {this.props.sectionLabel ? ` fuera de ${this.props.sectionLabel}` : ''}.
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2 justify-center">
            <button
              type="button"
              onClick={this.handleRetry}
              disabled={this.state.isReloading}
              className={
                isSection
                  ? 'px-4 py-2 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 text-xs font-bold cursor-pointer disabled:opacity-60'
                  : 'px-4 py-2 rounded-xl bg-zinc-900 border border-zinc-700 text-xs font-bold cursor-pointer disabled:opacity-60'
              }
            >
              Reintentar
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              disabled={this.state.isReloading}
              className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-extrabold flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${this.state.isReloading ? 'animate-spin' : ''}`} />{' '}
              {this.state.isReloading ? 'Recargando...' : 'Recargar'}
            </button>
            {isSection && this.props.onNavigateSafe && (
              <button
                type="button"
                onClick={this.handleNavigateSafe}
                className="px-4 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-800 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Compass className="w-3.5 h-3.5" /> {this.props.safeNavLabel || 'Ir a Ruta'}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
