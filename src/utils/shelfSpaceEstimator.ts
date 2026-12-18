import type {
  ShelfAiRecommendationPayload,
  ShelfCompetitiveStatus,
  ShelfPositionZone,
  ShelfScanMetrics,
} from '../types';

export interface ShelfCategoryDimensionProfile {
  key: string;
  label: string;
  avgFacingWidthCm: number;
  avgFacingHeightCm: number;
  targetShareOfShelfPct: number;
}

/**
 * Dimensiones físicas de referencia por categoría del portafolio CODIZULCA C.A.
 * Utilizadas para calibrar metros cuadrados (m²) y metros lineales a partir de frentes (caras)
 * detectados en fotografía 2D + ancho estándar del cuerpo de góndola.
 */
export const SHELF_CATEGORY_PROFILES: ReadonlyArray<ShelfCategoryDimensionProfile> = [
  {
    key: 'EMBUTIDOS',
    label: 'Embutidos Cocidos & Refrigerados',
    avgFacingWidthCm: 14,
    avgFacingHeightCm: 24,
    targetShareOfShelfPct: 40,
  },
  {
    key: 'VENCAMPO_SECOS',
    label: 'Arroz, Azúcar y Granos (Vencampo)',
    avgFacingWidthCm: 16,
    avgFacingHeightCm: 25,
    targetShareOfShelfPct: 35,
  },
  {
    key: 'ACEITES_BEBIDAS',
    label: 'Aceites y Bebidas',
    avgFacingWidthCm: 10,
    avgFacingHeightCm: 27,
    targetShareOfShelfPct: 35,
  },
  {
    key: 'LACTEOS_POLVO',
    label: 'Leche en Polvo y Lácteos',
    avgFacingWidthCm: 15,
    avgFacingHeightCm: 23,
    targetShareOfShelfPct: 35,
  },
  {
    key: 'CONGELADOS_QUESOS',
    label: 'Congelados, Pollos y Quesos',
    avgFacingWidthCm: 20,
    avgFacingHeightCm: 24,
    targetShareOfShelfPct: 38,
  },
];

export const DEFAULT_GONDOLA_WIDTH_METERS = 1.2;
const AVG_SHELF_LEVEL_HEIGHT_METERS = 0.34;

export function resolveShelfCategoryProfile(rawCategory?: string | null): ShelfCategoryDimensionProfile {
  const norm = String(rawCategory || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();

  if (/(ARROZ|AZUCAR|GRANO|CARAOTA|LENTEJA|ARVEJA|VENCAMPO|SECO)/.test(norm)) {
    return SHELF_CATEGORY_PROFILES[1];
  }
  if (/(ACEITE|JUGO|NECTAR|BEBIDA|TE\b)/.test(norm)) {
    return SHELF_CATEGORY_PROFILES[2];
  }
  if (/(LECHE|LACTEO|MANTEQUILLA|CREMA)/.test(norm)) {
    return SHELF_CATEGORY_PROFILES[3];
  }
  if (/(POLLO|CONGELADO|NUGGET|QUESO|MOZZARELLA|PAPA)/.test(norm)) {
    return SHELF_CATEGORY_PROFILES[4];
  }
  return SHELF_CATEGORY_PROFILES[0];
}

export interface ComputeShelfSpaceInput {
  category?: string | null;
  ourFacings: number;
  competitorFacings: number;
  shelfLevelsVisible?: number;
  gondolaWidthMeters?: number;
  shelfPosition?: ShelfPositionZone;
  outOfStockDetected?: boolean;
  popDetected?: boolean;
  detectedOwnBrands?: string[];
  detectedCompetitorBrands?: string[];
}

export interface ComputedShelfSpaceDiagnosis {
  metrics: ShelfScanMetrics;
  executiveSummary: string;
  shelfLayoutSuggestion: string;
  stockActionPlan: string;
  popPlacementAdvice: string;
  actionItems: string[];
  nextVisitPriority: 'ALTA' | 'MEDIA' | 'BAJA';
}

export function normalizeGondolaWidthMeters(raw?: number | string | null): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0.6 || num > 6.0) {
    return DEFAULT_GONDOLA_WIDTH_METERS;
  }
  return Math.round(num * 100) / 100;
}

export function formatShelfPositionLabel(pos?: ShelfPositionZone | null): string {
  switch (pos) {
    case 'OJOS':
      return 'Nivel de Ojos (Zona Caliente)';
    case 'MANOS':
      return 'Nivel de Manos (Zona Media)';
    case 'SUELO':
      return 'Nivel Inferior / Suelo (Zona Fría)';
    case 'MIXTO':
    default:
      return 'Distribución Mixta en Anaquel';
  }
}

export function formatCompetitiveStatusLabel(status?: ShelfCompetitiveStatus | null): string {
  switch (status) {
    case 'LIDER':
      return 'Líder en Anaquel';
    case 'COMPETITIVO':
      return 'Competitivo';
    case 'EN_DESVENTAJA':
      return 'En Desventaja';
    case 'CRITICO':
    default:
      return 'Crítico · Acción Inmediata';
  }
}

/**
 * Calcula metros cuadrados estimados, metros lineales, Share of Shelf, score de visibilidad
 * y recomendaciones tácticas de marketing en piso de venta.
 */
export function computeShelfSpaceDiagnosis(
  input: ComputeShelfSpaceInput
): ComputedShelfSpaceDiagnosis {
  const profile = resolveShelfCategoryProfile(input.category);
  const ourFacings = Math.max(0, Math.round(Number(input.ourFacings) || 0));
  const competitorFacings = Math.max(0, Math.round(Number(input.competitorFacings) || 0));
  const totalFacings = ourFacings + competitorFacings;
  const shareOfShelfPercent =
    totalFacings > 0 ? Math.round((ourFacings / totalFacings) * 100) : 0;

  const shelfLevelsVisible = Math.min(
    6,
    Math.max(1, Math.round(Number(input.shelfLevelsVisible) || 3))
  );
  const gondolaWidthMeters = normalizeGondolaWidthMeters(input.gondolaWidthMeters);
  const shelfPosition: ShelfPositionZone = input.shelfPosition || 'MIXTO';
  const outOfStockDetected = Boolean(input.outOfStockDetected);
  const popDetected = Boolean(input.popDetected);

  // Área física unitaria promedio por cara (m²)
  const singleFaceAreaSqM = (profile.avgFacingWidthCm * profile.avgFacingHeightCm) / 10_000;
  const rawOurArea = ourFacings * singleFaceAreaSqM;
  const rawCompArea = competitorFacings * singleFaceAreaSqM;
  const rawTotalArea = rawOurArea + rawCompArea;

  // Envolvente física del cuerpo de góndola visible (ancho x niveles x alto promedio de entrepaño)
  const gondolaEnvelopeSqM = gondolaWidthMeters * shelfLevelsVisible * AVG_SHELF_LEVEL_HEIGHT_METERS;
  const scaleFactor =
    rawTotalArea > 0 && rawTotalArea > gondolaEnvelopeSqM * 1.15
      ? gondolaEnvelopeSqM / rawTotalArea
      : 1;

  const estimatedOurSqMeters = Number((rawOurArea * scaleFactor).toFixed(2));
  const estimatedCompetitorSqMeters = Number((rawCompArea * scaleFactor).toFixed(2));
  const estimatedTotalShelfSqMeters = Number(
    Math.max(estimatedOurSqMeters + estimatedCompetitorSqMeters, 0).toFixed(2)
  );

  // Metros lineales estimados de marca propia
  const rawLinearM = (ourFacings * profile.avgFacingWidthCm) / 100;
  const maxLinearM = gondolaWidthMeters * shelfLevelsVisible;
  const estimatedLinearMeters = Number(Math.min(rawLinearM, maxLinearM).toFixed(2));

  // Score de Posicionamiento (0..100)
  const sosPoints = Math.min(50, Math.round((shareOfShelfPercent / 50) * 50));
  const positionPoints =
    shelfPosition === 'OJOS' ? 25 : shelfPosition === 'MIXTO' ? 18 : shelfPosition === 'MANOS' ? 16 : 6;
  const popPoints = popDetected ? 10 : 0;
  const stockPoints = outOfStockDetected ? 0 : 15;
  const positioningScore = Math.max(0, Math.min(100, sosPoints + positionPoints + popPoints + stockPoints));

  // Estado competitivo
  let competitiveStatus: ShelfCompetitiveStatus = 'COMPETITIVO';
  if (outOfStockDetected || ourFacings === 0 || shareOfShelfPercent < 20) {
    competitiveStatus = 'CRITICO';
  } else if (shareOfShelfPercent < profile.targetShareOfShelfPct || shelfPosition === 'SUELO') {
    competitiveStatus = 'EN_DESVENTAJA';
  } else if (shareOfShelfPercent >= 50 && !outOfStockDetected) {
    competitiveStatus = 'LIDER';
  }

  // Cálculo cuantitativo de caras y m² faltantes para alcanzar la meta de categoría
  const targetShareDecimal = profile.targetShareOfShelfPct / 100;
  const neededOurFacingsForTarget =
    competitorFacings > 0
      ? Math.max(0, Math.ceil((targetShareDecimal * competitorFacings) / (1 - targetShareDecimal)) - ourFacings)
      : ourFacings < 4
        ? 4 - ourFacings
        : 0;
  const neededExtraSqM = Number((neededOurFacingsForTarget * singleFaceAreaSqM * scaleFactor).toFixed(2));

  const actionItems: string[] = [];
  if (outOfStockDetected) {
    actionItems.push(
      'Quiebre de stock detectado: solicitar reposición inmediata de bodega al pasillero/encargado antes de iniciar degustación.'
    );
  }
  if (neededOurFacingsForTarget > 0) {
    actionItems.push(
      `Ganar visibilidad: negociar +${neededOurFacingsForTarget} ${neededOurFacingsForTarget === 1 ? 'cara adicional' : 'caras adicionales'} (~+${neededExtraSqM.toFixed(2)} m²) para superar el ${profile.targetShareOfShelfPct}% de Share of Shelf.`
    );
  }
  if (shelfPosition === 'SUELO') {
    actionItems.push(
      'Reubicación prioritaria: subir los frentes del nivel inferior al 2.º o 3.er entrepaño (nivel de ojos/manos) para multiplicar el impulso de compra.'
    );
  } else if (shelfPosition === 'MANOS') {
    actionItems.push(
      'Escalar visibilidad: agrupar el bloque de marca en vertical hacia el nivel de ojos para destacar frente a la competencia.'
    );
  }
  if (!popDetected) {
    actionItems.push(
      'Activar señalización POP: instalar hablador, rompetráfico o fleje de marca para reforzar el impulso promocional en punto de venta.'
    );
  }
  if (actionItems.length === 0) {
    actionItems.push(
      `Posición líder consolidada (${estimatedOurSqMeters.toFixed(2)} m² · ${shareOfShelfPercent}% SoS): mantener frenteo completo (FIFO) y activar degustación en hora pico.`
    );
  }

  const shelfLayoutSuggestion =
    shelfPosition === 'SUELO'
      ? `Exhibición en zona fría (${estimatedOurSqMeters.toFixed(2)} m², ${ourFacings} caras). Priorizar subida a nivel de ojos y bloque compacto.`
      : neededOurFacingsForTarget > 0
        ? `Tenemos ${estimatedOurSqMeters.toFixed(2)} m² (${ourFacings} caras) frente a ${estimatedCompetitorSqMeters.toFixed(2)} m² de competencia. Ampliar +${neededOurFacingsForTarget} caras (~+${neededExtraSqM.toFixed(2)} m²).`
        : `Buena presencia en anaquel (${estimatedOurSqMeters.toFixed(2)} m² · ${ourFacings} caras en ${formatShelfPositionLabel(shelfPosition).toLowerCase()}). Defender frentes.`;

  const stockActionPlan = outOfStockDetected
    ? 'Alerta de quiebre activo: reponer inventario de trastienda y notificar a coordinación para pedido urgente.'
    : 'Sin quiebre visible: verificar rotación FEFO y stock de seguridad en bodega para el fin de semana.';

  const popPlacementAdvice = popDetected
    ? 'Material POP visible en anaquel: asegurar que esté limpio, legible y alineado con el precio vigente.'
    : 'Sin material POP visible: colocar hablador o tira promocional a altura de ojos junto al SKU estrella.';

  const executiveSummary =
    `Exhibición estimada de ${estimatedOurSqMeters.toFixed(2)} m² (${ourFacings} caras · ${shareOfShelfPercent}% SoS) vs ${estimatedCompetitorSqMeters.toFixed(2)} m² competencia (${competitorFacings} caras). ` +
    `Posición: ${formatShelfPositionLabel(shelfPosition)}. Estado: ${formatCompetitiveStatusLabel(competitiveStatus)} (${positioningScore}/100).`;

  const nextVisitPriority: 'ALTA' | 'MEDIA' | 'BAJA' =
    competitiveStatus === 'CRITICO' || competitiveStatus === 'EN_DESVENTAJA'
      ? 'ALTA'
      : competitiveStatus === 'COMPETITIVO'
        ? 'MEDIA'
        : 'BAJA';

  const calibrationBasis = `Calibrado por SKU (${profile.avgFacingWidthCm}×${profile.avgFacingHeightCm} cm) y módulo góndola ${gondolaWidthMeters.toFixed(2)} m`;

  const metrics: ShelfScanMetrics = {
    category: String(input.category || profile.label).trim() || profile.label,
    ourFacings,
    codizulcaFacings: ourFacings,
    competitorFacings,
    totalFacings,
    shareOfShelfPercent,
    outOfStockDetected,
    popDetected,
    estimatedOurSqMeters,
    estimatedCompetitorSqMeters,
    estimatedTotalShelfSqMeters,
    estimatedLinearMeters,
    gondolaWidthMeters,
    shelfLevelsVisible,
    shelfPosition,
    competitiveStatus,
    positioningScore,
    planogramCompliance: positioningScore,
    detectedOwnBrands: input.detectedOwnBrands || [],
    detectedCompetitorBrands: input.detectedCompetitorBrands || [],
    calibrationBasis,
  };

  return {
    metrics,
    executiveSummary,
    shelfLayoutSuggestion,
    stockActionPlan,
    popPlacementAdvice,
    actionItems,
    nextVisitPriority,
  };
}

/**
 * Construye el payload `aiRecommendations` compatible con `MerchandisingRecord`.
 */
export function buildShelfAiRecommendationPayload(
  diagnosis: ComputedShelfSpaceDiagnosis,
  overrides?: Partial<ShelfAiRecommendationPayload>
): ShelfAiRecommendationPayload {
  return {
    generatedAt: new Date().toISOString(),
    overallScore: overrides?.overallScore ?? diagnosis.metrics.positioningScore ?? 0,
    executiveSummary: overrides?.executiveSummary || diagnosis.executiveSummary,
    shelfLayoutSuggestion: overrides?.shelfLayoutSuggestion || diagnosis.shelfLayoutSuggestion,
    stockActionPlan: overrides?.stockActionPlan || diagnosis.stockActionPlan,
    popPlacementAdvice: overrides?.popPlacementAdvice || diagnosis.popPlacementAdvice,
    nextVisitPriority: overrides?.nextVisitPriority || diagnosis.nextVisitPriority,
    actionItems:
      Array.isArray(overrides?.actionItems) && overrides.actionItems.length > 0
        ? overrides.actionItems
        : diagnosis.actionItems,
  };
}

export interface ShelfAuditRecordLike {
  id: string;
  date: string;
  storeName: string;
  promoter?: string;
  region?: string | null;
  category?: string;
  metrics?: {
    ourFacings?: number;
    codizulcaFacings?: number;
    competitorFacings?: number;
    totalFacings?: number;
    shareOfShelfPercent?: number;
    outOfStockDetected?: boolean;
    popDetected?: boolean;
    estimatedOurSqMeters?: number;
    estimatedCompetitorSqMeters?: number;
    estimatedTotalShelfSqMeters?: number;
    estimatedLinearMeters?: number;
    shelfPosition?: ShelfPositionZone;
    competitiveStatus?: ShelfCompetitiveStatus;
    positioningScore?: number;
    aiAssisted?: boolean;
  };
  aiRecommendations?: ShelfAiRecommendationPayload;
}

export interface ExecutiveShelfVisibilitySummary {
  totalScans: number;
  aiAssistedScans: number;
  uniquePdvCount: number;
  avgShareOfShelfPct: number;
  avgOurSqMeters: number;
  avgCompetitorSqMeters: number;
  avgOurFacings: number;
  avgPositioningScore: number;
  eyeLevelPct: number;
  alertCount: number;
  stockoutCount: number;
  priorityStores: Array<{
    id: string;
    date: string;
    storeName: string;
    region: string;
    category: string;
    shareOfShelfPercent: number;
    ourFacings: number;
    competitorFacings: number;
    estimatedOurSqMeters: number;
    estimatedCompetitorSqMeters: number;
    shelfPosition: ShelfPositionZone;
    competitiveStatus: ShelfCompetitiveStatus;
    outOfStockDetected: boolean;
    aiAssisted: boolean;
    recommendation: string;
  }>;
}

/**
 * Consolida los escaneos de góndola (`MerchandisingRecord` con métricas) para el Dashboard de Gerencia.
 */
export function aggregateExecutiveShelfVisibility(
  records: ReadonlyArray<ShelfAuditRecordLike>
): ExecutiveShelfVisibilitySummary {
  const scans = (records || []).filter((r) => {
    const m = r?.metrics;
    if (!m) return false;
    const our = Number(m.codizulcaFacings ?? m.ourFacings ?? 0);
    const comp = Number(m.competitorFacings ?? 0);
    const sos = Number(m.shareOfShelfPercent ?? 0);
    return our > 0 || comp > 0 || sos > 0 || Number(m.estimatedOurSqMeters ?? 0) > 0;
  });

  if (scans.length === 0) {
    return {
      totalScans: 0,
      aiAssistedScans: 0,
      uniquePdvCount: 0,
      avgShareOfShelfPct: 0,
      avgOurSqMeters: 0,
      avgCompetitorSqMeters: 0,
      avgOurFacings: 0,
      avgPositioningScore: 0,
      eyeLevelPct: 0,
      alertCount: 0,
      stockoutCount: 0,
      priorityStores: [],
    };
  }

  let sosSum = 0;
  let ourSqSum = 0;
  let compSqSum = 0;
  let ourFacingsSum = 0;
  let scoreSum = 0;
  let eyeLevelCount = 0;
  let alertCount = 0;
  let stockoutCount = 0;
  let aiAssistedScans = 0;
  const pdvSet = new Set<string>();
  const rows: ExecutiveShelfVisibilitySummary['priorityStores'] = [];

  for (const r of scans) {
    const m = r.metrics!;
    const ourFacings = Math.max(0, Number(m.codizulcaFacings ?? m.ourFacings ?? 0));
    const compFacings = Math.max(0, Number(m.competitorFacings ?? 0));
    const computed = computeShelfSpaceDiagnosis({
      category: r.category,
      ourFacings,
      competitorFacings: compFacings,
      shelfPosition: m.shelfPosition || 'MIXTO',
      outOfStockDetected: Boolean(m.outOfStockDetected),
      popDetected: m.popDetected ?? true,
    });

    const sos =
      typeof m.shareOfShelfPercent === 'number' && Number.isFinite(m.shareOfShelfPercent)
        ? m.shareOfShelfPercent
        : computed.metrics.shareOfShelfPercent;
    const ourSq =
      typeof m.estimatedOurSqMeters === 'number' && Number.isFinite(m.estimatedOurSqMeters)
        ? m.estimatedOurSqMeters
        : (computed.metrics.estimatedOurSqMeters ?? 0);
    const compSq =
      typeof m.estimatedCompetitorSqMeters === 'number' && Number.isFinite(m.estimatedCompetitorSqMeters)
        ? m.estimatedCompetitorSqMeters
        : (computed.metrics.estimatedCompetitorSqMeters ?? 0);
    const pos: ShelfPositionZone = m.shelfPosition || 'MIXTO';
    const status: ShelfCompetitiveStatus =
      m.competitiveStatus || computed.metrics.competitiveStatus || 'COMPETITIVO';
    const score =
      typeof m.positioningScore === 'number' && Number.isFinite(m.positioningScore)
        ? m.positioningScore
        : (computed.metrics.positioningScore ?? 0);
    const isStockout = Boolean(m.outOfStockDetected);

    sosSum += sos;
    ourSqSum += ourSq;
    compSqSum += compSq;
    ourFacingsSum += ourFacings;
    scoreSum += score;
    if (pos === 'OJOS') eyeLevelCount += 1;
    if (m.aiAssisted) aiAssistedScans += 1;
    if (isStockout) stockoutCount += 1;
    if (status === 'CRITICO' || status === 'EN_DESVENTAJA' || isStockout) {
      alertCount += 1;
    }
    if (r.storeName) pdvSet.add(r.storeName.trim().toUpperCase());

    const recommendation =
      r.aiRecommendations?.shelfLayoutSuggestion ||
      r.aiRecommendations?.actionItems?.[0] ||
      computed.shelfLayoutSuggestion;

    rows.push({
      id: r.id,
      date: r.date,
      storeName: r.storeName,
      region: String(r.region || 'General'),
      category: String(r.category || computed.metrics.category),
      shareOfShelfPercent: Math.round(sos),
      ourFacings,
      competitorFacings: compFacings,
      estimatedOurSqMeters: Number(ourSq.toFixed(2)),
      estimatedCompetitorSqMeters: Number(compSq.toFixed(2)),
      shelfPosition: pos,
      competitiveStatus: status,
      outOfStockDetected: isStockout,
      aiAssisted: Boolean(m.aiAssisted),
      recommendation,
    });
  }

  const statusOrder: Record<ShelfCompetitiveStatus, number> = {
    CRITICO: 0,
    EN_DESVENTAJA: 1,
    COMPETITIVO: 2,
    LIDER: 3,
  };
  rows.sort(
    (a, b) =>
      statusOrder[a.competitiveStatus] - statusOrder[b.competitiveStatus] ||
      a.shareOfShelfPercent - b.shareOfShelfPercent
  );

  return {
    totalScans: scans.length,
    aiAssistedScans,
    uniquePdvCount: pdvSet.size,
    avgShareOfShelfPct: Math.round(sosSum / scans.length),
    avgOurSqMeters: Number((ourSqSum / scans.length).toFixed(2)),
    avgCompetitorSqMeters: Number((compSqSum / scans.length).toFixed(2)),
    avgOurFacings: Number((ourFacingsSum / scans.length).toFixed(1)),
    avgPositioningScore: Math.round(scoreSum / scans.length),
    eyeLevelPct: Math.round((eyeLevelCount / scans.length) * 100),
    alertCount,
    stockoutCount,
    priorityStores: rows.slice(0, 8),
  };
}
