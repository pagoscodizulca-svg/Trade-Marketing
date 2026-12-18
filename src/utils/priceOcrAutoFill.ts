import type { PriceOcrDetectedTag, PriceOcrDetectionResult } from '../types';
import type { PriceCurrency } from './bimonetaryPriceMath';

export interface PriceOcrCatalogProductOption {
  id?: string;
  codigo?: string;
  nombre: string;
  categoria?: string;
  presentacion?: string;
}

export interface PriceOcrCompetitorDraft {
  name: string;
  priceInput: string;
  currency: PriceCurrency;
}

/**
 * Marcas propias y exclusivas del portafolio CODIZULCA C.A.
 */
export const CODIZULCA_OWN_BRAND_KEYWORDS = [
  'ASTURIAS',
  'VENCAMPO',
  'CODIZULCA',
  'SALPICAO',
  'ALIMEX',
  'PURISIMA',
  'EL TUNAL',
  'TUNAL',
  'CORRAL',
  'EL LUCERO',
  'DONA FLORA',
  'DOÑA FLORA',
  'EBENEZER',
  'LLANERITO',
  'JUAN POLLO',
  'LIDER POLLO',
  'MARQUISE',
  'CORLASA',
  'ITALICO',
] as const;

export const KNOWN_COMPETITOR_BRAND_KEYWORDS = [
  'PLUMROSE',
  'HERMO',
  'OSCAR MAYER',
  'ALIBAL',
  'MONTSERRATINA',
  'LA MONTSERRATINA',
  'SAN ANTONIO',
  'ARICHUNA',
  'TURZA',
  'LEYENDA',
  'TORONDOY',
  'PRIMOR',
  'MARY',
  'MONTALBAN',
  'MONTALBÁN',
  'PANTERA',
  'IBERIA',
  'CAMPESTRE',
  'MAZEITE',
  'VATEL',
  'LA CAMPINA',
  'LA CAMPIÑA',
  'POLAR',
  'DIANA',
  'MAVESA',
  'LA LUCHA',
  'PAISA',
  'CHEF',
] as const;

function normalizeMatchToken(raw: string | null | undefined): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Determina si una marca/producto detectado en foto pertenece al portafolio propio Codizulca
 * o corresponde a una marca de la competencia.
 */
export function isCodizulcaOwnBrand(
  brand?: string | null,
  product?: string | null
): boolean {
  const combined = `${normalizeMatchToken(brand)} ${normalizeMatchToken(product)}`.trim();
  if (!combined) return false;

  // Prioridad a marcas claramente competidoras cuando aparecen en el campo marca
  const normBrand = normalizeMatchToken(brand);
  if (
    normBrand &&
    KNOWN_COMPETITOR_BRAND_KEYWORDS.some((kw) => {
      const nkw = normalizeMatchToken(kw);
      return normBrand === nkw || normBrand.includes(nkw);
    })
  ) {
    // Excepción: "EL CORRAL" vs "CORRAL" (embutidos/nuggets): si menciona Asturias/Vencampo, es propia
    if (!/\b(ASTURIAS|VENCAMPO|CODIZULCA)\b/.test(combined)) {
      return false;
    }
  }

  return CODIZULCA_OWN_BRAND_KEYWORDS.some((kw) => {
    const nkw = normalizeMatchToken(kw);
    return combined.includes(nkw);
  });
}

function normalizeMeasureUnitsForMatch(text: string): string {
  return text
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:GRS|GR|G)\b/g, '$1G')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:KGS|KG|KILOS|KILO)\b/g, '$1KG')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:ML|CC)\b/g, '$1ML')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:LTRS|LTS|LT|LITROS|LITRO|L)\b/g, '$1L');
}

/**
 * Busca el mejor producto coincidente del catálogo oficial para una etiqueta leída con IA.
 */
export function matchCatalogProductFromOcr(
  tag: {
    marca_detectada?: string | null;
    producto_detectado?: string | null;
    presentacion_detectada?: string | null;
  },
  products: ReadonlyArray<PriceOcrCatalogProductOption>
): PriceOcrCatalogProductOption | null {
  if (!products || products.length === 0) return null;
  const queryText = normalizeMeasureUnitsForMatch(
    normalizeMatchToken(
      [tag.producto_detectado, tag.marca_detectada, tag.presentacion_detectada]
        .filter(Boolean)
        .join(' ')
    )
  );
  if (!queryText) return null;

  const queryTokens = Array.from(
    new Set(queryText.split(' ').filter((t) => t.length >= 3))
  );
  if (queryTokens.length === 0) return null;

  const brandNorm = normalizeMatchToken(tag.marca_detectada);
  const productOnlyTokens = new Set(
    normalizeMeasureUnitsForMatch(normalizeMatchToken(tag.producto_detectado))
      .split(' ')
      .filter((t) => t.length >= 4 && t !== brandNorm && !/^\d+(?:G|KG|ML|L)$/.test(t))
  );

  let bestProduct: PriceOcrCatalogProductOption | null = null;
  let bestScore = 0;

  for (const prod of products) {
    const prodNorm = normalizeMeasureUnitsForMatch(
      normalizeMatchToken(`${prod.nombre} ${prod.categoria || ''} ${prod.presentacion || ''}`)
    );
    if (!prodNorm) continue;
    let score = 0;
    for (const token of queryTokens) {
      if (prodNorm.includes(token)) {
        const isDistinctiveProductToken = productOnlyTokens.has(token);
        score += isDistinctiveProductToken ? 6 : token.length >= 6 ? 3 : 2;
      }
    }
    if (brandNorm && prodNorm.includes(brandNorm)) {
      score += 4;
    }
    if (score > bestScore) {
      bestScore = score;
      bestProduct = prod;
    }
  }

  return bestScore >= 4 ? bestProduct : null;
}

/**
 * Normaliza el nombre de una marca competidora contra la lista oficial del portal
 * si existe una coincidencia cercana.
 */
export function resolveCompetitorBrandLabel(
  detectedBrand: string | null | undefined,
  knownBrands: ReadonlyArray<string>
): string {
  const clean = String(detectedBrand || '').trim();
  if (!clean) return knownBrands[0] || 'Competidor';
  const norm = normalizeMatchToken(clean);
  const exact = knownBrands.find((b) => {
    const nb = normalizeMatchToken(b);
    return nb === norm || nb.includes(norm) || norm.includes(nb);
  });
  return exact || clean;
}

export interface PriceOcrAutoFillPlan {
  ownUpdate: {
    matchedProductName: string | null;
    priceInput: string;
    currency: PriceCurrency | null;
    brandLabel: string | null;
  } | null;
  competitorUpdates: Array<{
    brandName: string;
    priceInput: string;
    currency: PriceCurrency;
    productLabel: string | null;
  }>;
  appliedCount: number;
  summaryText: string;
}

/**
 * Convierte la respuesta de lectura IA (1 o múltiples habladores) en un plan determinista
 * de precarga automática para Precio Propio y/o Matriz de Competencia.
 */
export function buildPriceOcrAutoFillPlan(params: {
  ocrResult: PriceOcrDetectionResult;
  products: ReadonlyArray<PriceOcrCatalogProductOption>;
  knownCompetitorBrands: ReadonlyArray<string>;
  fallbackOwnCurrency?: PriceCurrency;
}): PriceOcrAutoFillPlan {
  const { ocrResult, products, knownCompetitorBrands, fallbackOwnCurrency = 'USD' } = params;

  const rawTags: PriceOcrDetectedTag[] =
    Array.isArray(ocrResult.etiquetas_detectadas) && ocrResult.etiquetas_detectadas.length > 0
      ? ocrResult.etiquetas_detectadas
      : ocrResult.monto_detectado !== null || ocrResult.marca_detectada || ocrResult.producto_detectado
        ? [
            {
              marca_detectada: ocrResult.marca_detectada,
              producto_detectado: ocrResult.producto_detectado,
              presentacion_detectada: ocrResult.presentacion_detectada,
              monto_detectado: ocrResult.monto_detectado,
              moneda_detectada: ocrResult.moneda_detectada,
              es_marca_propia:
                typeof ocrResult.es_marca_propia === 'boolean'
                  ? ocrResult.es_marca_propia
                  : isCodizulcaOwnBrand(ocrResult.marca_detectada, ocrResult.producto_detectado),
            },
          ]
        : [];

  let ownUpdate: PriceOcrAutoFillPlan['ownUpdate'] = null;
  const competitorUpdates: PriceOcrAutoFillPlan['competitorUpdates'] = [];
  const seenCompKeys = new Set<string>();

  for (const tag of rawTags) {
    if (tag.monto_detectado === null || !Number.isFinite(tag.monto_detectado) || tag.monto_detectado <= 0) {
      continue;
    }
    const priceInput = String(Number(tag.monto_detectado.toFixed(2)));
    const currency: PriceCurrency = tag.moneda_detectada ?? fallbackOwnCurrency;

    if (tag.es_marca_propia && !ownUpdate) {
      const matched = matchCatalogProductFromOcr(tag, products);
      ownUpdate = {
        matchedProductName: matched?.nombre ?? null,
        priceInput,
        currency: tag.moneda_detectada ?? null,
        brandLabel: tag.marca_detectada,
      };
    } else if (!tag.es_marca_propia && competitorUpdates.length < 3) {
      const brandName = resolveCompetitorBrandLabel(
        tag.marca_detectada || tag.producto_detectado,
        knownCompetitorBrands
      );
      const dedupKey = `${normalizeMatchToken(brandName)}|${priceInput}|${currency}`;
      if (!seenCompKeys.has(dedupKey)) {
        seenCompKeys.add(dedupKey);
        competitorUpdates.push({
          brandName,
          priceInput,
          currency,
          productLabel: tag.producto_detectado,
        });
      }
    }
  }

  const appliedCount = (ownUpdate ? 1 : 0) + competitorUpdates.length;
  const parts: string[] = [];
  if (ownUpdate) {
    parts.push(
      `Precio propio (${ownUpdate.currency === 'VES' ? 'Bs.' : '$'} ${ownUpdate.priceInput})`
    );
  }
  if (competitorUpdates.length > 0) {
    parts.push(
      `${competitorUpdates.length} ${competitorUpdates.length === 1 ? 'competidor' : 'competidores'} (${competitorUpdates.map((c) => c.brandName).join(', ')})`
    );
  }

  return {
    ownUpdate,
    competitorUpdates,
    appliedCount,
    summaryText:
      parts.length > 0
        ? `Listo para precargar: ${parts.join(' + ')}.`
        : 'No se detectó un monto válido; puedes aplicarlo o escribirlo manualmente.',
  };
}

/**
 * Aplica la lista de competidores detectados por IA sobre las filas existentes del formulario
 * reutilizando primero filas con marca coincidente o filas vacías (máximo 3 competidores).
 */
export function mergeCompetitorOcrUpdates(
  current: ReadonlyArray<PriceOcrCompetitorDraft>,
  updates: ReadonlyArray<{ brandName: string; priceInput: string; currency: PriceCurrency }>
): PriceOcrCompetitorDraft[] {
  const next = current.map((item) => ({ ...item }));

  for (const upd of updates) {
    const updNorm = normalizeMatchToken(upd.brandName);
    const sameBrandIdx = next.findIndex((row) => normalizeMatchToken(row.name) === updNorm);
    if (sameBrandIdx >= 0) {
      next[sameBrandIdx] = {
        name: upd.brandName,
        priceInput: upd.priceInput,
        currency: upd.currency,
      };
      continue;
    }

    const emptyIdx = next.findIndex((row) => !row.priceInput.trim());
    if (emptyIdx >= 0) {
      next[emptyIdx] = {
        name: upd.brandName,
        priceInput: upd.priceInput,
        currency: upd.currency,
      };
      continue;
    }

    if (next.length < 3) {
      next.push({
        name: upd.brandName,
        priceInput: upd.priceInput,
        currency: upd.currency,
      });
    } else {
      next[next.length - 1] = {
        name: upd.brandName,
        priceInput: upd.priceInput,
        currency: upd.currency,
      };
    }
  }

  return next.slice(0, 3);
}
