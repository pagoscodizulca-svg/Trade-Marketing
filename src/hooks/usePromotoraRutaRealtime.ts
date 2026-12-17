import { useCallback, useEffect, useRef, useState } from 'react';
import type { RutaPromotoraRecord } from '../types/degustacionesPipeline';
import type { VerifiedAuthProfile } from '../services/authService';
import {
  fetchPortalRutaRecords,
  sortAndDeduplicateRutas,
} from '../services/promotoraRutaPortalService';
import { getSupabaseClient, isSupabaseConfigured } from '../services/supabaseClient';
import { getCaracasTodayYmd } from '../utils/caracasWeekCycle';
import {
  createUniqueRealtimeTopic,
  runRealtimeSubscriptionSafely,
  safeRemoveSupabaseChannel,
} from '../utils/supabaseRealtimeSafe';

export interface UsePromotoraRutaRealtimeOptions {
  profile: VerifiedAuthProfile | null;
  supervisorFilterPromotoraId?: string | null;
  onLiveBanner?: (message: string) => void;
  /** Permite pausar consultas y suscripción Realtime (ej. vista pública por `?token=`). */
  enabled?: boolean;
}

export interface UsePromotoraRutaRealtimeResult {
  routes: RutaPromotoraRecord[];
  isLoading: boolean;
  isRefreshing: boolean;
  isRealtimeConnected: boolean;
  lastSyncedAt: string | null;
  error: string | null;
  refreshRoutes: () => Promise<void>;
  applyOptimisticRouteUpdate: (updated: RutaPromotoraRecord) => void;
}

/**
 * Hook reactivo para `/portal/ruta`:
 * 1. Suscripción WebSocket `postgres_changes` autenticada con JWT sobre `public.rutas_promotoras`.
 * 2. Manejo instantáneo de `INSERT` (nueva asignación), `UPDATE` y `DELETE` (reasignación a otra promotora o cancelación).
 * 3. Respaldo automático de recarga segura al reconectar el canal, recuperar internet (`online`),
 *    volver a primer plano (`visibilitychange`) y reconciliación silenciosa cada 60 s.
 */
export function usePromotoraRutaRealtime({
  profile,
  supervisorFilterPromotoraId = null,
  onLiveBanner,
  enabled = true,
}: UsePromotoraRutaRealtimeOptions): UsePromotoraRutaRealtimeResult {
  const [routes, setRoutes] = useState<RutaPromotoraRecord[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [isRealtimeConnected, setIsRealtimeConnected] = useState<boolean>(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const inFlightFetchRef = useRef<boolean>(false);
  const hadDisconnectionRef = useRef<boolean>(false);
  const profileRef = useRef<VerifiedAuthProfile | null>(profile);
  profileRef.current = profile;
  const onLiveBannerRef = useRef(onLiveBanner);
  onLiveBannerRef.current = onLiveBanner;

  const profileUserId = profile?.userId ?? null;
  const profileStaffId = profile?.staffId ?? null;
  const profileEmail = String(profile?.email ?? '').trim().toLowerCase();
  const profileAppRole = profile?.appRole ?? null;
  const profileIsCoordinatorOrAdmin = Boolean(profile?.isCoordinatorOrAdmin);
  const profileSucursal = profile?.sucursal ?? null;
  const profileRegionsKey = Array.isArray(profile?.assignedRegions)
    ? profile.assignedRegions.join('|')
    : '';

  const canReadRoutes = Boolean(
    enabled &&
      profileUserId &&
      (profileAppRole === 'promotora' || profileIsCoordinatorOrAdmin)
  );

  const refreshRoutes = useCallback(async () => {
    const activeProfile = profileRef.current;
    if (!enabled || !activeProfile || !canReadRoutes || !isSupabaseConfigured) {
      setRoutes([]);
      setIsLoading(false);
      return;
    }
    if (inFlightFetchRef.current) return;
    inFlightFetchRef.current = true;
    setIsRefreshing(true);

    try {
      const fresh = await fetchPortalRutaRecords({
        profile: activeProfile,
        supervisorFilterPromotoraId,
      });
      setRoutes(Array.isArray(fresh) ? fresh : []);
      setError(null);
      setLastSyncedAt(new Date().toISOString());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error sincronizando tu ruta.');
    } finally {
      inFlightFetchRef.current = false;
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, [
    enabled,
    canReadRoutes,
    profileUserId,
    profileStaffId,
    profileEmail,
    profileAppRole,
    profileIsCoordinatorOrAdmin,
    profileSucursal,
    profileRegionsKey,
    supervisorFilterPromotoraId,
  ]);

  const refreshRoutesRef = useRef(refreshRoutes);
  refreshRoutesRef.current = refreshRoutes;

  const applyOptimisticRouteUpdate = useCallback((updated: RutaPromotoraRecord) => {
    setRoutes((prev) =>
      sortAndDeduplicateRutas(
        prev.map((item) => (item.id === updated.id ? { ...item, ...updated } : item))
      )
    );
  }, []);

  // Carga inicial verificada
  useEffect(() => {
    if (!enabled || !canReadRoutes) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    void refreshRoutes();
  }, [enabled, canReadRoutes, refreshRoutes]);

  // Suscripción Supabase Realtime (WebSocket con JWT de sesión)
  useEffect(() => {
    if (!enabled || !profileUserId || !canReadRoutes || !isSupabaseConfigured) {
      setIsRealtimeConnected(false);
      return;
    }

    // Para perfil promotora exigimos staffId o email verificado para filtrar además de RLS en servidor
    if (profileAppRole === 'promotora' && !profileStaffId && !profileEmail) {
      setIsRealtimeConnected(false);
      return;
    }

    const targetFilterStaffId =
      profileAppRole === 'promotora'
        ? profileStaffId
        : supervisorFilterPromotoraId || null;

    const ownsPromotoraRow = (row: Partial<RutaPromotoraRecord>): boolean => {
      if (profileIsCoordinatorOrAdmin) {
        return targetFilterStaffId ? row.promotora_id === targetFilterStaffId : true;
      }
      const rowEmail = String(row.promotora_email || '').trim().toLowerCase();
      const matchesStaff = Boolean(targetFilterStaffId && row.promotora_id === targetFilterStaffId);
      const matchesEmail = Boolean(profileEmail && rowEmail && rowEmail === profileEmail);
      return matchesStaff || matchesEmail;
    };

    const channelTopic = createUniqueRealtimeTopic(
      `portal-ruta:${profileUserId}:${targetFilterStaffId || profileEmail || 'all'}`
    );
    const pgFilterConfig: {
      event: '*';
      schema: 'public';
      table: 'rutas_promotoras';
      filter?: string;
    } = {
      event: '*',
      schema: 'public',
      table: 'rutas_promotoras',
      ...(targetFilterStaffId ? { filter: `promotora_id=eq.${targetFilterStaffId}` } : {}),
    };

    let activeClient: ReturnType<typeof getSupabaseClient> | null = null;
    const channel = runRealtimeSubscriptionSafely(
      () => {
        const client = getSupabaseClient();
        activeClient = client;
        return client
          .channel(channelTopic)
          .on('postgres_changes', pgFilterConfig, (payload) => {
            try {
              const todayYmd = getCaracasTodayYmd();

              if (payload.eventType === 'INSERT') {
                const incoming = payload.new as RutaPromotoraRecord | null | undefined;
                if (!incoming || !incoming.id || !ownsPromotoraRow(incoming)) {
                  return;
                }
                if (incoming.estado_ruta === 'CANCELADA') return;
                const incomingFecha = String(incoming.fecha ?? '');
                if (profileAppRole === 'promotora' && incomingFecha && incomingFecha < todayYmd) {
                  return;
                }

                setRoutes((prev) => sortAndDeduplicateRutas([...prev, incoming]));
                setLastSyncedAt(new Date().toISOString());
                onLiveBannerRef.current?.(
                  `Nueva degustación autorizada: ${incoming.cliente_nombre || 'PDV'} (${incomingFecha || todayYmd} · ${incoming.turno || 'Turno'})`
                );
                return;
              }

              if (payload.eventType === 'UPDATE') {
                const updated = payload.new as RutaPromotoraRecord | null | undefined;
                if (!updated || !updated.id) return;
                const noLongerMine = !ownsPromotoraRow(updated);
                const updatedFecha = String(updated.fecha ?? '');
                const expiredForPromotora =
                  profileAppRole === 'promotora' && Boolean(updatedFecha) && updatedFecha < todayYmd;

                if (updated.estado_ruta === 'CANCELADA' || noLongerMine || expiredForPromotora) {
                  setRoutes((prev) =>
                    prev.filter(
                      (r) =>
                        r.id !== updated.id &&
                        (!updated.cronograma_id || r.cronograma_id !== updated.cronograma_id)
                    )
                  );
                  setLastSyncedAt(new Date().toISOString());
                  onLiveBannerRef.current?.(
                    'Una degustación de la ruta fue actualizada por Coordinación.'
                  );
                  return;
                }

                setRoutes((prev) => {
                  const exists = prev.some((r) => r.id === updated.id);
                  const next = exists
                    ? prev.map((r) => (r.id === updated.id ? { ...r, ...updated } : r))
                    : [...prev, updated];
                  return sortAndDeduplicateRutas(next);
                });
                setLastSyncedAt(new Date().toISOString());
                return;
              }

              if (payload.eventType === 'DELETE') {
                const oldRow = (payload.old ?? {}) as Partial<RutaPromotoraRecord>;
                setRoutes((prev) =>
                  prev.filter(
                    (r) =>
                      (oldRow.id ? r.id !== oldRow.id : true) &&
                      (oldRow.cronograma_id ? r.cronograma_id !== oldRow.cronograma_id : true)
                  )
                );
                setLastSyncedAt(new Date().toISOString());
                onLiveBannerRef.current?.(
                  oldRow.cliente_nombre
                    ? `Ruta actualizada: se retiró ${oldRow.cliente_nombre} de tu programación.`
                    : 'Tu hoja de ruta fue actualizada por Coordinación.'
                );
              }
            } catch {
              // Ignorar eventos malformados sin tumbar el portal; la reconciliación periódica sincroniza.
            }
          })
          .on('postgres_changes', { event: '*', schema: 'public', table: 'productos' }, () => {
            void refreshRoutesRef.current();
          })
          .on('postgres_changes', { event: '*', schema: 'public', table: 'clientes' }, () => {
            void refreshRoutesRef.current();
          })
          .subscribe((status) => {
            if (status === 'SUBSCRIBED') {
              setIsRealtimeConnected(true);
              if (hadDisconnectionRef.current) {
                hadDisconnectionRef.current = false;
                void refreshRoutesRef.current();
              }
            } else if (
              status === 'CHANNEL_ERROR' ||
              status === 'TIMED_OUT' ||
              status === 'CLOSED'
            ) {
              setIsRealtimeConnected(false);
              hadDisconnectionRef.current = true;
            }
          });
      },
      () => {
        setIsRealtimeConnected(false);
        hadDisconnectionRef.current = true;
      }
    );

    return () => {
      safeRemoveSupabaseChannel(activeClient, channel);
    };
  }, [
    enabled,
    canReadRoutes,
    profileUserId,
    profileStaffId,
    profileEmail,
    profileAppRole,
    profileIsCoordinatorOrAdmin,
    supervisorFilterPromotoraId,
  ]);

  // Respaldo seguro para red móvil / supermercados: online, foco de pestaña y reconciliación cada 60s
  useEffect(() => {
    if (!enabled || !profileUserId || !canReadRoutes) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const handleOnline = () => {
      void refreshRoutesRef.current();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refreshRoutesRef.current();
      }
    };

    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshRoutesRef.current();
      }
    }, 60_000);

    return () => {
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.clearInterval(intervalId);
    };
  }, [enabled, profileUserId, canReadRoutes]);

  return {
    routes,
    isLoading,
    isRefreshing,
    isRealtimeConnected,
    lastSyncedAt,
    error,
    refreshRoutes,
    applyOptimisticRouteUpdate,
  };
}
