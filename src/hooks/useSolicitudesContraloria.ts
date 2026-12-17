import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CreateSolicitudContraloriaInput,
  SolicitudProductoContraloria,
} from '../types';
import { getSupabaseRealtimeClient } from '../services/supabaseClient';
import {
  createUniqueRealtimeTopic,
  runRealtimeSubscriptionSafely,
  safeRemoveSupabaseChannel,
} from '../utils/supabaseRealtimeSafe';
import {
  computeNextSolicitudCorrelativeCode,
  createSolicitudContraloriaInSupabase,
  fetchSolicitudesContraloriaFromSupabase,
  parseDedicatedSolicitudRow,
  parseSurveyEnvelopeSolicitudRow,
  resolveSolicitudContraloriaInSupabase,
  SOLICITUD_CONTRALORIA_BROADCAST_CHANNEL,
  SOLICITUD_CONTRALORIA_LOCAL_EVENT,
  SOLICITUD_SURVEY_TYPE,
} from '../services/solicitudesContraloriaService';
import {
  normalizeCanonicalSucursal,
  type CanonicalSucursal,
} from '../utils/regionalSyncClassifier';

const FOCUS_REFRESH_COOLDOWN_MS = 20_000;

export interface UseSolicitudesContraloriaOptions {
  disabled?: boolean;
  activeCanonicalSucursal?: CanonicalSucursal | null;
  scopeKey?: string;
  onSolicitudCreated?: (solicitud: SolicitudProductoContraloria) => void;
  onSolicitudResolved?: (solicitud: SolicitudProductoContraloria) => void;
}

export interface UseSolicitudesContraloriaResult {
  solicitudes: SolicitudProductoContraloria[];
  pendingSolicitudes: SolicitudProductoContraloria[];
  pendingCount: number;
  nextCorrelativeCode: string;
  isLoading: boolean;
  isRealtimeConnected: boolean;
  error: string | null;
  refreshSolicitudes: () => Promise<void>;
  submitSolicitud: (
    input: CreateSolicitudContraloriaInput
  ) => Promise<{ success: boolean; solicitud?: SolicitudProductoContraloria; error?: string }>;
  approveSolicitud: (
    solicitudId: string,
    notaContraloria?: string,
    auditorName?: string
  ) => Promise<{ success: boolean; solicitud?: SolicitudProductoContraloria; error?: string }>;
  rejectSolicitud: (
    solicitudId: string,
    notaContraloria?: string,
    auditorName?: string
  ) => Promise<{ success: boolean; solicitud?: SolicitudProductoContraloria; error?: string }>;
}

export function useSolicitudesContraloria(
  options?: UseSolicitudesContraloriaOptions
): UseSolicitudesContraloriaResult {
  const [solicitudes, setSolicitudes] = useState<SolicitudProductoContraloria[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRealtimeConnected, setIsRealtimeConnected] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const disabled = Boolean(options?.disabled);
  const activeCanonicalSucursal = options?.activeCanonicalSucursal ?? null;
  const scopeKey = options?.scopeKey ?? '';

  const onCreatedRef = useRef(options?.onSolicitudCreated);
  const onResolvedRef = useRef(options?.onSolicitudResolved);
  const activeSucursalRef = useRef<CanonicalSucursal | null>(activeCanonicalSucursal);
  const requestSeqRef = useRef<number>(0);
  const lastFocusRefreshMsRef = useRef<number>(Date.now());
  onCreatedRef.current = options?.onSolicitudCreated;
  onResolvedRef.current = options?.onSolicitudResolved;
  activeSucursalRef.current = activeCanonicalSucursal;

  const matchesActiveBranchScope = useCallback((candidate: SolicitudProductoContraloria): boolean => {
    const activeBranch = activeSucursalRef.current;
    if (!activeBranch) return true;
    const candidateBranch = normalizeCanonicalSucursal(candidate.sucursal);
    if (!candidateBranch) return true;
    return candidateBranch === activeBranch;
  }, []);

  const upsertSolicitudInState = useCallback(
    (incoming: SolicitudProductoContraloria) => {
      if (!matchesActiveBranchScope(incoming)) return;
      setSolicitudes((prev) => {
        const idx = prev.findIndex((item) => item.id === incoming.id);
        let next: SolicitudProductoContraloria[];
        if (idx === -1) {
          next = [incoming, ...prev];
        } else {
          next = prev.map((item) => (item.id === incoming.id ? incoming : item));
        }
        next.sort((a, b) => {
          const tsB = new Date(b.createdAt).getTime() || 0;
          const tsA = new Date(a.createdAt).getTime() || 0;
          return tsB - tsA;
        });
        return next;
      });
    },
    [matchesActiveBranchScope]
  );

  const refreshSolicitudes = useCallback(async () => {
    if (disabled) {
      setIsLoading(false);
      return;
    }
    const seq = ++requestSeqRef.current;
    try {
      setError(null);
      const remote = await fetchSolicitudesContraloriaFromSupabase({
        sucursal: activeSucursalRef.current,
      });
      if (seq !== requestSeqRef.current) return;
      setSolicitudes(remote);
    } catch (err: unknown) {
      if (seq !== requestSeqRef.current) return;
      const msg =
        err instanceof Error ? err.message : 'Error sincronizando solicitudes de Contraloría.';
      setError(msg);
    } finally {
      if (seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [disabled]);

  useEffect(() => {
    if (disabled) {
      setSolicitudes([]);
      setIsLoading(false);
      return;
    }
    void refreshSolicitudes();
  }, [disabled, activeCanonicalSucursal, scopeKey, refreshSolicitudes]);

  // Escucha en tiempo real: Supabase WebSocket (surveys + solicitudes_contraloria), CustomEvent y BroadcastChannel
  useEffect(() => {
    if (disabled) return;
    const client = getSupabaseRealtimeClient();
    // Sin credenciales no hay canal en tiempo real; el error se reporta en la carga inicial.
    if (!client) return;

    const channel = runRealtimeSubscriptionSafely(
      () =>
        client
          .channel(createUniqueRealtimeTopic('codizulca-solicitudes-contraloria-realtime'))
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'surveys',
              filter: `type=eq.${SOLICITUD_SURVEY_TYPE}`,
            },
            (payload) => {
              if (payload.eventType === 'DELETE') {
                const oldId = (payload.old as { id?: string } | null)?.id;
                if (oldId) {
                  setSolicitudes((prev) => {
                    const next = prev.filter((s) => s.id !== oldId);
                    return next;
                  });
                }
                return;
              }
              const parsed = parseSurveyEnvelopeSolicitudRow(
                payload.new as Record<string, unknown>
              );
              if (parsed) {
                upsertSolicitudInState(parsed);
              }
            }
          )
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'solicitudes_contraloria',
            },
            (payload) => {
              if (payload.eventType === 'DELETE') {
                const oldId = (payload.old as { id?: string } | null)?.id;
                if (oldId) {
                  setSolicitudes((prev) => {
                    const next = prev.filter((s) => s.id !== oldId);
                    return next;
                  });
                }
                return;
              }
              const parsed = parseDedicatedSolicitudRow(
                payload.new as Record<string, unknown>
              );
              if (parsed) {
                upsertSolicitudInState(parsed);
              }
            }
          )
          .subscribe((status) => {
            setIsRealtimeConnected(status === 'SUBSCRIBED');
          }),
      () => {
        setIsRealtimeConnected(false);
      }
    );

    const handleLocalEvent = (evt: Event) => {
      const custom = evt as CustomEvent<{
        eventType: 'INSERT' | 'UPDATE';
        solicitud: SolicitudProductoContraloria;
      }>;
      if (custom.detail?.solicitud) {
        upsertSolicitudInState(custom.detail.solicitud);
      }
    };

    window.addEventListener(SOLICITUD_CONTRALORIA_LOCAL_EVENT, handleLocalEvent);

    let bc: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel(SOLICITUD_CONTRALORIA_BROADCAST_CHANNEL);
        bc.onmessage = (msg) => {
          if (msg.data?.solicitud) {
            upsertSolicitudInState(msg.data.solicitud as SolicitudProductoContraloria);
          }
        };
      }
    } catch {
      bc = null;
    }

    const handleOnlineReconnect = () => {
      lastFocusRefreshMsRef.current = Date.now();
      void refreshSolicitudes();
    };
    const handleWindowFocus = () => {
      const nowMs = Date.now();
      if (nowMs - lastFocusRefreshMsRef.current < FOCUS_REFRESH_COOLDOWN_MS) {
        return;
      }
      lastFocusRefreshMsRef.current = nowMs;
      void refreshSolicitudes();
    };
    window.addEventListener('online', handleOnlineReconnect);
    window.addEventListener('focus', handleWindowFocus);

    return () => {
      window.removeEventListener(SOLICITUD_CONTRALORIA_LOCAL_EVENT, handleLocalEvent);
      window.removeEventListener('online', handleOnlineReconnect);
      window.removeEventListener('focus', handleWindowFocus);
      if (bc) {
        try {
          bc.close();
        } catch {
          // ignore
        }
      }
      safeRemoveSupabaseChannel(client, channel);
    };
  }, [disabled, refreshSolicitudes, upsertSolicitudInState]);

  const submitSolicitud = useCallback(
    async (
      input: CreateSolicitudContraloriaInput
    ): Promise<{ success: boolean; solicitud?: SolicitudProductoContraloria; error?: string }> => {
      try {
        setError(null);
        const created = await createSolicitudContraloriaInSupabase({
          ...input,
          sucursal: input.sucursal ?? activeSucursalRef.current ?? undefined,
        });
        upsertSolicitudInState(created);
        onCreatedRef.current?.(created);
        return { success: true, solicitud: created };
      } catch (err: unknown) {
        const msg =
          err instanceof Error
            ? err.message
            : 'No se pudo enviar la solicitud a Contraloría.';
        setError(msg);
        return { success: false, error: msg };
      }
    },
    [upsertSolicitudInState]
  );

  const resolveByDecision = useCallback(
    async (
      solicitudId: string,
      decision: 'APROBADA' | 'RECHAZADA',
      notaContraloria?: string,
      auditorName?: string
    ): Promise<{ success: boolean; solicitud?: SolicitudProductoContraloria; error?: string }> => {
      const target = solicitudes.find((s) => s.id === solicitudId);
      if (!target) {
        return { success: false, error: 'Solicitud no encontrada en la Bandeja de Entrada.' };
      }
      try {
        setError(null);
        const updated = await resolveSolicitudContraloriaInSupabase({
          solicitud: target,
          decision,
          notaContraloria,
          auditorName,
        });
        upsertSolicitudInState(updated);
        onResolvedRef.current?.(updated);
        return { success: true, solicitud: updated };
      } catch (err: unknown) {
        const msg =
          err instanceof Error
            ? err.message
            : 'No se pudo procesar la decisión en Contraloría.';
        setError(msg);
        return { success: false, error: msg };
      }
    },
    [solicitudes, upsertSolicitudInState]
  );

  const approveSolicitud = useCallback(
    (solicitudId: string, notaContraloria?: string, auditorName?: string) =>
      resolveByDecision(solicitudId, 'APROBADA', notaContraloria, auditorName),
    [resolveByDecision]
  );

  const rejectSolicitud = useCallback(
    (solicitudId: string, notaContraloria?: string, auditorName?: string) =>
      resolveByDecision(solicitudId, 'RECHAZADA', notaContraloria, auditorName),
    [resolveByDecision]
  );

  const pendingSolicitudes = useMemo(
    () => solicitudes.filter((s) => s.estado === 'PENDIENTE_APROBACION'),
    [solicitudes]
  );

  const nextCorrelativeCode = useMemo(
    () => computeNextSolicitudCorrelativeCode(solicitudes),
    [solicitudes]
  );

  return {
    solicitudes,
    pendingSolicitudes,
    pendingCount: pendingSolicitudes.length,
    nextCorrelativeCode,
    isLoading,
    isRealtimeConnected,
    error,
    refreshSolicitudes,
    submitSolicitud,
    approveSolicitud,
    rejectSolicitud,
  };
}
