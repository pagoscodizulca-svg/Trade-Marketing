import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  Clock,
  Image as ImageIcon,
  Loader2,
  MapPin,
  Navigation,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import {
  SLOT_FOTO_CATALOG,
  SLOTS_FOTO_EVENTUAL,
  SLOTS_FOTO_FIJA,
  type AttendanceLocationSource,
  type SlotFotoAsistencia,
  evaluateAttendanceCompliance,
  formatServerTimestampCaracas,
  getCaracasTodayYmd,
} from '../../types/attendanceEvidences';
import {
  attachStreamAndWaitForVideoFrame,
  isCanvasFrameSolidBlack,
  isVideoElementFrameReady,
  requestResilientCameraStream,
} from '../../utils/cameraFrameGuard';
import { prepareMobilePhotoFile } from '../../utils/attendanceImageCompressor';
import {
  PortalAttendanceSubmitError,
  fetchPortalTodayAttendance,
  getCaracasClockAndPunctuality,
  loadPortalAsistenciaDraft,
  resyncPromotoraSession,
  savePortalActiveStore,
  savePortalAsistenciaDraft,
  submitPortalAttendanceEvidence,
  validatePortalImageFile,
  type AttendanceSubmitErrorCategory,
  type PortalClientOption,
  type PortalPromotoraContext,
  type PortalTodayAttendanceState,
} from '../../services/promotoraCampoService';
import { useDirectLocation } from '../../hooks/useDirectLocation';
import {
  formatLocationSourceLabel,
  IOS_SAFARI_GPS_COMPACT_HINT,
} from '../../utils/directLocationEngine';
import { PortalStoreSelector } from './PortalCatalogSelectors';
import {
  enqueuePortalAttendanceAction,
  isTransientOfflineOrNetworkError,
} from '../../services/portalOfflineQueueService';
import {
  getOfficialNowDate,
  getServerClockDriftInfo,
  subscribeServerClock,
  syncOfficialServerClock,
  type ServerClockDriftInfo,
} from '../../utils/serverCaracasClock';

interface PortalAsistenciaTabProps {
  context: PortalPromotoraContext;
  clients: PortalClientOption[];
  activeStore: string;
  onActiveStoreChange: (store: string) => void;
  onNotify: (message: string) => void;
  onActionQueuedOffline?: () => void;
}

interface CapturedGpsSummary {
  lat: number;
  lng: number;
  accuracy: number;
  locationSource: AttendanceLocationSource;
}

export const PortalAsistenciaTab: React.FC<PortalAsistenciaTabProps> = ({
  context,
  clients,
  activeStore,
  onActiveStoreChange,
  onNotify,
  onActionQueuedOffline,
}) => {
  const [todayYmd, setTodayYmd] = useState<string>(() => getCaracasTodayYmd());
  const [clockDrift, setClockDrift] = useState<ServerClockDriftInfo>(() =>
    getServerClockDriftInfo()
  );
  const [initialDraft] = useState(() => loadPortalAsistenciaDraft());
  const hasPreservedDraftSlotRef = useRef(Boolean(initialDraft?.selectedSlot));
  const activeStoreRef = useRef<string>(activeStore);
  const userClearedStoreRef = useRef<boolean>(false);
  const storeSectionRef = useRef<HTMLDivElement | null>(null);
  const [selectedZona, setSelectedZona] = useState<string>(
    initialDraft?.selectedZona || context.direccion || context.region
  );

  useEffect(() => {
    activeStoreRef.current = activeStore;
  }, [activeStore]);
  const [todayState, setTodayState] = useState<PortalTodayAttendanceState>({
    jornada: null,
    evidencias: [],
    signedUrlsByEvidenceId: {},
  });
  const [isSyncing, setIsSyncing] = useState(false);

  const safeClients = useMemo(
    () => (Array.isArray(clients) ? clients.filter((c) => c && typeof c.nombre === 'string') : []),
    [clients]
  );
  const safeActiveStore = String(activeStore ?? '');

  const rawEffectiveProfile = todayState.jornada?.perfil_aplicado || context.perfilAsistencia;
  const effectiveProfile =
    String(rawEffectiveProfile ?? '').trim().toUpperCase() === 'EVENTUAL' ? 'EVENTUAL' : 'FIJA';
  const allowedSlots = useMemo<readonly SlotFotoAsistencia[]>(
    () => (effectiveProfile === 'EVENTUAL' ? SLOTS_FOTO_EVENTUAL : SLOTS_FOTO_FIJA),
    [effectiveProfile]
  );

  const [selectedSlot, setSelectedSlot] = useState<SlotFotoAsistencia>(() => {
    const defaultSlots: readonly SlotFotoAsistencia[] =
      String(context.perfilAsistencia ?? '').trim().toUpperCase() === 'EVENTUAL'
        ? SLOTS_FOTO_EVENTUAL
        : SLOTS_FOTO_FIJA;
    if (initialDraft?.selectedSlot && defaultSlots.includes(initialDraft.selectedSlot)) {
      return initialDraft.selectedSlot;
    }
    return defaultSlots[0];
  });

  // Mantener `selectedSlot` sincronizado si el perfil pasa de fallback FIJA a EVENTUAL tras hidratar
  useEffect(() => {
    if (!allowedSlots.includes(selectedSlot)) {
      setSelectedSlot(allowedSlots[0]);
    }
  }, [allowedSlots, selectedSlot]);

  // Rehidratar tienda desde borrador si Android Chrome recargó al volver de Cámara Nativa
  useEffect(() => {
    if (initialDraft?.activeStore && !safeActiveStore.trim()) {
      savePortalActiveStore(initialDraft.activeStore);
      onActiveStoreChange(initialDraft.activeStore);
    }
  }, [safeActiveStore, initialDraft, onActiveStoreChange]);

  const persistDraftSnapshot = useCallback(
    (
      overrides?: Partial<{
        activeStore: string;
        selectedZona: string;
        selectedSlot: SlotFotoAsistencia;
      }>
    ) => {
      savePortalAsistenciaDraft({
        activeStore: overrides?.activeStore ?? safeActiveStore,
        selectedZona: overrides?.selectedZona ?? selectedZona,
        selectedSlot: overrides?.selectedSlot ?? selectedSlot,
        promotoraId: context.promotoraId,
      });
    },
    [safeActiveStore, context.promotoraId, selectedSlot, selectedZona]
  );

  // Reloj VE en vivo sincronizado con el servidor oficial (inmune a reloj adelantado/atrasado en iOS/Android)
  const [clockInfo, setClockInfo] = useState(() => getCaracasClockAndPunctuality());
  useEffect(() => {
    const refreshClockAndDay = () => {
      setClockInfo(getCaracasClockAndPunctuality());
      const nextYmd = getCaracasTodayYmd();
      setTodayYmd((prev) => (prev === nextYmd ? prev : nextYmd));
      setClockDrift(getServerClockDriftInfo());
    };

    const unsubscribe = subscribeServerClock(() => {
      refreshClockAndDay();
    });

    const triggerSync = () => {
      void syncOfficialServerClock().then(() => {
        refreshClockAndDay();
      });
    };

    triggerSync();

    const id = window.setInterval(refreshClockAndDay, 15_000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') triggerSync();
    };
    window.addEventListener('focus', triggerSync);
    window.addEventListener('online', triggerSync);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      unsubscribe();
      window.clearInterval(id);
      window.removeEventListener('focus', triggerSync);
      window.removeEventListener('online', triggerSync);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const selectedClientMeta = useMemo(() => {
    const clean = safeActiveStore.trim().toLowerCase();
    if (!clean) return null;
    return safeClients.find((c) => String(c.nombre ?? '').trim().toLowerCase() === clean) ?? null;
  }, [safeClients, safeActiveStore]);

  // Motor de ubicación directa en cascada (3 capas + caché <60s + auto-recuperación iOS/Android)
  const {
    location: gpsLocation,
    isCapturing: isCapturingGps,
    permissionDeniedHint,
    errorMessage: gpsError,
    triggerDirectCapture,
    setManualFallbackLocation,
  } = useDirectLocation({
    pdvNombre: activeStore,
    clienteId: selectedClientMeta?.id ?? null,
    region: context.region,
    sucursal: context.sucursal,
    enabled: true,
    autoPrewarm: true,
  });

  // Disparo síncrono por gesto natural de usuario (cumple política User Gesture de iOS Safari WebKit)
  const triggerGpsOnNaturalGesture = useCallback(() => {
    if (!gpsLocation || gpsLocation.locationSource === 'ip_fallback') {
      void triggerDirectCapture({ forceFresh: gpsLocation?.locationSource === 'ip_fallback' });
    }
  }, [gpsLocation, triggerDirectCapture]);

  const requestGps = useCallback(() => {
    void triggerDirectCapture({ forceFresh: true });
  }, [triggerDirectCapture]);

  // Estado cámara y archivo
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | Blob | null>(null);
  const [isPreparingPhoto, setIsPreparingPhoto] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  // Envío (doble candado contra doble clic + AbortController en desmontaje)
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const submitAbortRef = useRef<AbortController | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitErrorCategory, setSubmitErrorCategory] =
    useState<AttendanceSubmitErrorCategory | null>(null);
  const [isResyncingSession, setIsResyncingSession] = useState(false);
  const [savedSummary, setSavedSummary] = useState<{
    slot: SlotFotoAsistencia;
    store: string;
    timeVe: string;
    gps: CapturedGpsSummary;
  } | null>(null);

  const [isVideoReady, setIsVideoReady] = useState(false);
  const [isCapturingFrame, setIsCapturingFrame] = useState(false);
  const [cameraSessionId, setCameraSessionId] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const nativeCameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);

  const stopCamera = useCallback(() => {
    if (videoRef.current) {
      try {
        videoRef.current.pause();
        videoRef.current.srcObject = null;
      } catch {
        /* ignorar al desmontar */
      }
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    setIsVideoReady(false);
    setIsCameraActive(false);
  }, []);

  // Limpieza exclusiva al desmontar el componente (jamás matar la cámara cuando cambia previewUrl)
  useEffect(() => {
    return () => {
      submitAbortRef.current?.abort();
      stopCamera();
    };
  }, [stopCamera]);

  // Liberación independiente de ObjectURLs previos sin tocar el stream de cámara activo
  useEffect(() => {
    return () => {
      if (previewUrl && previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  // Vincula el MediaStream al elemento <video> de forma determinista DESPUÉS del commit de React
  // y espera a que el primer fotograma real esté decodificado (elimina pantalla negra en móviles).
  useEffect(() => {
    if (!isCameraActive || cameraSessionId === 0) return;
    const stream = streamRef.current;
    const video = videoRef.current;
    if (!stream || !video) return;

    let cancelled = false;
    setIsVideoReady(false);

    const handleTrackEnded = () => {
      if (cancelled) return;
      stopCamera();
      setFileError(
        'La cámara integrada se detuvo. Puedes reintentar o usar "Cámara Nativa".'
      );
    };

    const tracks = stream.getVideoTracks();
    tracks.forEach((t) => t.addEventListener('ended', handleTrackEnded));

    void attachStreamAndWaitForVideoFrame(video, stream, { timeoutMs: 4500 }).then((res) => {
      if (cancelled) return;
      if (res.ready) {
        setIsVideoReady(true);
        setFileError(null);
      } else {
        stopCamera();
        setFileError(
          res.reason ||
            'La cámara integrada mostró pantalla negra. Usa "Cámara Nativa" para tomar la foto.'
        );
      }
    });

    return () => {
      cancelled = true;
      tracks.forEach((t) => t.removeEventListener('ended', handleTrackEnded));
    };
  }, [isCameraActive, cameraSessionId, stopCamera]);

  const syncTodayAttendance = useCallback(async () => {
    setIsSyncing(true);
    try {
      const data = await fetchPortalTodayAttendance({
        promotoraId: context.promotoraId,
        authUserId: context.authUserId,
        fechaJornada: todayYmd,
      });
      if (!data) return;
      const safeEvidencias = Array.isArray(data.evidencias) ? data.evidencias : [];
      setTodayState({
        jornada: data.jornada ?? null,
        evidencias: safeEvidencias,
        signedUrlsByEvidenceId:
          data.signedUrlsByEvidenceId && typeof data.signedUrlsByEvidenceId === 'object'
            ? data.signedUrlsByEvidenceId
            : {},
      });

      // Si la promotora ya abrió jornada hoy (p. ej. registró Ingreso y vuelve para cargar Salida),
      // heredar automáticamente el PDV de su propia jornada abierta cuando el selector esté vacío.
      const todayShiftPdv = String(data.jornada?.pdv_nombre || '').trim();
      if (
        todayShiftPdv &&
        !String(activeStoreRef.current ?? '').trim() &&
        !userClearedStoreRef.current
      ) {
        activeStoreRef.current = todayShiftPdv;
        savePortalActiveStore(todayShiftPdv);
        onActiveStoreChange(todayShiftPdv);
      }
      const todayShiftZona = String(data.jornada?.zona || '').trim();
      if (todayShiftZona) {
        setSelectedZona((curr) => curr || todayShiftZona);
      }

      const profileNow = data.jornada?.perfil_aplicado || context.perfilAsistencia;
      const slotsNow: readonly SlotFotoAsistencia[] =
        String(profileNow ?? '').trim().toUpperCase() === 'EVENTUAL'
          ? SLOTS_FOTO_EVENTUAL
          : SLOTS_FOTO_FIJA;
      if (hasPreservedDraftSlotRef.current) {
        hasPreservedDraftSlotRef.current = false;
        setSelectedSlot((curr) => (slotsNow.includes(curr) ? curr : slotsNow[0]));
      } else {
        const uploadedSet = new Set(safeEvidencias.map((e) => e.slot_foto));
        const nextMissing =
          slotsNow.find((s) => !uploadedSet.has(s)) || slotsNow[slotsNow.length - 1];
        setSelectedSlot(nextMissing);
      }
    } finally {
      setIsSyncing(false);
    }
  }, [
    context.authUserId,
    context.perfilAsistencia,
    context.promotoraId,
    onActiveStoreChange,
    todayYmd,
  ]);

  useEffect(() => {
    void syncTodayAttendance();
  }, [syncTodayAttendance]);

  const startInAppCamera = async (mode: 'user' | 'environment' = facingMode) => {
    setFileError(null);
    triggerGpsOnNaturalGesture();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      persistDraftSnapshot();
      nativeCameraInputRef.current?.click();
      return;
    }
    try {
      stopCamera();
      const stream = await requestResilientCameraStream(mode);
      streamRef.current = stream;
      setIsVideoReady(false);
      setIsCameraActive(true);
      setCameraSessionId((n) => n + 1);
    } catch {
      stopCamera();
      persistDraftSnapshot();
      nativeCameraInputRef.current?.click();
    }
  };

  const handleCaptureSelfie = async () => {
    const video = videoRef.current;
    if (!video || isCapturingFrame) return;
    if (!isVideoElementFrameReady(video)) {
      setFileError(
        'La cámara todavía se está enfocando. Espera un segundo o utiliza "Cámara Nativa".'
      );
      return;
    }

    setIsCapturingFrame(true);
    setFileError(null);
    try {
      const width = video.videoWidth;
      const height = video.videoHeight;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        setFileError('No se pudo inicializar la captura de imagen.');
        return;
      }

      // Reintentar hasta 3 fotogramas si el sensor del teléfono aún está saliendo de exposición negra
      let capturedValidFrame = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        if (facingMode === 'user') {
          ctx.translate(width, 0);
          ctx.scale(-1, 1);
        }
        ctx.drawImage(video, 0, 0, width, height);
        ctx.restore();

        if (!isCanvasFrameSolidBlack(ctx, width, height)) {
          capturedValidFrame = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 220));
      }

      if (!capturedValidFrame) {
        stopCamera();
        setFileError(
          'Se detectó un fotograma completamente en negro desde la cámara integrada. Presiona "Cámara Nativa" para capturar la foto correctamente.'
        );
        return;
      }

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.88)
      );
      if (!blob || blob.size < 1024) {
        setFileError(
          'No se pudo capturar una fotografía válida desde la cámara. Intenta con "Cámara Nativa".'
        );
        return;
      }
      setSelectedFile(blob);
      setPreviewUrl(URL.createObjectURL(blob));
      stopCamera();
    } finally {
      setIsCapturingFrame(false);
    }
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawFile = e.target.files?.[0];
    e.target.value = '';
    if (!rawFile) return;
    setFileError(null);
    setSelectedFile(null);
    setIsPreparingPhoto(true);
    try {
      const prepared = await prepareMobilePhotoFile(rawFile, {
        maxLongestSidePx: 1440,
        quality: 0.82,
        fallbackName: 'asistencia',
      });
      validatePortalImageFile(prepared.file);
      setSelectedFile(prepared.file);
      setPreviewUrl(URL.createObjectURL(prepared.file));
      stopCamera();
    } catch (err) {
      setFileError(err instanceof Error ? err.message : 'Archivo de imagen inválido.');
    } finally {
      setIsPreparingPhoto(false);
    }
  };

  const handleResyncSession = async () => {
    if (isResyncingSession) return;
    setIsResyncingSession(true);
    try {
      const res = await resyncPromotoraSession();
      if (res.ok) {
        setSubmitError(null);
        setSubmitErrorCategory(null);
        onNotify('Sesión re-sincronizada. Ya puedes presionar "Certificar & Guardar Asistencia".');
        await syncTodayAttendance();
      } else {
        setSubmitErrorCategory('SESSION_EXPIRED');
        setSubmitError(
          res.error ||
            'No se pudo renovar la sesión automáticamente. Cierra sesión e ingresa nuevamente.'
        );
      }
    } finally {
      setIsResyncingSession(false);
    }
  };

  const effectiveActiveStore =
    activeStore.trim() ||
    (!userClearedStoreRef.current ? String(todayState.jornada?.pdv_nombre || '').trim() : '');

  const scrollToStoreSelector = useCallback(() => {
    storeSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);

  const handleSubmitAttendance = async () => {
    if (isSubmitting || isSubmittingRef.current || isPreparingPhoto) return;
    setSubmitError(null);
    setSubmitErrorCategory(null);

    const resolvedStore = effectiveActiveStore;
    if (!resolvedStore) {
      setSubmitErrorCategory('VALIDATION_ERROR');
      setSubmitError(
        'Selecciona primero tu Punto de Venta (PDV) arriba antes de certificar asistencia.'
      );
      scrollToStoreSelector();
      return;
    }
    if (!activeStore.trim()) {
      savePortalActiveStore(resolvedStore);
      onActiveStoreChange(resolvedStore);
    }
    if (!selectedFile) {
      setSubmitErrorCategory('VALIDATION_ERROR');
      setSubmitError('Toma una fotografía o selecciona una evidencia válida (JPEG/PNG/WebP).');
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    const controller = new AbortController();
    submitAbortRef.current = controller;
    try {
      const resolvedLoc = gpsLocation ?? (await triggerDirectCapture({ forceFresh: true }));
      if (!resolvedLoc) {
        setSubmitErrorCategory('NETWORK_OFFLINE');
        setSubmitError(
          'No se pudo obtener ubicación (ni GPS ni respaldo de red). Verifica tu conexión y reintenta.'
        );
        return;
      }

      const result = await submitPortalAttendanceEvidence({
        context,
        slotFoto: selectedSlot,
        pdvNombre: resolvedStore,
        zona: selectedZona,
        lat: resolvedLoc.lat,
        lng: resolvedLoc.lng,
        gpsAccuracy: resolvedLoc.accuracyMeters,
        locationSource: resolvedLoc.locationSource,
        imageFile: selectedFile,
        fechaJornada: todayYmd,
        signal: controller.signal,
      });

      const timeVe = formatServerTimestampCaracas(result.evidencia.capturado_en_servidor);
      setSavedSummary({
        slot: selectedSlot,
        store: resolvedStore,
        timeVe,
        gps: {
          lat: resolvedLoc.lat,
          lng: resolvedLoc.lng,
          accuracy: resolvedLoc.accuracyMeters,
          locationSource: resolvedLoc.locationSource,
        },
      });
      onNotify(
        `Asistencia registrada (${SLOT_FOTO_CATALOG[selectedSlot].shortBadge}) • ${timeVe} UTC-4`
      );
      await syncTodayAttendance();
    } catch (err) {
      const canQueueAttendanceOffline =
        isTransientOfflineOrNetworkError(err) && Boolean(selectedFile);
      if (canQueueAttendanceOffline && selectedFile) {
        try {
          const fallbackLoc = gpsLocation;
          await enqueuePortalAttendanceAction({
            slotFoto: selectedSlot,
            pdvNombre: resolvedStore,
            zona: selectedZona,
            lat: fallbackLoc?.lat ?? null,
            lng: fallbackLoc?.lng ?? null,
            gpsAccuracy: fallbackLoc?.accuracyMeters ?? null,
            locationSource: fallbackLoc?.locationSource ?? 'gps_high',
            fechaJornada: todayYmd,
            imageFile: selectedFile,
          });
          setSavedSummary({
            slot: selectedSlot,
            store: resolvedStore,
            timeVe: 'En cola offline (se sincronizará al volver la señal)',
            gps: {
              lat: fallbackLoc?.lat ?? 0,
              lng: fallbackLoc?.lng ?? 0,
              accuracy: fallbackLoc?.accuracyMeters ?? 0,
              locationSource: fallbackLoc?.locationSource ?? 'gps_high',
            },
          });
          onActionQueuedOffline?.();
          onNotify(
            `Sin señal: asistencia (${SLOT_FOTO_CATALOG[selectedSlot].shortBadge}) resguardada en cola offline. Se enviará automáticamente al volver la red.`
          );
          return;
        } catch {
          // Si falló IndexedDB, mostrar error original clasificado
        }
      }
      if (err instanceof PortalAttendanceSubmitError) {
        setSubmitErrorCategory(err.category);
        setSubmitError(err.message);
      } else {
        setSubmitErrorCategory('UNKNOWN');
        setSubmitError(
          err instanceof Error ? err.message : 'No se pudo certificar la asistencia en Supabase.'
        );
      }
    } finally {
      submitAbortRef.current = null;
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const uploadedSlots = useMemo(
    () => todayState.evidencias.map((e) => e.slot_foto),
    [todayState.evidencias]
  );
  const compliance = useMemo(
    () => evaluateAttendanceCompliance(effectiveProfile, uploadedSlots),
    [effectiveProfile, uploadedSlots]
  );

  return (
    <div className="space-y-4 pb-6" data-testid="portal-asistencia-tab">
      {/* Encabezado y Selector de PDV */}
      <div
        ref={storeSectionRef}
        className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-4 shadow-xl space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-red-600/20 border border-red-500/40 text-red-500 flex items-center justify-center shrink-0">
              <Navigation className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-xs font-black text-white uppercase tracking-wider">
                Marcaje de Asistencia en PDV
              </h2>
              <p className="text-[10px] text-neutral-400 font-mono">
                Evidencia Storage Privado • GPS + Hora VE ({context.region})
              </p>
            </div>
          </div>
          <span className="px-2 py-0.5 rounded-full bg-emerald-950/80 text-emerald-400 border border-emerald-500/30 text-[9px] font-bold font-mono">
            {effectiveProfile === 'FIJA' ? 'FIJA • 2 Fotos' : 'EVENTUAL • 4 Fotos'}
          </span>
        </div>

        <div className="pt-2 border-t border-neutral-800/80">
          <PortalStoreSelector
            value={activeStore}
            onChange={(storeName, client) => {
              userClearedStoreRef.current = !storeName.trim();
              savePortalActiveStore(storeName);
              onActiveStoreChange(storeName);
              if (storeName.trim() && submitErrorCategory === 'VALIDATION_ERROR') {
                setSubmitError(null);
                setSubmitErrorCategory(null);
              }
              if (client?.zona) setSelectedZona(client.zona);
            }}
            clients={clients}
            label="Punto de Venta / Sucursal:"
            testIdPrefix="asistencia-store"
          />
        </div>
      </div>

      {savedSummary ? (
        <div
          data-testid="portal-asistencia-success"
          className="bg-[#0d0d0d] border border-emerald-500/40 rounded-2xl p-6 text-center space-y-4 shadow-xl"
        >
          <div className="w-14 h-14 rounded-2xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-400 flex items-center justify-center mx-auto">
            <CheckCircle2 className="w-8 h-8" />
          </div>
          <div>
            <h3 className="text-base font-black text-white">¡Marcaje Registrado Exitosamente!</h3>
            <p className="text-xs text-neutral-400 mt-1">
              Sincronizado en tiempo real con Módulo 1 → Informe → Asistencia en PDV.
            </p>
          </div>
          <div className="p-3 bg-[#171717] rounded-xl border border-neutral-800 text-xs text-left space-y-1 font-mono">
            <p className="text-white">
              <strong>Hito:</strong>{' '}
              <span className="text-red-400">
                {(SLOT_FOTO_CATALOG[savedSummary.slot] ?? SLOT_FOTO_CATALOG.JORNADA_INGRESO).cardTitle}
              </span>
            </p>
            <p className="text-neutral-300">
              <strong>Comercio:</strong> {savedSummary.store}
            </p>
            <p className="text-emerald-400 text-[11px]">
              <strong>Hora VE:</strong> {savedSummary.timeVe} •{' '}
              <strong>{formatLocationSourceLabel(savedSummary.gps.locationSource)}:</strong>{' '}
              {savedSummary.gps.lat}, {savedSummary.gps.lng} (±{savedSummary.gps.accuracy}m)
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setSavedSummary(null);
              setSelectedFile(null);
              setPreviewUrl(null);
            }}
            className="w-full py-3.5 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-xs uppercase tracking-wider cursor-pointer"
          >
            Realizar Otro Marcaje
          </button>
        </div>
      ) : (
        <>
          {/* Horario Oficial y Puntualidad */}
          <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-3.5 space-y-2 shadow-xl">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-red-400 shrink-0" />
                <span className="text-[10px] font-black uppercase tracking-wider text-white">
                  Horario Oficial de Ingreso PDV
                </span>
              </div>
              <span
                className={`px-2 py-0.5 rounded-full border text-[9px] font-black font-mono ${
                  clockInfo.status === 'puntual'
                    ? 'bg-emerald-950/70 border-emerald-500/40 text-emerald-300'
                    : clockInfo.status === 'tolerancia'
                      ? 'bg-sky-950/70 border-sky-500/40 text-sky-300'
                      : 'bg-amber-950/70 border-amber-500/40 text-amber-300'
                }`}
              >
                Hora VE: {clockInfo.formattedTime}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-[10px] font-mono">
              <div className="bg-[#151515] border border-neutral-800/80 rounded-xl px-2.5 py-1.5">
                <span className="text-neutral-400 block text-[9px]">Entrada Estándar:</span>
                <strong className="text-emerald-400">8:00 AM – 9:00 AM</strong>
              </div>
              <div className="bg-[#151515] border border-neutral-800/80 rounded-xl px-2.5 py-1.5">
                <span className="text-neutral-400 block text-[9px]">Límite Tolerancia:</span>
                <strong className="text-sky-400">Hasta las 9:15 AM</strong>
              </div>
            </div>
            {clockDrift.hasSignificantDrift && (
              <div
                data-testid="asistencia-server-clock-adjusted"
                className="px-2.5 py-1.5 rounded-xl bg-amber-950/50 border border-amber-500/40 text-[10px] font-mono text-amber-200 flex items-center gap-1.5"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>
                  Reloj del equipo desfasado: fecha y hora ajustadas automáticamente a Venezuela oficial ({todayYmd}).
                </span>
              </div>
            )}
          </div>

          {/* Estado de Jornada de Hoy (Condicional FIJA=2 / EVENTUAL=4) */}
          <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-3.5 space-y-2.5 shadow-xl">
            <div className="flex items-center justify-between flex-wrap gap-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-300 flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>
                  Jornada de Hoy ({todayYmd}):
                </span>
              </span>
              <div className="flex items-center gap-1.5">
                <span className="px-2 py-0.5 rounded-md bg-emerald-950/60 border border-emerald-500/30 text-emerald-300 text-[10px] font-mono font-bold">
                  {compliance.fractionLabel} • {compliance.statusLabel}
                </span>
                <button
                  type="button"
                  onClick={() => void syncTodayAttendance()}
                  disabled={isSyncing}
                  className="px-2 py-0.5 rounded-md bg-neutral-800 hover:bg-neutral-700 text-neutral-300 text-[10px] font-mono flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 text-emerald-400 ${isSyncing ? 'animate-spin' : ''}`} />
                  <span>Sincronizar</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              {allowedSlots.map((slot) => {
                const meta = SLOT_FOTO_CATALOG[slot] ?? SLOT_FOTO_CATALOG.JORNADA_INGRESO;
                const ev = todayState.evidencias.find((e) => e.slot_foto === slot);
                const isSelected = selectedSlot === slot;
                const thumbUrl = ev ? todayState.signedUrlsByEvidenceId[ev.id] : null;
                return (
                  <button
                    key={slot}
                    type="button"
                    data-testid={`slot-btn-${slot}`}
                    onClick={() => {
                      setSelectedSlot(slot);
                      triggerGpsOnNaturalGesture();
                    }}
                    className={`p-2 rounded-xl border text-left transition-all cursor-pointer flex items-center justify-between gap-2 ${
                      ev
                        ? 'bg-emerald-950/30 border-emerald-500/40 text-emerald-300'
                        : isSelected
                          ? 'bg-red-950/60 border-red-500 text-white'
                          : 'bg-[#171717] border-neutral-800 text-neutral-300 hover:border-neutral-700'
                    }`}
                  >
                    <div className="min-w-0">
                      <span className="text-[10px] font-black block truncate">
                        {meta.shortBadge}
                      </span>
                      <span className="text-[9px] font-mono block truncate opacity-80">
                        {ev
                          ? `✓ ${formatServerTimestampCaracas(ev.capturado_en_servidor)}`
                          : 'Pendiente • Tocar'}
                      </span>
                    </div>
                    {thumbUrl && (
                      <img
                        src={thumbUrl}
                        alt={meta.shortBadge}
                        className="w-8 h-8 rounded-lg object-cover border border-emerald-500/40 shrink-0"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 1. Selector de Hito */}
          <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-4 space-y-2.5 shadow-xl">
            <span className="text-[10px] font-bold uppercase tracking-wider text-red-400 block">
              1. Hito Fotográfico Activo (
              {(SLOT_FOTO_CATALOG[selectedSlot] ?? SLOT_FOTO_CATALOG.JORNADA_INGRESO).cardTitle}):
            </span>
            <div className="grid grid-cols-2 gap-2">
              {allowedSlots.map((slot) => {
                const slotMeta = SLOT_FOTO_CATALOG[slot] ?? SLOT_FOTO_CATALOG.JORNADA_INGRESO;
                return (
                <button
                  key={slot}
                  type="button"
                  onClick={() => {
                    setSelectedSlot(slot);
                    triggerGpsOnNaturalGesture();
                  }}
                  className={`py-2.5 px-2 rounded-xl border text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                    selectedSlot === slot
                      ? 'bg-red-600 border-red-500 text-white shadow-lg shadow-red-950/60'
                      : 'bg-[#171717] border-neutral-800 text-neutral-400 hover:text-white'
                  }`}
                >
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{slotMeta.shortBadge}</span>
                </button>
                );
              })}
            </div>
          </div>

          {/* 2. Validación Satelital GPS */}
          <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-4 space-y-3 shadow-xl">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-300">
                2. Validación Satelital de Coordenadas (GPS):
              </span>
              <button
                type="button"
                onClick={requestGps}
                disabled={isCapturingGps}
                className="px-2 py-0.5 rounded-md bg-neutral-800 hover:bg-neutral-700 text-neutral-300 text-[10px] font-mono flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 ${isCapturingGps ? 'animate-spin' : ''}`} />
                <span>Actualizar</span>
              </button>
            </div>

            {gpsLocation ? (
              <div className="space-y-2">
                <div
                  data-testid="asistencia-gps-validated"
                  data-location-source={gpsLocation.locationSource}
                  className={`p-3 bg-[#171717] rounded-xl border flex items-center justify-between gap-2 ${
                    gpsLocation.locationSource === 'ip_fallback'
                      ? 'border-amber-500/45'
                      : 'border-emerald-500/40'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div
                      className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                        gpsLocation.locationSource === 'ip_fallback'
                          ? 'bg-amber-950/70 text-amber-400'
                          : 'bg-emerald-950 text-emerald-400'
                      }`}
                    >
                      <ShieldCheck className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <span
                        className={`text-xs font-bold block font-mono truncate ${
                          gpsLocation.locationSource === 'ip_fallback'
                            ? 'text-amber-300'
                            : 'text-emerald-400'
                        }`}
                      >
                        {gpsLocation.locationSource === 'gps_high'
                          ? `GPS Validado (±${gpsLocation.accuracyMeters}m)`
                          : gpsLocation.locationSource === 'wifi_cell'
                            ? `Ubicación Wi-Fi / Red Validada (±${gpsLocation.accuracyMeters}m)`
                            : `Respaldo Auditado Activo (±${gpsLocation.accuracyMeters}m)`}
                      </span>
                      <span className="text-[10px] text-neutral-400 font-mono block truncate">
                        Lat: {gpsLocation.lat} • Lng: {gpsLocation.lng}
                        {gpsLocation.label ? ` • ${gpsLocation.label}` : ''}
                      </span>
                    </div>
                  </div>
                  <MapPin
                    className={`w-4 h-4 shrink-0 ${
                      gpsLocation.locationSource === 'ip_fallback'
                        ? 'text-amber-400'
                        : 'text-emerald-400'
                    }`}
                  />
                </div>
                {permissionDeniedHint && gpsLocation.locationSource === 'ip_fallback' && (
                  <p
                    data-testid="asistencia-safari-gps-hint"
                    className="text-[10px] text-neutral-400 font-mono leading-snug px-1"
                  >
                    {IOS_SAFARI_GPS_COMPACT_HINT}
                  </p>
                )}
              </div>
            ) : isCapturingGps ? (
              <div className="p-3 bg-[#171717] rounded-xl border border-neutral-800 flex items-center justify-center gap-2 text-xs text-neutral-400 font-mono">
                <Loader2 className="w-4 h-4 animate-spin text-red-500" />
                <span>Obteniendo coordenadas directas (GPS / Red)...</span>
              </div>
            ) : gpsError ? (
              <div className="p-3 bg-red-950/40 border border-red-500/40 rounded-xl space-y-2">
                <div className="flex items-center gap-2 text-red-300 text-xs">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-red-400" />
                  <span>{gpsError}</span>
                </div>
                {permissionDeniedHint && (
                  <p
                    data-testid="asistencia-safari-gps-hint"
                    className="text-[10px] text-neutral-300 font-mono leading-snug"
                  >
                    {IOS_SAFARI_GPS_COMPACT_HINT}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={requestGps}
                    className="flex-1 py-2 bg-red-600 hover:bg-red-500 text-white rounded-lg text-xs font-bold cursor-pointer"
                  >
                    Reintentar Captura GPS
                  </button>
                  {context.isManagerOrAdmin && (
                    <button
                      type="button"
                      data-testid="asistencia-gps-supervision-fallback"
                      onClick={() => {
                        setManualFallbackLocation({
                          lat: context.region === 'Valencia' ? 10.16202 : 10.65445,
                          lng: context.region === 'Valencia' ? -68.00765 : -71.64058,
                          accuracyMeters: 25,
                          locationSource: 'ip_fallback',
                          capturedAtMs: getOfficialNowDate().getTime(),
                          capturedAtIso: getOfficialNowDate().toISOString(),
                          label: `Sede ${context.region}`,
                        });
                      }}
                      className="px-3 py-2 bg-neutral-800 hover:bg-neutral-700 border border-neutral-600 text-neutral-200 rounded-lg text-[11px] font-bold cursor-pointer"
                    >
                      Usar GPS Sede ({context.region})
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="p-3 bg-[#171717] rounded-xl border border-neutral-800 flex items-center justify-center gap-2 text-xs text-neutral-400 font-mono">
                <Loader2 className="w-4 h-4 animate-spin text-red-500" />
                <span>Obteniendo coordenadas satelitales...</span>
              </div>
            )}
          </div>

          {/* 3. Cámara In-App WebRTC + Cámara Nativa + Galería */}
          <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-4 space-y-3 shadow-xl">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-300">
                3. Fotografía de Evidencia (iPhone HEIC / JPG / PNG / WebP · Ajuste automático):
              </span>
              {isCameraActive && (
                <button
                  type="button"
                  onClick={() => {
                    const next = facingMode === 'user' ? 'environment' : 'user';
                    setFacingMode(next);
                    void startInAppCamera(next);
                  }}
                  className="px-2 py-0.5 rounded-md bg-neutral-800 hover:bg-neutral-700 text-neutral-300 text-[10px] flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>{facingMode === 'user' ? 'Trasera' : 'Frontal'}</span>
                </button>
              )}
            </div>

            <div className="relative aspect-[4/3] bg-black rounded-xl overflow-hidden border border-neutral-800 flex items-center justify-center">
              {isCameraActive ? (
                <>
                  <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted
                    onLoadedMetadata={() => {
                      if (videoRef.current) {
                        videoRef.current.play().catch(() => undefined);
                        if (isVideoElementFrameReady(videoRef.current)) {
                          setIsVideoReady(true);
                        }
                      }
                    }}
                    onPlaying={() => {
                      if (isVideoElementFrameReady(videoRef.current)) {
                        setIsVideoReady(true);
                      }
                    }}
                    className={`w-full h-full object-cover ${facingMode === 'user' ? 'scale-x-[-1]' : ''}`}
                  />
                  {!isVideoReady && (
                    <div className="absolute inset-0 bg-neutral-950/90 flex flex-col items-center justify-center gap-2 text-center px-4">
                      <Loader2 className="w-7 h-7 animate-spin text-red-500" />
                      <p className="text-xs font-bold text-white">Iniciando sensor de cámara…</p>
                      <p className="text-[10px] text-neutral-400">
                        Si tu equipo tarda, puedes usar el botón «Cámara Nativa» debajo.
                      </p>
                    </div>
                  )}
                  <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                    <div className="w-36 h-48 border-2 border-dashed border-red-500/70 rounded-[50%]" />
                  </div>
                </>
              ) : previewUrl ? (
                <div className="relative w-full h-full">
                  <img
                    src={previewUrl}
                    alt="Evidencia de asistencia"
                    onError={() => {
                      setSelectedFile(null);
                      setPreviewUrl(null);
                      setFileError(
                        'La fotografía seleccionada no pudo visualizarse. Tómala nuevamente con "Cámara Nativa".'
                      );
                    }}
                    className="w-full h-full object-contain bg-black"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFile(null);
                      setPreviewUrl(null);
                    }}
                    className="absolute top-2 right-2 p-1.5 rounded-full bg-black/80 text-white hover:text-red-400 cursor-pointer"
                    title="Repetir fotografía"
                  >
                    <RotateCcw className="w-4 h-4" />
                  </button>
                </div>
              ) : (
                <div className="text-center p-4 space-y-1.5 text-neutral-500">
                  <Camera className="w-9 h-9 mx-auto opacity-50 text-red-500" />
                  <p className="text-xs text-neutral-300 font-medium">
                    Cámara Biométrica Integrada o Archivo
                  </p>
                  <p className="text-[10px] text-neutral-500">
                    Sellado automático con fecha/hora VE y coordenadas GPS.
                  </p>
                </div>
              )}
            </div>

            {isPreparingPhoto && (
              <div className="p-2.5 rounded-xl bg-neutral-900 border border-neutral-700 text-neutral-200 text-xs flex items-center gap-2">
                <Loader2 className="w-4 h-4 text-red-400 animate-spin shrink-0" />
                <span>Optimizando fotografía de alta resolución (iOS / HD)...</span>
              </div>
            )}

            {fileError && (
              <div className="p-2.5 rounded-xl bg-red-950/60 border border-red-500/40 text-red-200 text-xs flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
                <span>{fileError}</span>
              </div>
            )}

            <input
              ref={nativeCameraInputRef}
              type="file"
              accept="image/*"
              capture={facingMode === 'user' ? 'user' : 'environment'}
              onChange={(e) => void handleFileInputChange(e)}
              className="hidden"
            />
            <input
              ref={galleryInputRef}
              data-testid="portal-asistencia-file-input"
              type="file"
              accept="image/*"
              onChange={(e) => void handleFileInputChange(e)}
              className="hidden"
            />

            {!isCameraActive ? (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => void startInAppCamera()}
                  className="py-2.5 px-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-black text-[11px] uppercase flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Camera className="w-3.5 h-3.5" />
                  <span>Cámara In-App</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    persistDraftSnapshot();
                    triggerGpsOnNaturalGesture();
                    nativeCameraInputRef.current?.click();
                  }}
                  className="py-2.5 px-3 rounded-xl bg-[#171717] hover:bg-neutral-800 border border-neutral-700 text-white font-bold text-[11px] uppercase flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Camera className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Cámara Nativa</span>
                </button>
                <button
                  type="button"
                  data-testid="portal-asistencia-gallery-btn"
                  onClick={() => {
                    persistDraftSnapshot();
                    triggerGpsOnNaturalGesture();
                    galleryInputRef.current?.click();
                  }}
                  className="py-2.5 px-3 rounded-xl bg-[#171717] hover:bg-neutral-800 border border-neutral-700 text-neutral-200 font-bold text-[11px] uppercase flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <ImageIcon className="w-3.5 h-3.5 text-amber-400" />
                  <span>Galería</span>
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                <button
                  type="button"
                  disabled={!isVideoReady || isCapturingFrame}
                  onClick={() => void handleCaptureSelfie()}
                  className="w-full py-3 rounded-xl bg-gradient-to-r from-red-600 to-rose-600 disabled:opacity-55 text-white font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer"
                >
                  {!isVideoReady || isCapturingFrame ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>{isCapturingFrame ? 'Procesando foto…' : 'Enfocando cámara…'}</span>
                    </>
                  ) : (
                    <>
                      <Camera className="w-4 h-4" />
                      <span>Tomar Fotografía de Evidencia</span>
                    </>
                  )}
                </button>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      stopCamera();
                      persistDraftSnapshot();
                      triggerGpsOnNaturalGesture();
                      nativeCameraInputRef.current?.click();
                    }}
                    className="py-2 px-3 rounded-xl bg-[#171717] hover:bg-neutral-800 border border-neutral-700 text-emerald-300 font-bold text-[11px] uppercase flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>Cámara Nativa</span>
                  </button>
                  <button
                    type="button"
                    onClick={stopCamera}
                    className="py-2 px-3 rounded-xl bg-neutral-900 hover:bg-neutral-800 border border-neutral-700 text-neutral-300 font-bold text-[11px] uppercase flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <span>Cancelar</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {submitError && (
            <div
              role="alert"
              data-testid="portal-asistencia-error"
              data-error-category={submitErrorCategory || 'UNKNOWN'}
              className="p-3 rounded-xl bg-red-950/70 border border-red-500/50 text-red-200 text-xs space-y-2"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <span>{submitError}</span>
              </div>
              {submitErrorCategory === 'SESSION_EXPIRED' && (
                <button
                  type="button"
                  data-testid="portal-asistencia-resync-session-btn"
                  disabled={isResyncingSession}
                  onClick={() => void handleResyncSession()}
                  className="w-full py-2 px-3 rounded-lg bg-red-600/90 hover:bg-red-500 text-white font-bold text-[11px] uppercase tracking-wider flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isResyncingSession ? 'animate-spin' : ''}`} />
                  <span>
                    {isResyncingSession ? 'Re-sincronizando sesión...' : 'Re-sincronizar sesión'}
                  </span>
                </button>
              )}
            </div>
          )}

          {selectedFile && !effectiveActiveStore && (
            <div
              role="status"
              data-testid="portal-asistencia-missing-store-hint"
              className="p-3 rounded-xl bg-amber-950/60 border border-amber-500/50 text-amber-200 text-xs flex items-center justify-between gap-2"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <span>
                  Falta elegir tu <strong>Punto de Venta (PDV)</strong> arriba para guardar esta
                  foto.
                </span>
              </div>
              <button
                type="button"
                onClick={scrollToStoreSelector}
                className="px-2.5 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-amber-200 font-black text-[10px] uppercase tracking-wider shrink-0 cursor-pointer"
              >
                Elegir PDV
              </button>
            </div>
          )}

          {/* Botón Final Certificar & Guardar Asistencia */}
          <button
            type="button"
            data-testid="portal-asistencia-submit"
            onClick={() => void handleSubmitAttendance()}
            disabled={!selectedFile || isSubmitting}
            className={`w-full py-4 rounded-xl font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 shadow-lg transition-all ${
              !selectedFile || isSubmitting
                ? 'bg-neutral-800 text-neutral-500 cursor-not-allowed'
                : !effectiveActiveStore
                  ? 'bg-amber-700/80 hover:bg-amber-600 text-white border border-amber-400/60 cursor-pointer'
                  : 'bg-gradient-to-r from-red-600 to-rose-600 hover:from-red-500 hover:to-rose-500 text-white shadow-red-600/30 cursor-pointer'
            }`}
          >
            {isSubmitting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Certificando Asistencia...</span>
              </>
            ) : !effectiveActiveStore && selectedFile ? (
              <>
                <AlertTriangle className="w-4 h-4" />
                <span>Selecciona el PDV Arriba para Guardar</span>
              </>
            ) : (
              <>
                <Check className="w-4 h-4" />
                <span>Certificar & Guardar Asistencia</span>
              </>
            )}
          </button>
        </>
      )}
    </div>
  );
};
