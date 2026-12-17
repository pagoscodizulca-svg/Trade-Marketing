// =============================================================================
// RELOJ OFICIAL DE VENEZUELA (America/Caracas, UTC-4) SINCRONIZADO CON SERVIDOR
// =============================================================================
// Garantiza que la App de Promotoras (/portal) y el Dashboard SIEMPRE muestren
// y registren la fecha y hora oficial de Venezuela (UTC-4 fijo, sin DST),
// incluso cuando el iPhone/Android de la promotora tiene:
//   - La fecha adelantada o atrasada manualmente (ej. 2026-12-17 siendo 16).
//   - AM/PM invertido (+12 h) o zona horaria incorrecta.
//   - La pestaña abierta desde el día anterior al cruzar la medianoche.

export const CARACAS_UTC_OFFSET_MS = -4 * 60 * 60 * 1000;
const CLOCK_CACHE_STORAGE_KEY = 'codizulca.server_clock_offset.v1';
const CLOCK_CACHE_TTL_MS = 30 * 60 * 1000; // 30 min
const MIN_SYNC_INTERVAL_MS = 60 * 1000; // Evitar rafagas de sync innecesarias
const SIGNIFICANT_DRIFT_THRESHOLD_MS = 5 * 60 * 1000; // >= 5 minutos de desfase
const MIN_VALID_EPOCH_MS = Date.UTC(2024, 0, 1);
const MAX_VALID_EPOCH_MS = Date.UTC(2100, 0, 1);

export interface ServerClockDriftInfo {
  synced: boolean;
  offsetMs: number;
  driftMinutes: number;
  hasSignificantDrift: boolean;
  lastSyncedAtMs: number | null;
}

type ServerClockListener = (info: ServerClockDriftInfo) => void;

let serverClockOffsetMs = 0;
let serverClockSynced = false;
let lastSyncedAtMs: number | null = null;
let inFlightSyncPromise: Promise<ServerClockDriftInfo> | null = null;
const listeners = new Set<ServerClockListener>();

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Convierte cualquier instante UTC (ms) a fecha calendario YYYY-MM-DD en
 * `America/Caracas` (UTC-4 fijo sin horario de verano desde 2016).
 * 100 % determinístico: inmune a tablas ICU incompletas en iOS/Android WebView.
 */
export function formatCaracasYmdFromUtcMs(utcMs: number): string {
  const safeMs = Number.isFinite(utcMs) ? utcMs : Date.now();
  const shifted = new Date(safeMs + CARACAS_UTC_OFFSET_MS);
  const yy = String(shifted.getUTCFullYear()).padStart(4, '0');
  const mm = pad2(shifted.getUTCMonth() + 1);
  const dd = pad2(shifted.getUTCDate());
  return `${yy}-${mm}-${dd}`;
}

export function formatCaracasTime24hFromUtcMs(utcMs: number): string {
  const safeMs = Number.isFinite(utcMs) ? utcMs : Date.now();
  const shifted = new Date(safeMs + CARACAS_UTC_OFFSET_MS);
  return `${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`;
}

export function formatCaracasTime12hFromUtcMs(
  utcMs: number,
  options?: { includeSeconds?: boolean }
): string {
  const safeMs = Number.isFinite(utcMs) ? utcMs : Date.now();
  const shifted = new Date(safeMs + CARACAS_UTC_OFFSET_MS);
  const rawH = shifted.getUTCHours();
  const ampm = rawH >= 12 ? 'p. m.' : 'a. m.';
  const h12 = rawH % 12 === 0 ? 12 : rawH % 12;
  const min = pad2(shifted.getUTCMinutes());
  if (options?.includeSeconds) {
    return `${pad2(h12)}:${min}:${pad2(shifted.getUTCSeconds())} ${ampm}`;
  }
  return `${pad2(h12)}:${min} ${ampm}`;
}

function isValidCaracasEpochMs(ms: number): boolean {
  return Number.isFinite(ms) && ms >= MIN_VALID_EPOCH_MS && ms <= MAX_VALID_EPOCH_MS;
}

function hydrateCachedOffset(): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.sessionStorage.getItem(CLOCK_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { offsetMs?: unknown; syncedAtMs?: unknown };
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.offsetMs === 'number' &&
      Number.isFinite(parsed.offsetMs) &&
      typeof parsed.syncedAtMs === 'number' &&
      Number.isFinite(parsed.syncedAtMs) &&
      Math.abs(Date.now() - parsed.syncedAtMs) <= CLOCK_CACHE_TTL_MS &&
      isValidCaracasEpochMs(Date.now() + parsed.offsetMs)
    ) {
      serverClockOffsetMs = parsed.offsetMs;
      serverClockSynced = true;
      lastSyncedAtMs = parsed.syncedAtMs;
    }
  } catch {
    // Entornos con sessionStorage bloqueado continúan sin caché
  }
}

function persistCachedOffset(offsetMs: number, syncedMs: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(
      CLOCK_CACHE_STORAGE_KEY,
      JSON.stringify({ offsetMs, syncedAtMs: syncedMs })
    );
  } catch {
    // Ignorar error de cuota/privacidad
  }
}

hydrateCachedOffset();

export function getServerClockDriftInfo(): ServerClockDriftInfo {
  const absMs = Math.abs(serverClockOffsetMs);
  return {
    synced: serverClockSynced,
    offsetMs: serverClockOffsetMs,
    driftMinutes: Math.round(serverClockOffsetMs / 60_000),
    hasSignificantDrift: serverClockSynced && absMs >= SIGNIFICANT_DRIFT_THRESHOLD_MS,
    lastSyncedAtMs,
  };
}

export function isServerClockSynced(): boolean {
  return serverClockSynced;
}

/**
 * Devuelve el instante actual calibrado con el reloj oficial del servidor.
 * Si se pasa `override`, se respeta sin aplicar offset (pruebas determinísticas).
 */
export function getOfficialNowDate(override?: Date): Date {
  if (override instanceof Date && !Number.isNaN(override.getTime())) {
    return override;
  }
  const candidateMs = Date.now() + serverClockOffsetMs;
  if (isValidCaracasEpochMs(candidateMs)) {
    const dt = new Date(candidateMs);
    if (!Number.isNaN(dt.getTime())) return dt;
  }
  return new Date();
}

export function getOfficialNowMs(): number {
  const candidateMs = Date.now() + serverClockOffsetMs;
  return isValidCaracasEpochMs(candidateMs) ? candidateMs : Date.now();
}

export function getOfficialCaracasTodayYmd(override?: Date): string {
  return formatCaracasYmdFromUtcMs(getOfficialNowDate(override).getTime());
}

export function subscribeServerClock(listener: ServerClockListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyListeners(): void {
  const info = getServerClockDriftInfo();
  listeners.forEach((fn) => {
    try {
      fn(info);
    } catch {
      // No propagar errores de suscriptores UI
    }
  });
}

function applyServerEpochSample(serverEpochMs: number, t0: number, t1: number): void {
  if (
    !Number.isFinite(serverEpochMs) ||
    serverEpochMs < MIN_VALID_EPOCH_MS ||
    serverEpochMs > MAX_VALID_EPOCH_MS
  ) {
    return;
  }
  const prevYmd = formatCaracasYmdFromUtcMs(Date.now() + serverClockOffsetMs);
  const prevOffset = serverClockOffsetMs;
  const wasSynced = serverClockSynced;

  const localMidpointMs = Math.round((t0 + t1) / 2);
  const nextOffsetMs = Math.round(serverEpochMs - localMidpointMs);

  serverClockOffsetMs = nextOffsetMs;
  serverClockSynced = true;
  lastSyncedAtMs = t1;
  persistCachedOffset(nextOffsetMs, t1);

  const nextYmd = formatCaracasYmdFromUtcMs(Date.now() + serverClockOffsetMs);
  if (!wasSynced || prevYmd !== nextYmd || Math.abs(nextOffsetMs - prevOffset) >= 15_000) {
    notifyListeners();
  }
}

async function fetchServerEpochFromUrl(
  url: string,
  timeoutMs: number
): Promise<{ serverEpochMs: number; t0: number; t1: number } | null> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer =
    controller && typeof setTimeout === 'function'
      ? setTimeout(() => controller.abort(), timeoutMs)
      : null;

  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const t1 = Date.now();
    if (!res.ok) return null;

    // 1. Preferir cabecera numérica precisa o cuerpo JSON `serverEpochMs`
    const headerMsRaw = res.headers.get('x-server-time-ms');
    const headerMs = headerMsRaw ? Number(headerMsRaw) : Number.NaN;

    let bodyEpochMs = Number.NaN;
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      try {
        const json = (await res.json()) as { serverEpochMs?: unknown; serverIso?: unknown };
        if (typeof json.serverEpochMs === 'number' && Number.isFinite(json.serverEpochMs)) {
          bodyEpochMs = json.serverEpochMs;
        } else if (typeof json.serverIso === 'string') {
          const parsedIso = Date.parse(json.serverIso);
          if (Number.isFinite(parsedIso)) bodyEpochMs = parsedIso;
        }
      } catch {
        // Continuar a cabeceras HTTP
      }
    }

    if (Number.isFinite(bodyEpochMs)) {
      return { serverEpochMs: bodyEpochMs, t0, t1 };
    }
    if (Number.isFinite(headerMs)) {
      return { serverEpochMs: headerMs, t0, t1 };
    }

    // 2. Fallback universal: cabecera HTTP estándar `Date`
    const dateHeader = res.headers.get('date');
    if (dateHeader) {
      const parsedDateHeader = Date.parse(dateHeader);
      if (Number.isFinite(parsedDateHeader)) {
        return { serverEpochMs: parsedDateHeader, t0, t1 };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Sincroniza el desplazamiento del reloj local respecto al reloj oficial del servidor
 * (`/api/server-time` con respaldo en `/api/health`).
 * Es un no-op seguro en SSR/Node sin `window`.
 */
export async function syncOfficialServerClock(options?: {
  force?: boolean;
  timeoutMs?: number;
}): Promise<ServerClockDriftInfo> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return getServerClockDriftInfo();
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return getServerClockDriftInfo();
  }

  const force = Boolean(options?.force);
  const nowMs = Date.now();
  if (
    !force &&
    serverClockSynced &&
    lastSyncedAtMs !== null &&
    Math.abs(nowMs - lastSyncedAtMs) < MIN_SYNC_INTERVAL_MS
  ) {
    return getServerClockDriftInfo();
  }

  if (inFlightSyncPromise) {
    return inFlightSyncPromise;
  }

  const timeoutMs = Math.max(800, Math.min(options?.timeoutMs ?? 4_000, 10_000));
  inFlightSyncPromise = (async () => {
    try {
      const stamp = Date.now();
      const primary = await fetchServerEpochFromUrl(`/api/server-time?t=${stamp}`, timeoutMs);
      if (primary) {
        applyServerEpochSample(primary.serverEpochMs, primary.t0, primary.t1);
        return getServerClockDriftInfo();
      }
      const fallback = await fetchServerEpochFromUrl(`/api/health?t=${stamp}`, timeoutMs);
      if (fallback) {
        applyServerEpochSample(fallback.serverEpochMs, fallback.t0, fallback.t1);
      }
      return getServerClockDriftInfo();
    } finally {
      inFlightSyncPromise = null;
    }
  })();

  return inFlightSyncPromise;
}

/** Solo para pruebas unitarias determinísticas. */
export function setServerClockOffsetForTests(offsetMs: number, synced = true): void {
  serverClockOffsetMs = Number.isFinite(offsetMs) ? Math.round(offsetMs) : 0;
  serverClockSynced = synced;
  lastSyncedAtMs = synced ? Date.now() : null;
  notifyListeners();
}

/** Solo para pruebas unitarias determinísticas. */
export function resetServerClockForTests(): void {
  serverClockOffsetMs = 0;
  serverClockSynced = false;
  lastSyncedAtMs = null;
  inFlightSyncPromise = null;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(CLOCK_CACHE_STORAGE_KEY);
    } catch {
      // ignorar
    }
  }
}
