export const DEFAULT_GEMINI_VISION_MODEL = 'gemini-3.5-flash';
export const FALLBACK_GEMINI_VISION_MODEL = 'gemini-3.5-flash-lite';

export interface ClassifiedGeminiError {
  statusCode: number;
  code:
    | 'AI_CREDITS_DEPLETED'
    | 'AI_QUOTA_EXCEEDED'
    | 'AI_KEY_INVALID'
    | 'AI_UPSTREAM_FAILED';
  message: string;
}

/**
 * Detecta si Google AI Studio respondió 404 / NOT_FOUND porque el modelo configurado
 * fue retirado para claves nuevas (ej. `gemini-2.5-flash`), permitiendo fallback automático.
 */
export function isGeminiModelNotFoundError(err: unknown): boolean {
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const statusHint = Number(
    (err as { status?: unknown; code?: unknown })?.status ?? (err as { code?: unknown })?.code
  );
  return (
    statusHint === 404 ||
    /"code"\s*:\s*404\b/i.test(rawMessage) ||
    /NOT_FOUND|no longer available to new users|is not found for API version/i.test(rawMessage)
  );
}

/**
 * Resuelve la clave de Gemini en variables de entorno del servidor tolerando
 * alias comunes (`GEMINI_API_KEY`, `GOOGLE_GENAI_API_KEY`, `GOOGLE_API_KEY`)
 * y eliminando comillas o espacios accidentales al pegarla en Render / `.env.local`.
 */
export function resolveServerGeminiApiKey(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    env.GEMINI_API_KEY,
    env.GOOGLE_GENAI_API_KEY,
    env.GOOGLE_API_KEY,
  ];
  for (const raw of candidates) {
    const cleaned = String(raw ?? '')
      .trim()
      .replace(/^["']+|["']+$/g, '')
      .trim();
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return '';
}

/**
 * Clasifica errores reales de la API de Gemini sin filtrar detalles internos ni secretos,
 * entregando un código y mensaje accionable para promotoras y administradores.
 */
export function classifyGeminiUpstreamError(
  err: unknown,
  fallbackMessage: string
): ClassifiedGeminiError {
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const statusHint = Number((err as { status?: unknown; code?: unknown })?.status ?? (err as { code?: unknown })?.code);

  if (
    statusHint === 402 ||
    /"code"\s*:\s*402\b/i.test(rawMessage) ||
    /prepayment credits are depleted|billing|payment required/i.test(rawMessage)
  ) {
    return {
      statusCode: 402,
      code: 'AI_CREDITS_DEPLETED',
      message:
        'La clave de Gemini no tiene créditos disponibles en Google AI Studio (error 402). Recarga saldo o asigna una clave activa en Render → Environment (GEMINI_API_KEY). Mientras tanto puedes ingresar los datos manualmente.',
    };
  }

  if (
    statusHint === 401 ||
    statusHint === 403 ||
    /"code"\s*:\s*40[13]\b/i.test(rawMessage) ||
    /API_KEY_INVALID|PERMISSION_DENIED|API key not valid/i.test(rawMessage)
  ) {
    return {
      statusCode: 503,
      code: 'AI_KEY_INVALID',
      message:
        'La clave GEMINI_API_KEY configurada en el servidor fue rechazada por Google AI Studio. Verifica o reemplaza la variable en Render → Environment. Puedes continuar manualmente.',
    };
  }

  if (
    statusHint === 429 ||
    /"code"\s*:\s*429\b/i.test(rawMessage) ||
    /RESOURCE_EXHAUSTED|quota|rate limit/i.test(rawMessage)
  ) {
    return {
      statusCode: 429,
      code: 'AI_QUOTA_EXCEEDED',
      message:
        'Se alcanzó temporalmente el límite de cuota de Gemini AI. Intenta de nuevo en unos segundos o ingresa los datos manualmente.',
    };
  }

  return {
    statusCode: 502,
    code: 'AI_UPSTREAM_FAILED',
    message: fallbackMessage,
  };
}
