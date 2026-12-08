import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Request, Response } from 'express';
import {
  buildPriceOcrAutoFillPlan,
  isCodizulcaOwnBrand,
  matchCatalogProductFromOcr,
  mergeCompetitorOcrUpdates,
} from '../src/utils/priceOcrAutoFill';
import {
  aggregateExecutiveShelfVisibility,
  computeShelfSpaceDiagnosis,
} from '../src/utils/shelfSpaceEstimator';
import { sanitizePriceOcrOutput } from '../src/server/priceOcrHandler';
import {
  ANTI_INJECTION_SHELF_SYSTEM_PROMPT,
  buildGeminiShelfScanRequestConfig,
  createShelfScanHandlers,
  sanitizeShelfScanOutput,
} from '../src/server/shelfScanHandler';
import {
  DEFAULT_GEMINI_VISION_MODEL,
  FALLBACK_GEMINI_VISION_MODEL,
  classifyGeminiUpstreamError,
  isGeminiModelNotFoundError,
  resolveServerGeminiApiKey,
} from '../src/server/geminiEnvHelper';
import { PortalPreciosTab } from '../src/components/portal/PortalPreciosTab';
import { PortalMerchandisingTab } from '../src/components/portal/PortalMerchandisingTab';
import type { AuthenticatedServerUser } from '../src/server/supabaseAdminAuth';

const VALID_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082',
  'hex'
);

function createMockRes() {
  const state = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: null as unknown,
  };
  const res = {
    setHeader(key: string, value: string) {
      state.headers[key.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      state.body = payload;
      return res;
    },
  } as unknown as Response;
  return { res, state };
}

function buildPromotoraActor(): AuthenticatedServerUser {
  return {
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    email: 'promotora01@codizulca.com',
    appRole: 'promotora',
    sucursal: 'ZULIA',
    allowedRegions: ['OCCIDENTE'],
    activeSucursalHeader: 'ZULIA',
    isSuperAdmin: false,
    isCoordinatorOrAdmin: false,
    accessToken: 'jwt-prom-token-00000000000000001',
  };
}

test('Auto-precarga IA de precios clasifica marca propia vs competencia, soporta multi-etiqueta y enlaza SKU oficial', () => {
  assert.equal(isCodizulcaOwnBrand('Asturias', 'Mortadela Especial'), true);
  assert.equal(isCodizulcaOwnBrand('Vencampo', 'Arroz Blanco 1Kg'), true);
  assert.equal(isCodizulcaOwnBrand('Plumrose', 'Mortadela Especial'), false);
  assert.equal(isCodizulcaOwnBrand('Hermo', 'Jamón Cocido'), false);

  const sanitized = sanitizePriceOcrOutput({
    marca_detectada: 'Asturias',
    producto_detectado: 'Mortadela Especial',
    presentacion_detectada: '900 g',
    monto_detectado: 3.75,
    moneda_detectada: 'USD',
    confianza: 'alta',
    etiquetas_detectadas: [
      {
        marca_detectada: 'Asturias',
        producto_detectado: 'Mortadela Especial de Pollo',
        presentacion_detectada: '900 g',
        monto_detectado: 3.75,
        moneda_detectada: 'USD',
        es_marca_propia: true,
      },
      {
        marca_detectada: 'Plumrose',
        producto_detectado: 'Mortadela Especial',
        presentacion_detectada: '1 Kg',
        monto_detectado: 420.5,
        moneda_detectada: 'VES',
        es_marca_propia: false,
      },
      {
        marca_detectada: 'Montserratina',
        producto_detectado: 'Mortadela',
        presentacion_detectada: '900 g',
        monto_detectado: 4.1,
        moneda_detectada: 'USD',
        es_marca_propia: false,
      },
    ],
  });

  assert.equal(sanitized.es_marca_propia, true);
  assert.equal(sanitized.etiquetas_detectadas.length, 3);

  const catalog = [
    { id: '1', codigo: '001496', nombre: 'MORT. ESP D/POLLO ASTURIAS 10X900GR', categoria: 'MORTADELAS', presentacion: '900GR' },
    { id: '2', codigo: '001578', nombre: 'ARROZ BLANCO VENCAMPO 24X1KG', categoria: 'ARROZ', presentacion: '1KG' },
  ];

  const matchedSku = matchCatalogProductFromOcr(sanitized.etiquetas_detectadas[0], catalog);
  assert.equal(matchedSku?.nombre, 'MORT. ESP D/POLLO ASTURIAS 10X900GR');

  const plan = buildPriceOcrAutoFillPlan({
    ocrResult: sanitized,
    products: catalog,
    knownCompetitorBrands: ['Plumrose', 'Hermo', 'Montserratina'],
  });

  assert.equal(plan.appliedCount, 3);
  assert.equal(plan.ownUpdate?.matchedProductName, 'MORT. ESP D/POLLO ASTURIAS 10X900GR');
  assert.equal(plan.ownUpdate?.priceInput, '3.75');
  assert.equal(plan.competitorUpdates.length, 2);
  assert.equal(plan.competitorUpdates[0].brandName, 'Plumrose');
  assert.equal(plan.competitorUpdates[0].currency, 'VES');
  assert.equal(plan.competitorUpdates[1].brandName, 'Montserratina');

  const merged = mergeCompetitorOcrUpdates(
    [
      { name: 'Plumrose', priceInput: '', currency: 'USD' },
      { name: 'Hermo', priceInput: '', currency: 'USD' },
    ],
    plan.competitorUpdates
  );
  assert.equal(merged[0].name, 'Plumrose');
  assert.equal(merged[0].priceInput, '420.5');
  assert.equal(merged[0].currency, 'VES');
  assert.equal(merged[1].name, 'Montserratina');
  assert.equal(merged[1].priceInput, '4.1');
});

test('Motor de estimación de metros cuadrados (m²) y posicionamiento calcula diagnóstico competitivo y consolidado de Gerencia', () => {
  const lowPosDiagnosis = computeShelfSpaceDiagnosis({
    category: 'Embutidos Cocidos & Refrigerados',
    ourFacings: 6,
    competitorFacings: 18,
    shelfLevelsVisible: 3,
    gondolaWidthMeters: 1.2,
    shelfPosition: 'SUELO',
    outOfStockDetected: false,
    popDetected: false,
  });

  assert.equal(lowPosDiagnosis.metrics.shareOfShelfPercent, 25);
  assert.equal(lowPosDiagnosis.metrics.competitiveStatus, 'EN_DESVENTAJA');
  assert.ok((lowPosDiagnosis.metrics.estimatedOurSqMeters ?? 0) > 0);
  assert.ok(
    (lowPosDiagnosis.metrics.estimatedCompetitorSqMeters ?? 0) >
      (lowPosDiagnosis.metrics.estimatedOurSqMeters ?? 0)
  );
  assert.ok(lowPosDiagnosis.actionItems.some((item) => /caras adicionales/i.test(item)));
  assert.ok(lowPosDiagnosis.actionItems.some((item) => /nivel de ojos/i.test(item)));
  assert.ok(lowPosDiagnosis.actionItems.some((item) => /POP/i.test(item)));
  assert.equal(lowPosDiagnosis.nextVisitPriority, 'ALTA');

  const leaderDiagnosis = computeShelfSpaceDiagnosis({
    category: 'Arroz, Azúcar y Granos (Vencampo)',
    ourFacings: 16,
    competitorFacings: 10,
    shelfLevelsVisible: 4,
    gondolaWidthMeters: 1.5,
    shelfPosition: 'OJOS',
    outOfStockDetected: false,
    popDetected: true,
  });

  assert.equal(leaderDiagnosis.metrics.shareOfShelfPercent, 62);
  assert.equal(leaderDiagnosis.metrics.competitiveStatus, 'LIDER');
  assert.ok((leaderDiagnosis.metrics.positioningScore ?? 0) >= 85);
  assert.equal(leaderDiagnosis.nextVisitPriority, 'BAJA');

  // Agregador de Gerencia (prioriza alertas críticas/en desventaja primero)
  const summary = aggregateExecutiveShelfVisibility([
    {
      id: 'm-lider',
      date: '2026-12-07',
      storeName: 'Fiorella Norte',
      region: 'OCCIDENTE',
      category: 'Arroz, Azúcar y Granos (Vencampo)',
      metrics: { ...leaderDiagnosis.metrics, aiAssisted: true },
    },
    {
      id: 'm-alerta',
      date: '2026-12-07',
      storeName: 'Makro San Diego',
      region: 'CENTRO',
      category: 'Embutidos Cocidos & Refrigerados',
      metrics: { ...lowPosDiagnosis.metrics, aiAssisted: true },
    },
  ]);

  assert.equal(summary.totalScans, 2);
  assert.equal(summary.aiAssistedScans, 2);
  assert.equal(summary.alertCount, 1);
  assert.equal(summary.eyeLevelPct, 50);
  assert.equal(summary.priorityStores[0].storeName, 'Makro San Diego');
});

test('Endpoint /api/merchandising/escanear-gondola valida seguridad, Gemini 4, magic bytes y devuelve m² + recomendaciones IA', async () => {
  const g4Config = buildGeminiShelfScanRequestConfig('gemini-4-flash');
  assert.equal((g4Config.thinkingConfig as any)?.thinkingLevel, 'low');
  assert.equal('temperature' in g4Config, false);
  assert.equal('topP' in g4Config, false);
  assert.equal('topK' in g4Config, false);
  assert.equal('thinkingBudget' in (g4Config.thinkingConfig as any), false);
  assert.match(ANTI_INJECTION_SHELF_SYSTEM_PROMPT, /PROMPT INJECTION/i);

  const g25Config = buildGeminiShelfScanRequestConfig('gemini-2.5-flash');
  assert.equal(g25Config.temperature, 0);

  const handlers = createShelfScanHandlers({
    envProvider: () => ({
      GEMINI_API_KEY: 'unit-test-placeholder-key-never-real',
      GEMINI_SHELF_MODEL: 'gemini-4-flash',
    }),
    geminiClientFactory: () => ({
      models: {
        async generateContent() {
          return {
            text: JSON.stringify({
              category_detected: 'Embutidos Cocidos & Refrigerados',
              our_facings: 8,
              competitor_facings: 16,
              shelf_levels_visible: 3,
              shelf_position: 'MANOS',
              out_of_stock_detected: false,
              pop_detected: false,
              detected_own_brands: ['Asturias'],
              detected_competitor_brands: ['Plumrose', 'Hermo'],
              shelf_layout_suggestion:
                'Ampliar bloque vertical Asturias hacia nivel de ojos e instalar hablador POP.',
              action_items: ['Solicitar +3 frentes en segundo entrepaño al encargado de charcutería.'],
              confianza: 'alta',
              notas_escaneo: 'Toma frontal nítida en nevera refrigerada.',
            }),
          };
        },
      },
    }),
  });

  // 1) Sin autenticación -> 401
  {
    const { res, state } = createMockRes();
    await handlers.handleScanGondolaShelf({ body: VALID_PNG_BUFFER, query: {} } as unknown as Request, res);
    assert.equal(state.statusCode, 401);
  }

  // 2) SVG malicioso -> 415
  {
    const { res, state } = createMockRes();
    await handlers.handleScanGondolaShelf(
      {
        authUser: buildPromotoraActor(),
        body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
        query: {},
      } as unknown as Request,
      res
    );
    assert.equal(state.statusCode, 415);
    assert.equal((state.body as any).code, 'DANGEROUS_CONTENT_DETECTED');
  }

  // 3) Sin GEMINI_API_KEY -> 503 degradación controlada
  {
    const unconfigured = createShelfScanHandlers({ envProvider: () => ({}) });
    const { res, state } = createMockRes();
    await unconfigured.handleScanGondolaShelf(
      { authUser: buildPromotoraActor(), body: VALID_PNG_BUFFER, query: {} } as unknown as Request,
      res
    );
    assert.equal(state.statusCode, 503);
    assert.equal((state.body as any).code, 'AI_SHELF_SCAN_UNCONFIGURED');
  }

  // 4) PNG válido -> 200 con m², caras, Share of Shelf y requiresHumanConfirmation: true
  {
    const { res, state } = createMockRes();
    await handlers.handleScanGondolaShelf(
      {
        authUser: buildPromotoraActor(),
        body: VALID_PNG_BUFFER,
        query: { gondolaWidthMeters: '1.2' },
      } as unknown as Request,
      res
    );
    assert.equal(state.statusCode, 200);
    const body = state.body as any;
    assert.equal(body.ok, true);
    assert.equal(body.requiresHumanConfirmation, true);
    assert.equal(body.result.our_facings, 8);
    assert.equal(body.result.competitor_facings, 16);
    assert.equal(body.result.share_of_shelf_percent, 33);
    assert.ok(body.result.estimated_our_sq_meters > 0);
    assert.equal(body.result.competitive_status, 'EN_DESVENTAJA');
    assert.ok(body.result.action_items.length >= 2);
  }

  // 5) Sanitizador tolera payloads vacíos o malformados
  const fallback = sanitizeShelfScanOutput({ our_facings: -5, competitor_facings: 'bad' });
  assert.equal(fallback.our_facings, 0);
  assert.equal(fallback.confianza, 'baja');
});

test('UI SSR: PortalPreciosTab y PortalMerchandisingTab renderizan auto-lectura IA, calibración m² y coach de marketing', () => {
  const ctx = {
    promotoraId: '1',
    promotoraRefId: 1,
    authUserId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    nombre: 'Nicole Godoy',
    correo: 'godoyaraujonicole@gmail.com',
    telefono: '0412-0000000',
    direccion: 'Maracaibo',
    categoria: 'Fijas' as const,
    perfilAsistencia: 'FIJA' as const,
    region: 'Occidente' as const,
    sucursal: 'ZULIA' as const,
    isManagerOrAdmin: false,
    isMerchandisingRole: false,
  };
  const clients = [
    { id: 'c1', codigo: 'C1', nombre: 'Fiorella Norte', zona: 'Maracaibo', cadena: 'Fiorella', region: 'Occidente' as const },
  ];
  const products = [
    { id: 'p1', codigo: '001496', nombre: 'MORT. ESP D/POLLO ASTURIAS 10X900GR', categoria: 'MORTADELAS', presentacion: '900GR' },
  ];

  const preciosHtml = renderToStaticMarkup(
    React.createElement(PortalPreciosTab, {
      context: ctx,
      clients,
      products,
      activeStore: 'Fiorella Norte',
      onActiveStoreChange: () => undefined,
      onNotify: () => undefined,
    })
  );
  assert.match(preciosHtml, /toggle-auto-ocr-price/);
  assert.match(preciosHtml, /Escaneo Rápido con Foto IA/i);
  assert.match(preciosHtml, /Capturar Foto del Hablador/i);

  const merchHtml = renderToStaticMarkup(
    React.createElement(PortalMerchandisingTab, {
      context: ctx,
      clients,
      products,
      activeStore: 'Fiorella Norte',
      onActiveStoreChange: () => undefined,
      onNotify: () => undefined,
    })
  );
  assert.match(merchHtml, /portal-shelf-scan-section/);
  assert.match(merchHtml, /shelf-width-1\.2/);
  assert.match(merchHtml, /shelf-sqm-metrics-panel/);
  assert.match(merchHtml, /shelf-pos-OJOS/);
  assert.match(merchHtml, /shelf-marketing-coach-box/);
  assert.match(merchHtml, /Foto Góndola IA/);
});

test('Helper Gemini resuelve alias/comillas en env y clasifica errores 402/401/429 sin filtrar secretos', () => {
  assert.equal(resolveServerGeminiApiKey({ GEMINI_API_KEY: '  "fake-key-123"  ' }), 'fake-key-123');
  assert.equal(resolveServerGeminiApiKey({ GOOGLE_GENAI_API_KEY: "'fake-alt-456'" }), 'fake-alt-456');
  assert.equal(resolveServerGeminiApiKey({ GOOGLE_API_KEY: 'fake-google-789' }), 'fake-google-789');
  assert.equal(resolveServerGeminiApiKey({}), '');

  const depleted = classifyGeminiUpstreamError(
    new Error('{"error":{"code":402,"message":"Your prepayment credits are depleted.","status":"RESOURCE_EXHAUSTED"}}'),
    'fallback'
  );
  assert.equal(depleted.statusCode, 402);
  assert.equal(depleted.code, 'AI_CREDITS_DEPLETED');

  const invalid = classifyGeminiUpstreamError(
    new Error('{"error":{"code":403,"message":"API_KEY_INVALID"}}'),
    'fallback'
  );
  assert.equal(invalid.statusCode, 503);
  assert.equal(invalid.code, 'AI_KEY_INVALID');

  const rateLimited = classifyGeminiUpstreamError(
    new Error('{"error":{"code":429,"message":"RESOURCE_EXHAUSTED quota"}}'),
    'fallback'
  );
  assert.equal(rateLimited.statusCode, 429);
  assert.equal(rateLimited.code, 'AI_QUOTA_EXCEEDED');

  assert.equal(DEFAULT_GEMINI_VISION_MODEL, 'gemini-3.5-flash');
  assert.equal(FALLBACK_GEMINI_VISION_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(
    isGeminiModelNotFoundError(
      new Error('{"error":{"code":404,"message":"This model models/gemini-2.5-flash is no longer available to new users."}}')
    ),
    true
  );
});

test('Fallback automático 404 cambia de modelo retirado a gemini-3.5-flash-lite en escaneo de góndola', async () => {
  const attemptedModels: string[] = [];
  const handlers = createShelfScanHandlers({
    envProvider: () => ({
      GEMINI_API_KEY: 'unit-test-placeholder-key',
      GEMINI_SHELF_MODEL: 'gemini-2.5-flash',
    }),
    geminiClientFactory: () => ({
      models: {
        async generateContent(args) {
          attemptedModels.push(args.model);
          if (args.model === 'gemini-2.5-flash') {
            throw new Error(
              '{"error":{"code":404,"message":"This model models/gemini-2.5-flash is no longer available to new users."}}'
            );
          }
          return {
            text: JSON.stringify({
              category_detected: 'Embutidos Cocidos & Refrigerados',
              our_facings: 10,
              competitor_facings: 10,
              shelf_levels_visible: 3,
              shelf_position: 'OJOS',
              out_of_stock_detected: false,
              pop_detected: true,
              detected_own_brands: ['Asturias'],
              detected_competitor_brands: ['Plumrose'],
              shelf_layout_suggestion: 'Buena visibilidad a nivel de ojos.',
              action_items: ['Mantener frenteo completo.'],
              confianza: 'alta',
              notas_escaneo: null,
            }),
          };
        },
      },
    }),
  });

  const { res, state } = createMockRes();
  await handlers.handleScanGondolaShelf(
    { authUser: buildPromotoraActor(), body: VALID_PNG_BUFFER, query: {} } as unknown as Request,
    res
  );
  assert.equal(state.statusCode, 200);
  assert.deepEqual(attemptedModels, ['gemini-2.5-flash', 'gemini-3.5-flash-lite']);
  assert.equal((state.body as any).model, 'gemini-3.5-flash-lite');
  assert.equal((state.body as any).result.share_of_shelf_percent, 50);
});
