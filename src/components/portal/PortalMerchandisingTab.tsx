import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  Image as ImageIcon,
  Loader2,
  PenTool,
  RotateCcw,
  Ruler,
  Sparkles,
  Target,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ShelfPositionZone,
  ShelfScanAiDetectionResult,
} from '../../types';
import { getCaracasTodayYmd } from '../../types/attendanceEvidences';
import {
  PORTAL_MERCHANDISING_ACTIVITIES,
  PORTAL_STORE_MANAGER_ROLES,
  createPortalMerchandisingReport,
  generateClientSubmissionId,
  savePortalActiveStore,
  validatePortalImageFile,
  type PortalClientOption,
  type PortalProductOption,
  type PortalPromotoraContext,
} from '../../services/promotoraCampoService';
import { scanGondolaShelfWithAi } from '../../services/shelfScanService';
import { compressAttendancePhotoForMobileUpload } from '../../utils/attendanceImageCompressor';
import {
  DEFAULT_GONDOLA_WIDTH_METERS,
  SHELF_CATEGORY_PROFILES,
  buildShelfAiRecommendationPayload,
  computeShelfSpaceDiagnosis,
  formatCompetitiveStatusLabel,
  formatShelfPositionLabel,
} from '../../utils/shelfSpaceEstimator';
import { PortalProductSelector, PortalStoreSelector } from './PortalCatalogSelectors';
import {
  enqueuePortalMerchandisingAction,
  isTransientOfflineOrNetworkError,
} from '../../services/portalOfflineQueueService';

const GONDOLA_WIDTH_PRESETS = [1.0, 1.2, 1.5, 2.0] as const;

const SHELF_POSITION_OPTIONS: ReadonlyArray<{ id: ShelfPositionZone; label: string }> = [
  { id: 'OJOS', label: 'Ojos' },
  { id: 'MANOS', label: 'Manos' },
  { id: 'SUELO', label: 'Suelo' },
  { id: 'MIXTO', label: 'Mixto' },
];

const DIRECT_SAFE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const AUTO_COMPRESS_THRESHOLD_BYTES = 4.5 * 1024 * 1024;

function formatSafeFixed(value: unknown, decimals = 2): string {
  if (value === null || value === undefined || value === '') return '0.00';
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n.toFixed(decimals) : '0.00';
}

function getCaracasClock24h(): string {
  const now = new Date();
  try {
    return now.toLocaleTimeString('es-VE', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'America/Caracas',
    });
  } catch {
    const shifted = new Date(now.getTime() - 4 * 60 * 60 * 1000);
    return `${String(shifted.getUTCHours()).padStart(2, '0')}:${String(shifted.getUTCMinutes()).padStart(2, '0')}`;
  }
}

async function normalizeMerchCameraPhotoFile(file: File): Promise<File> {
  const mime = String(file.type || '').trim().toLowerCase();
  const needsTranscodeOrCompress =
    !DIRECT_SAFE_IMAGE_MIMES.has(mime) || file.size > AUTO_COMPRESS_THRESHOLD_BYTES;
  if (!needsTranscodeOrCompress || typeof document === 'undefined') {
    return file;
  }
  const compressed = await compressAttendancePhotoForMobileUpload(file, {
    maxLongestSidePx: 1600,
    quality: 0.82,
  });
  const ext = compressed.mimeType === 'image/webp' ? 'webp' : 'jpg';
  const baseName = String(file.name || 'gondola').replace(/\.[^.]+$/, '');
  return new File([compressed.blob], `${baseName}.${ext}`, {
    type: compressed.mimeType,
    lastModified: Date.now(),
  });
}

interface PortalMerchandisingTabProps {
  context: PortalPromotoraContext;
  clients: PortalClientOption[];
  products?: PortalProductOption[];
  activeStore: string;
  onActiveStoreChange: (store: string) => void;
  onNotify: (message: string) => void;
  onActionQueuedOffline?: () => void;
}

export const PortalMerchandisingTab: React.FC<PortalMerchandisingTabProps> = ({
  context,
  clients,
  products = [],
  activeStore,
  onActiveStoreChange,
  onNotify,
  onActionQueuedOffline,
}) => {
  const [subTab, setSubTab] = useState<'escaneo_gondola' | 'certificacion_visita'>(
    'escaneo_gondola'
  );
  const [address, setAddress] = useState('Pasillo Charcutería / Anaquel Principal');
  const [selectedActivities, setSelectedActivities] = useState<string[]>([
    PORTAL_MERCHANDISING_ACTIVITIES[0],
    PORTAL_MERCHANDISING_ACTIVITIES[1],
    PORTAL_MERCHANDISING_ACTIVITIES[2],
    PORTAL_MERCHANDISING_ACTIVITIES[3],
  ]);
  const [productDetail, setProductDetail] = useState(
    'Línea Embutidos Cocidos, Jamón Superior, Salchichas'
  );
  const [observations, setObservations] = useState('');
  const [storeManagerName, setStoreManagerName] = useState('');
  const [storeManagerRole, setStoreManagerRole] = useState<string>(PORTAL_STORE_MANAGER_ROLES[0]);
  const [storeManagerPhone, setStoreManagerPhone] = useState('');

  // Escaneo góndola + calibración m² + visión IA
  const [shelfCategory, setShelfCategory] = useState('Embutidos Cocidos & Refrigerados');
  const [gondolaWidthMeters, setGondolaWidthMeters] = useState<number>(DEFAULT_GONDOLA_WIDTH_METERS);
  const [shelfLevelsVisible, setShelfLevelsVisible] = useState<number>(3);
  const [shelfPosition, setShelfPosition] = useState<ShelfPositionZone>('MIXTO');
  const [ourFacings, setOurFacings] = useState(8);
  const [compFacings, setCompFacings] = useState(14);
  const [outOfStockDetected, setOutOfStockDetected] = useState(false);
  const [popDetected, setPopDetected] = useState(true);
  const [detectedOwnBrands, setDetectedOwnBrands] = useState<string[]>([]);
  const [detectedCompetitorBrands, setDetectedCompetitorBrands] = useState<string[]>([]);

  // Estado Escaneo IA (Confirmación humana obligatoria)
  const [isScanningShelfAi, setIsScanningShelfAi] = useState(false);
  const [shelfScanError, setShelfScanError] = useState<string | null>(null);
  const [pendingShelfScan, setPendingShelfScan] = useState<ShelfScanAiDetectionResult | null>(null);
  const [shelfAiMeta, setShelfAiMeta] = useState<{
    assisted: boolean;
    confidence: 'alta' | 'media' | 'baja' | null;
    customLayoutSuggestion?: string;
    customActionItems?: string[];
  }>({ assisted: false, confidence: null });

  // Fotos (hasta 6) con registro controlado de ObjectURLs (revoca solo al eliminar o desmontar)
  const [photoFiles, setPhotoFiles] = useState<File[]>([]);
  const [photoPreviews, setPhotoPreviews] = useState<string[]>([]);
  const activeBlobUrlsRef = useRef<Set<string>>(new Set());

  const safeClients = useMemo(
    () => (Array.isArray(clients) ? clients.filter((c) => c && typeof c.nombre === 'string') : []),
    [clients]
  );
  const safeProducts = useMemo(
    () => (Array.isArray(products) ? products.filter((p) => p && typeof p.nombre === 'string') : []),
    [products]
  );
  const safeActiveStore = String(activeStore ?? '');

  // Firma táctil Canvas
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDrawingRef = useRef(false);
  const [hasSignature, setHasSignature] = useState(false);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const clientSubmissionIdRef = useRef<string>(generateClientSubmissionId());
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [savedSuccess, setSavedSuccess] = useState(false);

  const createTrackedBlobUrl = useCallback((file: Blob): string => {
    const url = URL.createObjectURL(file);
    if (url.startsWith('blob:')) {
      activeBlobUrlsRef.current.add(url);
    }
    return url;
  }, []);

  const revokeTrackedBlobUrl = useCallback((url: string | undefined) => {
    if (!url || !url.startsWith('blob:')) return;
    if (activeBlobUrlsRef.current.has(url)) {
      activeBlobUrlsRef.current.delete(url);
    }
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignorar si ya fue revocada por el navegador
    }
  }, []);

  const revokeAllTrackedBlobUrls = useCallback(() => {
    for (const url of Array.from(activeBlobUrlsRef.current)) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignorar
      }
    }
    activeBlobUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      revokeAllTrackedBlobUrls();
    };
  }, [revokeAllTrackedBlobUrls]);

  const initSignatureCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.scale(dpr, dpr);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = '#ffffff';
    }
  }, []);

  useEffect(() => {
    if (subTab === 'certificacion_visita' && !savedSuccess) {
      requestAnimationFrame(initSignatureCanvas);
    }
  }, [initSignatureCanvas, savedSuccess, subTab]);

  const getCoords = (
    e: React.MouseEvent<HTMLCanvasElement> | React.TouchEvent<HTMLCanvasElement>
  ) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    if ('touches' in e && e.touches[0]) {
      return { x: e.touches[0].clientX - rect.left, y: e.touches[0].clientY - rect.top };
    }
    const me = e as React.MouseEvent<HTMLCanvasElement>;
    return { x: me.clientX - rect.left, y: me.clientY - rect.top };
  };

  const handleClearSignature = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasSignature(false);
  };

  const handleAddPhotos = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const incoming = Array.from(e.target.files || []);
    e.target.value = '';
    if (incoming.length === 0) return;
    setSubmitError(null);
    const remaining = 6 - photoFiles.length;
    if (remaining <= 0) {
      setSubmitError('Máximo 6 fotos permitidas por informe.');
      return;
    }
    const validFiles: File[] = [];
    const validUrls: string[] = [];
    for (const rawFile of incoming.slice(0, remaining)) {
      try {
        const prepared = await normalizeMerchCameraPhotoFile(rawFile);
        validatePortalImageFile(prepared);
        validFiles.push(prepared);
        validUrls.push(createTrackedBlobUrl(prepared));
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : 'Imagen no válida.');
      }
    }
    if (validFiles.length > 0) {
      setPhotoFiles((prev) => [...prev, ...validFiles]);
      setPhotoPreviews((prev) => [...prev, ...validUrls]);
    }
  };

  const liveShelfDiagnosis = useMemo(
    () =>
      computeShelfSpaceDiagnosis({
        category: shelfCategory,
        ourFacings,
        competitorFacings: compFacings,
        shelfLevelsVisible,
        gondolaWidthMeters,
        shelfPosition,
        outOfStockDetected,
        popDetected,
        detectedOwnBrands,
        detectedCompetitorBrands,
      }),
    [
      shelfCategory,
      ourFacings,
      compFacings,
      shelfLevelsVisible,
      gondolaWidthMeters,
      shelfPosition,
      outOfStockDetected,
      popDetected,
      detectedOwnBrands,
      detectedCompetitorBrands,
    ]
  );

  const shareOfShelfPercent = liveShelfDiagnosis.metrics.shareOfShelfPercent;

  const runShelfAiScan = async (file: File) => {
    setShelfScanError(null);
    setIsScanningShelfAi(true);
    try {
      const resp = await scanGondolaShelfWithAi(file, {
        gondolaWidthMeters,
        category: shelfCategory,
      });
      setPendingShelfScan(resp.result);
    } catch (err) {
      setShelfScanError(
        err instanceof Error
          ? err.message
          : 'No se pudo analizar la góndola con IA. Puedes ajustar las caras y m² manualmente.'
      );
    } finally {
      setIsScanningShelfAi(false);
    }
  };

  const handleShelfPhotoCaptureForAi = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawFile = e.target.files?.[0];
    e.target.value = '';
    if (!rawFile) return;
    setSubmitError(null);
    setShelfScanError(null);
    setPendingShelfScan(null);
    try {
      const prepared = await normalizeMerchCameraPhotoFile(rawFile);
      validatePortalImageFile(prepared);
      if (photoFiles.length < 6) {
        setPhotoFiles((prev) => [...prev, prepared]);
        setPhotoPreviews((prev) => [...prev, createTrackedBlobUrl(prepared)]);
      }
      void runShelfAiScan(prepared);
    } catch (err) {
      setShelfScanError(err instanceof Error ? err.message : 'Foto de góndola inválida.');
    }
  };

  const handleApplyShelfAiScan = () => {
    if (!pendingShelfScan) return;
    const safeCategory =
      typeof pendingShelfScan.category_detected === 'string' &&
      pendingShelfScan.category_detected.trim()
        ? pendingShelfScan.category_detected
        : shelfCategory;
    const safeOurFacings = Number.isFinite(pendingShelfScan.our_facings)
      ? Math.max(0, Math.round(pendingShelfScan.our_facings))
      : ourFacings;
    const safeCompFacings = Number.isFinite(pendingShelfScan.competitor_facings)
      ? Math.max(0, Math.round(pendingShelfScan.competitor_facings))
      : compFacings;
    const safeLevels = Number.isFinite(pendingShelfScan.shelf_levels_visible)
      ? Math.max(1, Math.min(8, Math.round(pendingShelfScan.shelf_levels_visible)))
      : shelfLevelsVisible;
    const safeOwnBrands = Array.isArray(pendingShelfScan.detected_own_brands)
      ? pendingShelfScan.detected_own_brands
      : [];
    const safeCompBrands = Array.isArray(pendingShelfScan.detected_competitor_brands)
      ? pendingShelfScan.detected_competitor_brands
      : [];
    const safeActions = Array.isArray(pendingShelfScan.action_items)
      ? pendingShelfScan.action_items
      : [];

    setShelfCategory(safeCategory);
    setOurFacings(safeOurFacings);
    setCompFacings(safeCompFacings);
    setShelfLevelsVisible(safeLevels);
    setShelfPosition(pendingShelfScan.shelf_position || 'MIXTO');
    setOutOfStockDetected(Boolean(pendingShelfScan.out_of_stock_detected));
    setPopDetected(Boolean(pendingShelfScan.pop_detected));
    setDetectedOwnBrands(safeOwnBrands);
    setDetectedCompetitorBrands(safeCompBrands);
    setShelfAiMeta({
      assisted: true,
      confidence: pendingShelfScan.confianza || 'media',
      customLayoutSuggestion: pendingShelfScan.shelf_layout_suggestion,
      customActionItems: safeActions,
    });
    if (!observations.trim() && pendingShelfScan.shelf_layout_suggestion) {
      setObservations(pendingShelfScan.shelf_layout_suggestion);
    }
    setPendingShelfScan(null);
    onNotify(
      `Escaneo IA aplicado (${formatSafeFixed(pendingShelfScan.estimated_our_sq_meters, 2)} m² · ${pendingShelfScan.share_of_shelf_percent ?? 0}% SoS). Revisa y guarda.`
    );
  };

  const buildCurrentShelfSubmissionPayloads = () => {
    if (subTab !== 'escaneo_gondola') {
      return { shelfMetrics: undefined, aiRecommendations: undefined };
    }
    const enrichedMetrics = {
      ...liveShelfDiagnosis.metrics,
      aiAssisted: shelfAiMeta.assisted,
      ...(shelfAiMeta.confidence ? { aiConfidence: shelfAiMeta.confidence } : {}),
    };
    const aiRecommendations = buildShelfAiRecommendationPayload(liveShelfDiagnosis, {
      shelfLayoutSuggestion: shelfAiMeta.customLayoutSuggestion,
      actionItems: shelfAiMeta.customActionItems,
    });
    return { shelfMetrics: enrichedMetrics, aiRecommendations };
  };

  const handleSubmit = async () => {
    if (isSubmitting || isSubmittingRef.current) return;
    setSubmitError(null);
    if (!safeActiveStore.trim()) {
      setSubmitError('Selecciona el Punto de Venta (PDV).');
      return;
    }
    if (subTab === 'certificacion_visita' && selectedActivities.length === 0) {
      setSubmitError('Selecciona al menos una labor ejecutada en anaquel.');
      return;
    }

    const { shelfMetrics, aiRecommendations } = buildCurrentShelfSubmissionPayloads();

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      let signatureBlob: Blob | null = null;
      if (subTab === 'certificacion_visita' && hasSignature && canvasRef.current) {
        signatureBlob = await new Promise<Blob | null>((resolve) =>
          canvasRef.current?.toBlob((b) => resolve(b), 'image/png')
        );
      }

      const nowTime = getCaracasClock24h();

      await createPortalMerchandisingReport({
        context,
        mode: subTab,
        store: safeActiveStore.trim(),
        address,
        date: getCaracasTodayYmd(),
        time: nowTime,
        activities:
          subTab === 'escaneo_gondola'
            ? [
                'Escaneo Inteligente de Góndolas',
                'Medición de Share of Shelf y m²',
                ...(shelfAiMeta.assisted ? ['Auditoría Visual Asistida con IA'] : []),
              ]
            : selectedActivities,
        productDetail,
        observations,
        storeManagerName,
        storeManagerRole,
        storeManagerPhone,
        photoFiles,
        signatureBlob,
        clientSubmissionId: clientSubmissionIdRef.current,
        shelfMetrics,
        aiRecommendations,
      });

      setSavedSuccess(true);
      onNotify(
        subTab === 'escaneo_gondola'
          ? `Escaneo de góndola guardado (${formatSafeFixed(liveShelfDiagnosis.metrics.estimatedOurSqMeters, 2)} m² · ${shareOfShelfPercent}% SoS)`
          : 'Informe de Merchandising sincronizado con Módulo 1 → Merchandising'
      );
    } catch (err) {
      if (isTransientOfflineOrNetworkError(err)) {
        try {
          let offlineSignatureBlob: Blob | null = null;
          if (subTab === 'certificacion_visita' && hasSignature && canvasRef.current) {
            offlineSignatureBlob = await new Promise<Blob | null>((resolve) =>
              canvasRef.current?.toBlob((b) => resolve(b), 'image/png')
            );
          }
          const nowTime = getCaracasClock24h();
          await enqueuePortalMerchandisingAction({
            id: clientSubmissionIdRef.current,
            mode: subTab,
            store: safeActiveStore.trim(),
            address,
            date: getCaracasTodayYmd(),
            time: nowTime,
            activities:
              subTab === 'escaneo_gondola'
                ? [
                    'Escaneo Inteligente de Góndolas',
                    'Medición de Share of Shelf y m²',
                    ...(shelfAiMeta.assisted ? ['Auditoría Visual Asistida con IA'] : []),
                  ]
                : selectedActivities,
            productDetail,
            observations,
            storeManagerName,
            storeManagerRole,
            storeManagerPhone,
            photoFiles,
            signatureBlob: offlineSignatureBlob,
            shelfMetrics,
            aiRecommendations,
          });
          clientSubmissionIdRef.current = generateClientSubmissionId();
          setSavedSuccess(true);
          onActionQueuedOffline?.();
          onNotify(
            'Sin señal: informe de Merchandising guardado en cola offline del teléfono. Se enviará al recuperar red.'
          );
          return;
        } catch {
          // Si falló IndexedDB, mostrar error original
        }
      }
      setSubmitError(err instanceof Error ? err.message : 'No se pudo guardar el informe.');
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-4 pb-6" data-testid="portal-merchandising-tab">
      {/* Selector superior */}
      <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-2 shadow-xl flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => setSubTab('escaneo_gondola')}
          className={`flex-1 py-2.5 px-2 rounded-xl text-[11px] font-black uppercase tracking-wider flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
            subTab === 'escaneo_gondola'
              ? 'bg-gradient-to-r from-red-600 to-rose-600 text-white shadow-lg'
              : 'text-neutral-400 hover:text-white hover:bg-neutral-900'
          }`}
        >
          <Sparkles className="w-3.5 h-3.5 text-amber-300" />
          <span>1. Escaneo Góndola</span>
        </button>
        <button
          type="button"
          onClick={() => setSubTab('certificacion_visita')}
          className={`flex-1 py-2.5 px-2 rounded-xl text-[11px] font-black uppercase tracking-wider flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
            subTab === 'certificacion_visita'
              ? 'bg-gradient-to-r from-red-600 to-rose-600 text-white shadow-lg'
              : 'text-neutral-400 hover:text-white hover:bg-neutral-900'
          }`}
        >
          <PenTool className="w-3.5 h-3.5" />
          <span>2. Certificación & Firma</span>
        </button>
      </div>

      {savedSuccess ? (
        <div className="bg-[#0d0d0d] border border-emerald-500/40 rounded-2xl p-6 text-center space-y-4 shadow-xl">
          <div className="w-14 h-14 rounded-2xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-400 flex items-center justify-center mx-auto">
            <CheckCircle2 className="w-8 h-8" />
          </div>
          <div>
            <h3 className="text-base font-black text-white">¡Informe de Merchandising Guardado!</h3>
            <p className="text-xs text-neutral-400 mt-1">
              Visible inmediatamente en Módulo 1 → Pestaña Merchandising.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              revokeAllTrackedBlobUrls();
              setPhotoFiles([]);
              setPhotoPreviews([]);
              setObservations('');
              setStoreManagerName('');
              setHasSignature(false);
              setPendingShelfScan(null);
              setShelfScanError(null);
              setShelfAiMeta({ assisted: false, confidence: null });
              setDetectedOwnBrands([]);
              setDetectedCompetitorBrands([]);
              clientSubmissionIdRef.current = generateClientSubmissionId();
              setSavedSuccess(false);
            }}
            className="w-full py-3.5 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-xs uppercase tracking-wider cursor-pointer"
          >
            Registrar Nueva Visita
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-4 space-y-3 shadow-xl">
            <PortalStoreSelector
              value={safeActiveStore}
              onChange={(store) => {
                savePortalActiveStore(store);
                onActiveStoreChange(store);
              }}
              clients={safeClients}
              label="Punto de Venta (PDV):"
              testIdPrefix="merch-store"
            />
            <input
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="Ubicación / Pasillo en tienda..."
              className="w-full bg-[#171717] border border-neutral-800 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-red-500"
            />
          </div>

          {subTab === 'escaneo_gondola' ? (
            <div className="space-y-3" data-testid="portal-shelf-scan-section">
              {/* BLOQUE A: ESCANEO CON FOTO IA (CARAS + M² + COACH MARKETING) */}
              <div className="bg-[#0d0d0d] border border-red-500/40 rounded-2xl p-4 space-y-3 shadow-xl">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Sparkles className="w-4 h-4 text-red-400" />
                    <span className="text-[11px] font-black uppercase tracking-wider text-white">
                      Escaneo Visual de Góndola con IA
                    </span>
                  </div>
                  {shelfAiMeta.assisted && (
                    <span
                      data-testid="shelf-ai-applied-badge"
                      className="px-2 py-0.5 rounded-full bg-emerald-600/20 border border-emerald-500/40 text-[9px] font-mono font-bold text-emerald-300 inline-flex items-center gap-1"
                    >
                      <Sparkles className="w-2.5 h-2.5" />
                      Escaneado IA ({shelfAiMeta.confidence || 'media'})
                    </span>
                  )}
                </div>

                {/* Calibración de ancho del módulo para cálculo de m² */}
                <div className="flex flex-wrap items-center justify-between gap-2 bg-[#151515] border border-neutral-800 rounded-xl px-3 py-2">
                  <span className="text-[10px] font-bold text-neutral-300 inline-flex items-center gap-1">
                    <Ruler className="w-3.5 h-3.5 text-amber-400" />
                    <span>Ancho módulo góndola:</span>
                  </span>
                  <div className="inline-flex items-center gap-1">
                    {GONDOLA_WIDTH_PRESETS.map((width) => (
                      <button
                        key={width}
                        type="button"
                        data-testid={`shelf-width-${width}`}
                        onClick={() => setGondolaWidthMeters(width)}
                        className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-bold cursor-pointer transition ${
                          gondolaWidthMeters === width
                            ? 'bg-red-600 text-white'
                            : 'bg-neutral-900 text-neutral-400 hover:text-white border border-neutral-800'
                        }`}
                      >
                        {width.toFixed(1)}m
                      </button>
                    ))}
                  </div>
                </div>

                <div className="border-2 border-dashed border-red-500/35 rounded-xl p-3.5 space-y-2.5 text-center bg-red-950/15">
                  <p className="text-[11px] text-neutral-200 font-semibold">
                    Toma una foto frontal del stand/anaquel para medir <strong>m²</strong>,{' '}
                    <strong>caras</strong>, <strong>Share of Shelf</strong> y recibir recomendaciones de marketing
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="py-2.5 px-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-black text-[11px] uppercase flex items-center justify-center gap-1.5 cursor-pointer shadow-lg shadow-red-900/25">
                      {isScanningShelfAi ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Camera className="w-3.5 h-3.5" />
                      )}
                      <span>{isScanningShelfAi ? 'Analizando...' : 'Foto Góndola IA'}</span>
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        disabled={isScanningShelfAi}
                        onChange={(e) => void handleShelfPhotoCaptureForAi(e)}
                        className="hidden"
                      />
                    </label>
                    <label className="py-2.5 px-3 rounded-xl bg-[#0d0d0d] hover:bg-neutral-800 border border-neutral-700 text-white font-bold text-[11px] uppercase flex items-center justify-center gap-1.5 cursor-pointer">
                      <ImageIcon className="w-3.5 h-3.5 text-neutral-300" />
                      <span>Galería IA</span>
                      <input
                        type="file"
                        accept="image/*"
                        disabled={isScanningShelfAi}
                        onChange={(e) => void handleShelfPhotoCaptureForAi(e)}
                        className="hidden"
                      />
                    </label>
                  </div>
                </div>

                {shelfScanError && (
                  <div
                    role="alert"
                    data-testid="shelf-ai-error-banner"
                    className="rounded-xl bg-amber-950/60 border border-amber-500/50 px-3 py-2 text-[11px] text-amber-200 flex items-start gap-2"
                  >
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                    <span>{shelfScanError}</span>
                  </div>
                )}

                {/* TARJETA DE CONFIRMACIÓN HUMANA OBLIGATORIA PARA ESCANEO GÓNDOLA IA */}
                {pendingShelfScan && (
                  <div
                    data-testid="shelf-ai-confirmation-card"
                    className="rounded-xl bg-[#121216] border border-red-500/60 p-3.5 space-y-3 shadow-xl"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-black uppercase tracking-wider text-white inline-flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-red-400" />
                        Diagnóstico IA de Góndola (Confirmar)
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[9px] font-mono font-bold uppercase border ${
                          pendingShelfScan.confianza === 'alta'
                            ? 'bg-emerald-950/70 text-emerald-300 border-emerald-500/40'
                            : pendingShelfScan.confianza === 'media'
                              ? 'bg-amber-950/70 text-amber-300 border-amber-500/40'
                              : 'bg-rose-950/70 text-rose-300 border-rose-500/40'
                        }`}
                      >
                        Confianza: {pendingShelfScan.confianza}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-2 text-center font-mono bg-black/60 rounded-lg p-2.5 border border-neutral-800">
                      <div>
                        <span className="text-[9px] text-neutral-500 block uppercase">Espacio Propio</span>
                        <strong className="text-sm text-emerald-400">
                          {formatSafeFixed(pendingShelfScan.estimated_our_sq_meters, 2)} m²
                        </strong>
                        <span className="text-[9px] text-neutral-400 block">
                          {pendingShelfScan.our_facings ?? 0} caras
                        </span>
                      </div>
                      <div>
                        <span className="text-[9px] text-neutral-500 block uppercase">Competencia</span>
                        <strong className="text-sm text-amber-400">
                          {formatSafeFixed(pendingShelfScan.estimated_competitor_sq_meters, 2)} m²
                        </strong>
                        <span className="text-[9px] text-neutral-400 block">
                          {pendingShelfScan.competitor_facings ?? 0} caras
                        </span>
                      </div>
                      <div>
                        <span className="text-[9px] text-neutral-500 block uppercase">Share of Shelf</span>
                        <strong className="text-sm text-white">
                          {pendingShelfScan.share_of_shelf_percent ?? 0}%
                        </strong>
                        <span className="text-[9px] text-red-300 block">
                          Score {pendingShelfScan.positioning_score ?? 0}/100
                        </span>
                      </div>
                    </div>

                    <div className="text-[11px] bg-black/50 rounded-lg p-2.5 border border-neutral-800 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-1 text-[10px]">
                        <span className="text-neutral-400">
                          Posición:{' '}
                          <strong className="text-white">
                            {formatShelfPositionLabel(pendingShelfScan.shelf_position || 'MIXTO')}
                          </strong>
                        </span>
                        <span className="px-2 py-0.5 rounded bg-red-600/20 border border-red-500/35 text-red-200 font-bold uppercase text-[9px]">
                          {formatCompetitiveStatusLabel(pendingShelfScan.competitive_status || 'COMPETITIVO')}
                        </span>
                      </div>
                      <p className="text-neutral-200 font-semibold">
                        {pendingShelfScan.shelf_layout_suggestion}
                      </p>
                      {Array.isArray(pendingShelfScan.action_items) &&
                        pendingShelfScan.action_items.length > 0 && (
                        <ul className="list-disc list-inside text-[10px] text-emerald-200 space-y-0.5">
                          {pendingShelfScan.action_items.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      )}
                      <p className="text-[9px] text-neutral-500 font-mono">
                        {pendingShelfScan.calibration_basis}
                      </p>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="btn-shelf-apply-ai"
                        onClick={handleApplyShelfAiScan}
                        className="flex-1 py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black uppercase tracking-wide inline-flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Check className="w-4 h-4" />
                        <span>Confirmar y Aplicar Métricas IA</span>
                      </button>
                      <button
                        type="button"
                        data-testid="btn-shelf-dismiss-ai"
                        onClick={() => setPendingShelfScan(null)}
                        className="py-2.5 px-3 rounded-xl bg-black hover:bg-neutral-900 border border-neutral-800 text-neutral-400 hover:text-white text-xs font-bold inline-flex items-center gap-1 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                        <span>Descartar</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* BLOQUE B: MÉTRICAS EN VIVO (M², CARAS, POSICIÓN) + COACH DE MARKETING */}
              <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-4 space-y-3 shadow-xl">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-[10px] font-bold uppercase text-neutral-400">
                    Categoría de Anaquel & Medición Competitiva:
                  </label>
                  <span
                    data-testid="shelf-live-status-badge"
                    className={`px-2 py-0.5 rounded-full text-[9px] font-mono font-bold uppercase border ${
                      liveShelfDiagnosis.metrics.competitiveStatus === 'LIDER'
                        ? 'bg-emerald-950/70 text-emerald-300 border-emerald-500/40'
                        : liveShelfDiagnosis.metrics.competitiveStatus === 'COMPETITIVO'
                          ? 'bg-sky-950/70 text-sky-300 border-sky-500/40'
                          : liveShelfDiagnosis.metrics.competitiveStatus === 'EN_DESVENTAJA'
                            ? 'bg-amber-950/70 text-amber-300 border-amber-500/40'
                            : 'bg-rose-950/70 text-rose-300 border-rose-500/40'
                    }`}
                  >
                    {formatCompetitiveStatusLabel(liveShelfDiagnosis.metrics.competitiveStatus)} ·{' '}
                    {liveShelfDiagnosis.metrics.positioningScore}/100
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {SHELF_CATEGORY_PROFILES.map((prof) => (
                    <button
                      key={prof.key}
                      type="button"
                      onClick={() => setShelfCategory(prof.label)}
                      className={`px-2 py-1 rounded-lg text-[10px] font-bold cursor-pointer transition ${
                        shelfCategory === prof.label
                          ? 'bg-red-600/25 border border-red-500/60 text-white'
                          : 'bg-[#171717] border border-neutral-800 text-neutral-400 hover:text-white'
                      }`}
                    >
                      {prof.label}
                    </button>
                  ))}
                </div>

                <input
                  type="text"
                  value={shelfCategory}
                  onChange={(e) => setShelfCategory(e.target.value)}
                  className="w-full bg-[#171717] border border-neutral-800 rounded-xl px-3 py-2 text-xs text-white focus:outline-none"
                />

                {/* Tarjetas de Caras y Share of Shelf */}
                <div className="grid grid-cols-3 gap-2 text-center font-mono">
                  <div className="bg-[#171717] rounded-xl p-2.5 border border-neutral-800">
                    <span className="text-[9px] text-neutral-400 block">Frentes Propios</span>
                    <div className="flex items-center justify-center gap-2 mt-1">
                      <button
                        type="button"
                        onClick={() => setOurFacings((v) => Math.max(0, v - 1))}
                        className="w-6 h-6 rounded bg-neutral-800 text-white font-bold cursor-pointer"
                      >
                        -
                      </button>
                      <strong className="text-sm text-white">{ourFacings}</strong>
                      <button
                        type="button"
                        onClick={() => setOurFacings((v) => v + 1)}
                        className="w-6 h-6 rounded bg-red-600 text-white font-bold cursor-pointer"
                      >
                        +
                      </button>
                    </div>
                  </div>
                  <div className="bg-[#171717] rounded-xl p-2.5 border border-neutral-800">
                    <span className="text-[9px] text-neutral-400 block">Competencia</span>
                    <div className="flex items-center justify-center gap-2 mt-1">
                      <button
                        type="button"
                        onClick={() => setCompFacings((v) => Math.max(0, v - 1))}
                        className="w-6 h-6 rounded bg-neutral-800 text-white font-bold cursor-pointer"
                      >
                        -
                      </button>
                      <strong className="text-sm text-amber-400">{compFacings}</strong>
                      <button
                        type="button"
                        onClick={() => setCompFacings((v) => v + 1)}
                        className="w-6 h-6 rounded bg-neutral-700 text-white font-bold cursor-pointer"
                      >
                        +
                      </button>
                    </div>
                  </div>
                  <div className="bg-[#171717] rounded-xl p-2.5 border border-emerald-500/30">
                    <span className="text-[9px] text-neutral-400 block">Share of Shelf</span>
                    <strong className="text-lg text-emerald-400 block mt-0.5">
                      {shareOfShelfPercent}%
                    </strong>
                  </div>
                </div>

                {/* Panel en vivo de Metros Cuadrados (m²) y Lineales */}
                <div
                  data-testid="shelf-sqm-metrics-panel"
                  className="grid grid-cols-3 gap-2 text-center font-mono bg-[#141418] border border-neutral-800 rounded-xl p-2.5"
                >
                  <div>
                    <span className="text-[9px] text-neutral-400 block uppercase">Nuestro Espacio</span>
                    <strong className="text-sm text-emerald-400">
                      {formatSafeFixed(liveShelfDiagnosis.metrics.estimatedOurSqMeters, 2)} m²
                    </strong>
                  </div>
                  <div>
                    <span className="text-[9px] text-neutral-400 block uppercase">Espacio Comp.</span>
                    <strong className="text-sm text-amber-400">
                      {formatSafeFixed(liveShelfDiagnosis.metrics.estimatedCompetitorSqMeters, 2)} m²
                    </strong>
                  </div>
                  <div>
                    <span className="text-[9px] text-neutral-400 block uppercase">Metros Lineales</span>
                    <strong className="text-sm text-white">
                      {formatSafeFixed(liveShelfDiagnosis.metrics.estimatedLinearMeters, 2)} m
                    </strong>
                  </div>
                </div>

                {/* Altura / Zona de visibilidad en anaquel */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="font-bold uppercase text-neutral-400">
                      Altura predominante en anaquel:
                    </span>
                    <span className="font-mono text-neutral-300">
                      {shelfLevelsVisible} niveles visibles
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-1.5">
                    {SHELF_POSITION_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`shelf-pos-${opt.id}`}
                        onClick={() => setShelfPosition(opt.id)}
                        className={`py-1.5 rounded-lg text-[10px] font-bold uppercase cursor-pointer transition ${
                          shelfPosition === opt.id
                            ? 'bg-red-600 text-white'
                            : 'bg-[#171717] border border-neutral-800 text-neutral-400 hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <label className="flex items-center gap-2 p-2 rounded-xl bg-[#171717] border border-neutral-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={popDetected}
                      onChange={(e) => setPopDetected(e.target.checked)}
                      className="accent-red-600"
                    />
                    <span>Material POP visible</span>
                  </label>
                  <label className="flex items-center gap-2 p-2 rounded-xl bg-[#171717] border border-neutral-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={outOfStockDetected}
                      onChange={(e) => setOutOfStockDetected(e.target.checked)}
                      className="accent-red-600"
                    />
                    <span>Quiebre de Stock</span>
                  </label>
                </div>

                {/* Coach Táctico de Marketing para la Promotora en Piso de Venta */}
                <div
                  data-testid="shelf-marketing-coach-box"
                  className="p-3 rounded-xl bg-gradient-to-br from-red-950/35 to-[#151518] border border-red-500/35 space-y-2"
                >
                  <div className="flex items-center gap-1.5 text-[10px] font-black uppercase tracking-wider text-red-300">
                    <Target className="w-3.5 h-3.5 text-red-400" />
                    <span>Recomendación de Marketing en Piso de Venta</span>
                  </div>
                  <p className="text-[11px] text-white font-semibold leading-snug">
                    {shelfAiMeta.customLayoutSuggestion || liveShelfDiagnosis.shelfLayoutSuggestion}
                  </p>
                  <ul className="space-y-1 text-[10px] text-neutral-300">
                    {(Array.isArray(shelfAiMeta.customActionItems) &&
                    shelfAiMeta.customActionItems.length > 0
                      ? shelfAiMeta.customActionItems
                      : Array.isArray(liveShelfDiagnosis.actionItems)
                        ? liveShelfDiagnosis.actionItems
                        : []
                    ).map((rec, i) => (
                      <li key={i} className="flex items-start gap-1.5">
                        <span className="text-emerald-400 font-bold">•</span>
                        <span>{rec}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="text-[9px] text-neutral-500 font-mono">
                    {liveShelfDiagnosis.metrics.calibrationBasis}
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Checklist */}
              <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-4 space-y-2.5 shadow-xl">
                <span className="text-[10px] font-bold uppercase tracking-wider text-red-400 block">
                  Labores Ejecutadas en PDV:
                </span>
                <div className="space-y-1.5">
                  {PORTAL_MERCHANDISING_ACTIVITIES.map((act) => {
                    const checked = selectedActivities.includes(act);
                    return (
                      <button
                        key={act}
                        type="button"
                        onClick={() =>
                          setSelectedActivities((prev) =>
                            prev.includes(act) ? prev.filter((a) => a !== act) : [...prev, act]
                          )
                        }
                        className={`w-full text-left px-3 py-2 rounded-xl border text-xs flex items-center justify-between gap-2 cursor-pointer ${
                          checked
                            ? 'bg-red-950/40 border-red-500/50 text-white font-bold'
                            : 'bg-[#171717] border-neutral-800 text-neutral-400'
                        }`}
                      >
                        <span>{act}</span>
                        {checked && <Check className="w-3.5 h-3.5 text-red-400 shrink-0" />}
                      </button>
                    );
                  })}
                </div>
                <PortalProductSelector
                  value={productDetail}
                  onChange={(prod) => setProductDetail(prod)}
                  products={safeProducts}
                  label="Producto / SKU Trabajado:"
                  testIdPrefix="merch-product"
                  placeholder="Buscar producto por nombre o código..."
                />
              </div>

              {/* Encargado y Firma */}
              <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-4 space-y-3 shadow-xl">
                <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-300 block">
                  Certificación y Firma del Encargado de Tienda:
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={storeManagerName}
                    onChange={(e) => setStoreManagerName(e.target.value)}
                    placeholder="Nombre del encargado"
                    className="bg-[#171717] border border-neutral-800 rounded-xl px-3 py-2 text-xs text-white focus:outline-none"
                  />
                  <select
                    value={storeManagerRole}
                    onChange={(e) => setStoreManagerRole(e.target.value)}
                    className="bg-[#171717] border border-neutral-800 rounded-xl px-3 py-2 text-xs text-white focus:outline-none"
                  >
                    {PORTAL_STORE_MANAGER_ROLES.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                <input
                  type="text"
                  value={storeManagerPhone}
                  onChange={(e) => setStoreManagerPhone(e.target.value)}
                  placeholder="Teléfono del encargado (opcional)"
                  className="w-full bg-[#171717] border border-neutral-800 rounded-xl px-3 py-2 text-xs text-white focus:outline-none"
                />

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] text-neutral-400">
                    <span>Firma táctil (opcional):</span>
                    <button
                      type="button"
                      onClick={handleClearSignature}
                      className="text-red-400 hover:text-red-300 flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Limpiar firma</span>
                    </button>
                  </div>
                  <canvas
                    ref={canvasRef}
                    onMouseDown={(e) => {
                      isDrawingRef.current = true;
                      const ctx = canvasRef.current?.getContext('2d');
                      const { x, y } = getCoords(e);
                      ctx?.beginPath();
                      ctx?.moveTo(x, y);
                    }}
                    onMouseMove={(e) => {
                      if (!isDrawingRef.current) return;
                      const ctx = canvasRef.current?.getContext('2d');
                      const { x, y } = getCoords(e);
                      ctx?.lineTo(x, y);
                      ctx?.stroke();
                      setHasSignature(true);
                    }}
                    onMouseUp={() => {
                      isDrawingRef.current = false;
                    }}
                    onMouseLeave={() => {
                      isDrawingRef.current = false;
                    }}
                    onTouchStart={(e) => {
                      isDrawingRef.current = true;
                      const ctx = canvasRef.current?.getContext('2d');
                      const { x, y } = getCoords(e);
                      ctx?.beginPath();
                      ctx?.moveTo(x, y);
                    }}
                    onTouchMove={(e) => {
                      if (!isDrawingRef.current) return;
                      const ctx = canvasRef.current?.getContext('2d');
                      const { x, y } = getCoords(e);
                      ctx?.lineTo(x, y);
                      ctx?.stroke();
                      setHasSignature(true);
                    }}
                    onTouchEnd={() => {
                      isDrawingRef.current = false;
                    }}
                    className="w-full h-28 bg-black border border-neutral-700 rounded-xl touch-none cursor-crosshair"
                  />
                </div>
              </div>
            </>
          )}

          {/* Evidencia fotográfica (hasta 6 fotos) */}
          <div className="bg-[#0d0d0d] border border-neutral-800 rounded-2xl p-4 space-y-3 shadow-xl">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-300">
                Evidencia Fotográfica ({photoFiles.length}/6 · Máx. 5 MB c/u):
              </span>
              {photoFiles.length < 6 && (
                <label className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white text-[10px] font-bold flex items-center gap-1 cursor-pointer">
                  <Camera className="w-3 h-3" />
                  <span>Agregar Fotos</span>
                  <input
                    type="file"
                    multiple
                    accept="image/*"
                    onChange={(e) => void handleAddPhotos(e)}
                    className="hidden"
                  />
                </label>
              )}
            </div>

            {photoPreviews.length > 0 && (
              <div className="grid grid-cols-3 gap-2">
                {photoPreviews.map((url, idx) => (
                  <div
                    key={url}
                    className="relative aspect-square rounded-xl overflow-hidden border border-neutral-800 bg-black"
                  >
                    <img src={url} alt={`Evidencia ${idx + 1}`} className="w-full h-full object-cover" />
                    <button
                      type="button"
                      onClick={() => {
                        revokeTrackedBlobUrl(url);
                        setPhotoFiles((prev) => prev.filter((_, i) => i !== idx));
                        setPhotoPreviews((prev) => prev.filter((_, i) => i !== idx));
                      }}
                      className="absolute top-1 right-1 p-1 rounded-full bg-black/80 text-white hover:text-red-400 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <textarea
              rows={2}
              value={observations}
              onChange={(e) => setObservations(e.target.value)}
              placeholder="Observaciones y hallazgos en góndola..."
              className="w-full bg-[#171717] border border-neutral-800 focus:border-red-500 rounded-xl p-2.5 text-xs text-white placeholder-neutral-500 focus:outline-none resize-none"
            />
          </div>

          {submitError && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-red-950/70 border border-red-500/50 text-red-200 text-xs flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{submitError}</span>
            </div>
          )}

          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={isSubmitting || !safeActiveStore.trim()}
            className="w-full py-4 rounded-xl bg-gradient-to-r from-red-600 to-rose-600 hover:from-red-500 hover:to-rose-500 disabled:bg-neutral-800 disabled:from-neutral-800 disabled:to-neutral-800 disabled:text-neutral-500 text-white font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Guardando Informe...</span>
              </>
            ) : (
              <>
                <Check className="w-4 h-4" />
                <span>Guardar Informe de Merchandising</span>
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
};
