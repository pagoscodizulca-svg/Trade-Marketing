import type { ShelfScanAiDetectionResult } from '../types';
import { getSupabaseClient, isSupabaseConfigured } from './supabaseClient';

const ALLOWED_SHELF_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_SHELF_IMAGE_BYTES = 5 * 1024 * 1024;

export interface ShelfScanClientResponse {
  model: string;
  requiresHumanConfirmation: true;
  result: ShelfScanAiDetectionResult;
}

/**
 * Envía la fotografía del anaquel/góndola al endpoint autenticado del servidor
 * (`POST /api/merchandising/escanear-gondola`) para calcular caras, m² estimados,
 * Share of Shelf y recomendaciones tácticas de marketing. Cero llaves de IA en cliente.
 */
export async function scanGondolaShelfWithAi(
  file: File | Blob,
  options?: { gondolaWidthMeters?: number; category?: string }
): Promise<ShelfScanClientResponse> {
  if (!file || file.size <= 0) {
    throw new Error('Selecciona o captura una fotografía de la góndola primero.');
  }
  if (file.size > MAX_SHELF_IMAGE_BYTES) {
    throw new Error('La fotografía supera el máximo permitido de 5 MB.');
  }
  const mime = String(file.type || '').trim().toLowerCase();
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
        body: file,
        signal: controller.signal,
      });
      if (resp.status !== 502 && resp.status !== 503 && resp.status !== 504 && resp.status !== 408) {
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
    result: payload.result,
  };
}
