/**
 * Utilidades defensivas para suscripciones Supabase Realtime (`@supabase/realtime-js`).
 *
 * Previene dos fallos síncronos documentados en WebKit / iOS Safari y redes móviles:
 * 1. `RealtimeClient.channel(topic)` reutiliza instancias huérfanas aún en estado `joining`/`joined`
 *    cuando `removeChannel()` previo expiró o no terminó su `unsubscribe()`, haciendo que
 *    `.on('postgres_changes', ...)` lance síncronamente:
 *    `cannot add 'postgres_changes' callbacks for ... after 'subscribe()'`.
 * 2. `RealtimeClient.connect()` dentro de `.subscribe()` puede lanzar síncronamente
 *    `WebSocket not available` al despertar pestañas suspendidas en iOS Safari / WhatsApp WebView.
 */

let realtimeTopicSequence = 0;

export function createUniqueRealtimeTopic(baseTopic: string): string {
  const sanitizedBase = String(baseTopic || 'trade-realtime')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 96);
  realtimeTopicSequence = (realtimeTopicSequence + 1) % 1_000_000;
  const entropy = Math.random().toString(36).slice(2, 6) || '0000';
  return `${sanitizedBase || 'trade-realtime'}:sub-${realtimeTopicSequence}-${entropy}`;
}

export interface RemovableSupabaseRealtimeClient<TChannel = unknown> {
  removeChannel?: (channel: TChannel) => unknown;
}

export function safeRemoveSupabaseChannel<TChannel>(
  client: RemovableSupabaseRealtimeClient<TChannel> | null | undefined,
  channel: TChannel | null | undefined
): void {
  if (!client || !channel || typeof client.removeChannel !== 'function') {
    return;
  }
  try {
    const maybePromise = client.removeChannel(channel);
    if (
      maybePromise &&
      typeof (maybePromise as { catch?: unknown }).catch === 'function'
    ) {
      void (maybePromise as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // Nunca permitir que la limpieza de un canal WebSocket derribe el árbol React.
  }
}

export function runRealtimeSubscriptionSafely<TChannel>(
  setup: () => TChannel,
  onError?: (err: unknown) => void
): TChannel | null {
  try {
    return setup();
  } catch (err) {
    try {
      onError?.(err);
    } catch {
      // ignore secondary logger error
    }
    return null;
  }
}
