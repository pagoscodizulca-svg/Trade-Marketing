import type {
  ShelfCompetitiveStatus,
  ShelfPositionZone,
  ShelfScanAiDetectionResult,
} from '../types';
import {
  AUTO_OPTIMIZE_MOBILE_PHOTO_BYTES,
  compressAttendancePhotoForMobileUpload,
} from '../utils/attendanceImageCompressor';
import { getSupabaseClient, isSupabaseConfigured } from './supabaseClient';

const ALLOWED_SHELF_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_SHELF_IMAGE_BYTES = 5 * 1024 * 1024;

export interface ShelfScanClientResponse {
  model: string;
  requiresHumanConfirmation: true;
  result: ShelfScanAiDetectionResult;
}

function toFiniteNumber(raw: unknown, fallback = 0): number {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string' && raw.trim() === '') return fallback;
  const n = typeof raw === 'number' ? raw : Number(String(raw).replace(',', '.').trim());
  return Number.isFinite(n) ? n : fallback;
}

function toSafeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function normalizePosition(raw: unknown): ShelfPositionZone {
  const clean = String(raw ?? '').trim().toUpperCase();
  if (clean === 'OJOS' || clean === 'MANOS' || clean === 'SUELO' || clean === 'MIXTO') {
    return clean;
  }
  return 'MIXTO';
}

function normalizeStatus(raw: unknown): ShelfCompetitiveStatus {
  const clean = String(raw ?? '').trim().toUpperCase();
  if (
    clean === 'LIDER' ||
    clean === 'COMPETITIVO' ||
    clean === 'EN_DESVENTAJA' ||
    clean === 'CRITICO'
  ) {
    return clean;
  }
  return 'COMPETITIVO';
}

function normalizeConfidence(raw: unknown): 'alta' | 'media' | 'baja' {
  const clean = String(raw ?? '').trim().toLowerCase();
  if (clean === 'alta' || clean === 'media' || clean === 'baja') return clean;
  return 'media';
}

/**
 * Normalización defensiva en cliente del JSON devuelto por `/api/merchandising/escanear-gondola`.
 * Garantiza números finitos y arreglos seguros para evitar `TypeError` en `.toFixed(2)` o `.map(...)`.
 */
export function normalizeShelfScanResponseResult(raw: unknown): ShelfScanAiDetectionResult {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const ourFacings = Math.max(0, Math.round(toFiniteNumber(src.our_facings, 0)));
  const competitorFacings = Math.max(0, Math.round(toFiniteNumber(src.competitor_facings, 0)));
  const totalFacings = ourFacings + competitorFacings;
  const fallbackSoS = totalFacings > 0 ? Math.round((ourFacings / totalFacings) * 100) : 0;

  const estimatedOurSqMeters = Math.max(0, toFiniteNumber(src.estimated_our_sq_meters, 0));
  const estimatedCompSqMeters = Math.max(0, toFiniteNumber(src.estimated_competitor_sq_meters, 0));
  const priorityClean = String(src.next_visit_priority ?? '').trim().toUpperCase();
  const nextVisitPriority: 'ALTA' | 'MEDIA' | 'BAJA' =
    priorityClean === 'ALTA' || priorityClean === 'MEDIA' || priorityClean === 'BAJA'
      ? priorityClean
      : 'MEDIA';

  return {
    category_detected:
      typeof src.category_detected === 'string' && src.category_detected.trim()
        ? src.category_detected.trim()
        : 'Embutidos Cocidos & Refrigerados',
    our_facings: ourFacings,
    competitor_facings: competitorFacings,
    total_facings: Math.max(totalFacings, Math.round(toFiniteNumber(src.total_facings, totalFacings))),
    shelf_levels_visible: Math.max(1, Math.min(8, Math.round(toFiniteNumber(src.shelf_levels_visible, 3)))),
    shelf_position: normalizePosition(src.shelf_position),
    out_of_stock_detected: Boolean(src.out_of_stock_detected),
    pop_detected: Boolean(src.pop_detected),
    detected_own_brands: toSafeStringArray(src.detected_own_brands),
    detected_competitor_brands: toSafeStringArray(src.detected_competitor_brands),
    estimated_our_sq_meters: estimatedOurSqMeters,
    estimated_competitor_sq_meters: estimatedCompSqMeters,
    estimated_total_shelf_sq_meters: Math.max(
      estimatedOurSqMeters + estimatedCompSqMeters,
      toFiniteNumber(src.estimated_total_shelf_sq_meters, estimatedOurSqMeters + estimatedCompSqMeters)
    ),
    estimated_linear_meters: Math.max(0, toFiniteNumber(src.estimated_linear_meters, 0)),
    gondola_width_meters: Math.max(0.5, toFiniteNumber(src.gondola_width_meters, 1.2)),
    share_of_shelf_percent: Math.max(
      0,
      Math.min(100, Math.round(toFiniteNumber(src.share_of_shelf_percent, fallbackSoS)))
    ),
    positioning_score: Math.max(
      0,
      Math.min(100, Math.round(toFiniteNumber(src.positioning_score, 50)))
    ),
    competitive_status: normalizeStatus(src.competitive_status),
    executive_summary:
      typeof src.executive_summary === 'string' ? src.executive_summary.trim() : '',
    shelf_layout_suggestion:
      typeof src.shelf_layout_suggestion === 'string' && src.shelf_layout_suggestion.trim()
        ? src.shelf_layout_suggestion.trim()
        : 'Verifica la visibilidad y alineación de frentes en el anaquel.',
    action_items: toSafeStringArray(src.action_items),
    next_visit_priority: nextVisitPriority,
    calibration_basis:
      typeof src.calibration_basis === 'string' ? src.calibration_basis.trim() : '',
    confianza: normalizeConfidence(src.confianza),
    notas_escaneo: typeof src.notas_escaneo === 'string' ? src.notas_escaneo.trim() : null,
  };
}

/**
 * Envía la fotografía del anaquel/góndola al endpoint autenticado del servidor
 * (`POST /api/merchandising/escanear-gondola`) para calcular caras, m² estimados,
 * Share of Shelf y recomendaciones tácticas de marketing. Cero llaves de IA en cliente.
 * Si la foto proviene de cámara móvil (>5 MB o HEIC de iPhone), se comprime/transcodifica automáticamente.
 */
export async function scanGondolaShelfWithAi(
  file: File | Blob,
  options?: { gondolaWidthMeters?: number; category?: string }
): Promise<ShelfScanClientResponse> {
  if (!file || file.size <= 0) {
    throw new Error('Selecciona o captura una fotografía de la góndola primero.');
  }

  let uploadBlob: File | Blob = file;
  let mime = String(file.type || '').trim().toLowerCase();

  if (
    (!ALLOWED_SHELF_MIMES.has(mime) || file.size > AUTO_OPTIMIZE_MOBILE_PHOTO_BYTES) &&
    typeof document !== 'undefined'
  ) {
    const compressed = await compressAttendancePhotoForMobileUpload(file, {
      maxLongestSidePx: 1600,
      quality: 0.82,
    });
    uploadBlob = compressed.blob;
    mime = compressed.mimeType;
  }

  if (uploadBlob.size > MAX_SHELF_IMAGE_BYTES) {
    throw new Error('La fotografía supera el máximo permitido de 5 MB.');
  }
  if (!ALLOWED_SHELF_MIMES.has(mime)) {
    throw new Error('Formato no permitido. Usa únicamente fotografías JPEG, PNG o WebP.');
  }

  if (!isSupabaseConfigured) {
    throw new Error('Supabase Auth no está configurado para autenticar el escaneo IA.');
  }

  const { data } = await getSupabaseClient().auth.getSession();
  const token = data.session?.access_token;
  if (!token) {
    throw new Error('Debes iniciar sesión para usar el escaneo de góndola con IA.');
  }

  const params = new URLSearchParams();
  if (options?.gondolaWidthMeters && Number.isFinite(options.gondolaWidthMeters)) {
    params.set('gondolaWidthMeters', String(options.gondolaWidthMeters));
  }
  if (options?.category && options.category.trim()) {
    params.set('category', options.category.trim().slice(0, 120));
  }
  const endpointUrl = `/api/merchandising/escanear-gondola${params.toString() ? `?${params.toString()}` : ''}`;

  const SCAN_TIMEOUT_MS = 60_000;
  let resp: Response | null = null;
  let lastNetworkErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SCAN_TIMEOUT_MS);
    try {
      resp = await fetch(endpointUrl, {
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
        ? 'Tiempo de espera agotado al analizar la góndola. Puedes reintentar o ajustar las caras manualmente.'
        : 'Error de red al analizar la góndola con IA. Verifica tu conexión e intenta nuevamente.'
    );
  }

  const payload = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    code?: string;
    model?: string;
    result?: ShelfScanAiDetectionResult;
  };

  if (!resp.ok || !payload.ok || !payload.result) {
    throw new Error(
      payload.error ||
        (resp.status === 429
          ? 'Alcanzaste el límite temporal de escaneos IA. Puedes registrar las caras manualmente o esperar unos minutos.'
          : 'No se pudo analizar la góndola con IA. Puedes ingresar las caras manualmente.')
    );
  }

  return {
    model: String(payload.model || 'gemini'),
    requiresHumanConfirmation: true,
    result: normalizeShelfScanResponseResult(payload.result),
  };
}
