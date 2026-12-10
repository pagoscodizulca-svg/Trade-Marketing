import type { PriceOcrDetectionResult } from '../types';
import {
  AUTO_OPTIMIZE_MOBILE_PHOTO_BYTES,
  compressAttendancePhotoForMobileUpload,
} from '../utils/attendanceImageCompressor';
import { getSupabaseClient, isSupabaseConfigured } from './supabaseClient';

const ALLOWED_OCR_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_OCR_IMAGE_BYTES = 5 * 1024 * 1024;

export interface PriceOcrClientResponse {
  model: string;
  requiresHumanConfirmation: true;
  result: PriceOcrDetectionResult;
}

function toFinitePositiveOrNull(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).replace(',', '.').trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeCurrency(raw: unknown): 'USD' | 'VES' | null {
  const clean = String(raw ?? '').trim().toUpperCase();
  if (clean === 'USD' || clean === 'VES') return clean;
  return null;
}

function normalizeConfidence(raw: unknown): 'alta' | 'media' | 'baja' {
  const clean = String(raw ?? '').trim().toLowerCase();
  if (clean === 'alta' || clean === 'media' || clean === 'baja') return clean;
  return 'media';
}

/**
 * Normalización defensiva en cliente del JSON devuelto por `/api/precios/ocr-hablador`.
 * Garantiza tipos numéricos finitos y arreglos válidos para que la UI jamás lance `TypeError`
 * al invocar `.toFixed(2)` o `.map(...)`.
 */
export function normalizePriceOcrResponseResult(raw: unknown): PriceOcrDetectionResult {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawTags = Array.isArray(src.etiquetas_detectadas) ? src.etiquetas_detectadas : [];
  const etiquetas_detectadas = rawTags
    .filter((tag): tag is Record<string, unknown> => Boolean(tag && typeof tag === 'object'))
    .map((tag) => ({
      marca_detectada:
        typeof tag.marca_detectada === 'string' && tag.marca_detectada.trim()
          ? tag.marca_detectada.trim()
          : null,
      producto_detectado:
        typeof tag.producto_detectado === 'string' && tag.producto_detectado.trim()
          ? tag.producto_detectado.trim()
          : null,
      presentacion_detectada:
        typeof tag.presentacion_detectada === 'string' && tag.presentacion_detectada.trim()
          ? tag.presentacion_detectada.trim()
          : null,
      monto_detectado: toFinitePositiveOrNull(tag.monto_detectado),
      moneda_detectada: normalizeCurrency(tag.moneda_detectada),
      es_marca_propia: Boolean(tag.es_marca_propia),
    }));

  return {
    marca_detectada:
      typeof src.marca_detectada === 'string' && src.marca_detectada.trim()
        ? src.marca_detectada.trim()
        : null,
    producto_detectado:
      typeof src.producto_detectado === 'string' && src.producto_detectado.trim()
        ? src.producto_detectado.trim()
        : null,
    presentacion_detectada:
      typeof src.presentacion_detectada === 'string' && src.presentacion_detectada.trim()
        ? src.presentacion_detectada.trim()
        : null,
    monto_detectado: toFinitePositiveOrNull(src.monto_detectado),
    moneda_detectada: normalizeCurrency(src.moneda_detectada),
    es_marca_propia: Boolean(src.es_marca_propia),
    etiquetas_detectadas,
    confianza: normalizeConfidence(src.confianza),
    notas_lectura: typeof src.notas_lectura === 'string' ? src.notas_lectura.trim() : '',
  };
}

/**
 * Envía la fotografía del hablador/fleje de precio al endpoint autenticado del servidor
 * (`POST /api/precios/ocr-hablador`). Cero llaves de IA en el navegador.
 * Si la foto proviene de cámara móvil (>5 MB o HEIC de iPhone), se comprime/transcodifica automáticamente.
 */
export async function scanShelfPriceTagWithAi(file: File | Blob): Promise<PriceOcrClientResponse> {
  if (!file || file.size <= 0) {
    throw new Error('Selecciona o captura una fotografía del hablador primero.');
  }

  let uploadBlob: File | Blob = file;
  let mime = String(file.type || '').trim().toLowerCase();

  if (
    (!ALLOWED_OCR_MIMES.has(mime) || file.size > AUTO_OPTIMIZE_MOBILE_PHOTO_BYTES) &&
    typeof document !== 'undefined'
  ) {
    const compressed = await compressAttendancePhotoForMobileUpload(file, {
      maxLongestSidePx: 1600,
      quality: 0.82,
    });
    uploadBlob = compressed.blob;
    mime = compressed.mimeType;
  }

  if (uploadBlob.size > MAX_OCR_IMAGE_BYTES) {
    throw new Error('La fotografía supera el máximo permitido de 5 MB.');
  }
  if (!ALLOWED_OCR_MIMES.has(mime)) {
    throw new Error('Formato no permitido. Usa únicamente fotografías JPEG, PNG o WebP.');
  }

  if (!isSupabaseConfigured) {
    throw new Error('Supabase Auth no está configurado para autenticar la lectura IA.');
  }

  const { data } = await getSupabaseClient().auth.getSession();
  const token = data.session?.access_token;
  if (!token) {
    throw new Error('Debes iniciar sesión para usar la lectura asistida con IA.');
  }

  const OCR_TIMEOUT_MS = 60_000;
  let resp: Response | null = null;
  let lastNetworkErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OCR_TIMEOUT_MS);
    try {
      resp = await fetch('/api/precios/ocr-hablador', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': mime,
        },
        body: uploadBlob,
        signal: controller.signal,
      });
      if (resp.status !== 502 && resp.status !== 504 && resp.status !== 408) {
        break;
      }
    } catch (err) {
      lastNetworkErr = err;
    } finally {
      clearTimeout(timer);
    }
  }

  if (!resp) {
    throw new Error(
      lastNetworkErr instanceof Error && lastNetworkErr.name === 'AbortError'
        ? 'Tiempo de espera agotado al analizar el hablador. Ingresa el precio manualmente o intenta nuevamente.'
        : 'Error de red al analizar el hablador con IA. Verifica tu conexión e intenta nuevamente.'
    );
  }

  const payload = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    code?: string;
    model?: string;
    result?: PriceOcrDetectionResult;
  };

  if (!resp.ok || !payload.ok || !payload.result) {
    throw new Error(
      payload.error ||
        (resp.status === 429
          ? 'Has alcanzado el límite temporal de lecturas con IA. Ingresa el precio manualmente o espera unos minutos.'
          : 'No se pudo leer el hablador con IA. Puedes ingresar el precio manualmente.')
    );
  }

  return {
    model: String(payload.model || 'gemini'),
    requiresHumanConfirmation: true,
    result: normalizePriceOcrResponseResult(payload.result),
  };
}
