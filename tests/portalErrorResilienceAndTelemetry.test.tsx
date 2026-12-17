import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Request, Response } from 'express';
import {
  importWithChunkRetry,
  tagAsChunkLoadError,
} from '../src/lib/lazyWithRetry';
import { isChunkLoadErrorMessage } from '../src/lib/appVersionGuard';
import {
  ErrorBoundary,
  classifyClientError,
  classifyClientErrorCode,
  extractComponentHintFromStack,
  isDomReconcileError,
  sanitizeClientPathForTelemetry,
} from '../src/components/common/ErrorBoundary';
import {
  classifyUserAgentPlatform,
  createClientErrorTelemetryHandler,
  sanitizeClientRoutePath,
} from '../src/server/clientErrorTelemetryHandler';
import { createLogger } from '../src/server/logger';
import {
  matchRutaPdvGeofence,
  sortAndDeduplicateRutas,
  type PortalPdvGeofenceRef,
} from '../src/services/promotoraRutaPortalService';
import { normalizePriceOcrResponseResult } from '../src/services/priceOcrService';
import { normalizeShelfScanResponseResult } from '../src/services/shelfScanService';
import {
  extractCaracasWallClockPartsUtc4Fallback,
  getCaracasTodayYmd as getCaracasWeekTodayYmd,
} from '../src/utils/caracasWeekCycle';
import {
  getOfficialNowDate,
  resetServerClockForTests,
  setServerClockOffsetForTests,
} from '../src/utils/serverCaracasClock';
import {
  createUniqueRealtimeTopic,
  runRealtimeSubscriptionSafely,
  safeRemoveSupabaseChannel,
} from '../src/utils/supabaseRealtimeSafe';
import { navigateTo } from '../src/utils/appRouter';
import {
  purgeAllSessionCaches,
  sanitizeLegacyRegionalStorage,
} from '../src/services/sessionCacheHygiene';
import {
  obtenerDatosPdvPorToken,
  type PublicPdvBootstrapPayload,
} from '../src/services/publicPdvLinksService';
import {
  formatServerTimestampCaracas,
  getCaracasTodayYmd,
} from '../src/types/attendanceEvidences';
import {
  buildFallbackPromotoraContext,
  getCaracasClockAndPunctuality,
  toCanonicalMultisedeSucursal,
  type PortalClientOption,
  type PortalProductOption,
  type PortalPromotoraContext,
} from '../src/services/promotoraCampoService';
import { hasAssignedRegionalScope } from '../src/utils/permissions';
import { PortalPreciosTab } from '../src/components/portal/PortalPreciosTab';
import { PortalMerchandisingTab } from '../src/components/portal/PortalMerchandisingTab';
import { PortalAsistenciaTab } from '../src/components/portal/PortalAsistenciaTab';
import { PortalPerfilTab } from '../src/components/portal/PortalPerfilTab';
import { PortalRutaTab } from '../src/components/portal/PortalRutaTab';
import { PortalInventarioTab } from '../src/components/portal/PortalInventarioTab';
import { PortalEncuestasTab } from '../src/components/portal/PortalEncuestasTab';
import { PublicTokenPdvView } from '../src/components/portal/PublicTokenPdvView';
import {
  PortalProductSelector,
  PortalStoreSelector,
  filterPortalProductsSmart,
} from '../src/components/portal/PortalCatalogSelectors';
import { PromotoraRutaPortalView } from '../src/components/portal/PromotoraRutaPortalView';
import type { RutaPromotoraRecord } from '../src/types/degustacionesPipeline';
import type { VerifiedAuthProfile } from '../src/services/authService';

function createMockExpressRes() {
  const state = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    ended: false,
  };
  const res = {
    setHeader(k: string, v: string) {
      state.headers[k.toLowerCase()] = v;
      return res;
    },
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      state.body = payload;
      state.ended = true;
      return res;
    },
    end() {
      state.ended = true;
      return res;
    },
  } as unknown as Response;
  return { res, state };
}

const SAMPLE_CONTEXT: PortalPromotoraContext = {
  promotoraId: '11111111-1111-4111-8111-111111111111',
  promotoraRefId: 101,
  authUserId: '22222222-2222-4222-8222-222222222222',
  nombre: 'María Gabriela Pérez',
  correo: 'maria.perez@codizulca.com',
  telefono: '0414-0000000',
  direccion: 'Maracaibo Norte',
  categoria: 'Fijas',
  perfilAsistencia: 'FIJA',
  region: 'Occidente',
  sucursal: 'ZULIA',
  isManagerOrAdmin: false,
  isMerchandisingRole: true,
};

test('Resiliencia de chunks diferidos (lazyWithRetry) y detección iOS Safari / Android WebView', async () => {
  // 1. Reintento exitoso ante micro-corte transitorio 4G
  let attempts = 0;
  const loaded = await importWithChunkRetry(
    async () => {
      attempts += 1;
      if (attempts < 2) throw new TypeError('Load failed');
      return { default: 'PortalOk' };
    },
    {
      chunkName: 'PromotoraRutaPortalView',
      retries: 2,
      baseDelayMs: 1,
      sleep: async () => undefined,
      triggerReload: async () => false,
    }
  );
  assert.equal(attempts, 2);
  assert.equal(loaded.default, 'PortalOk');

  // 2. Fallo persistente: etiqueta como ChunkLoadError e invoca recarga limpia una sola vez
  let reloadCalls = 0;
  let capturedSignature = '';
  await assert.rejects(
    async () => {
      await importWithChunkRetry(
        async () => {
          throw new TypeError('Load failed');
        },
        {
          chunkName: 'PromotoraRutaPortalView',
          retries: 1,
          baseDelayMs: 1,
          sleep: async () => undefined,
          triggerReload: async (sig) => {
            reloadCalls += 1;
            capturedSignature = sig;
            return true;
          },
        }
      );
    },
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.name, 'ChunkLoadError');
      assert.equal(isChunkLoadErrorMessage(err), true);
      return true;
    }
  );
  assert.equal(reloadCalls, 1);
  assert.match(capturedSignature, /^lazy-chunk:PromotoraRutaPortalView:/);

  // 3. Detección de patrones de módulo sin falsos positivos en errores de negocio
  assert.equal(
    isChunkLoadErrorMessage(new Error('Failed to load module script: Expected a JavaScript module script')),
    true
  );
  assert.equal(isChunkLoadErrorMessage(tagAsChunkLoadError(new TypeError('Failed to fetch'), 'Test')), true);
  assert.equal(isChunkLoadErrorMessage(new Error('Credenciales incorrectas')), false);
});

test('ErrorBoundary soporta modo sección aislado, copia amigable para chunks y jamás filtra detalles técnicos', () => {
  // Compatibilidad con 0 argumentos (invariante CI)
  const zeroArgState = ErrorBoundary.getDerivedStateFromError();
  assert.equal(zeroArgState.hasError, true);
  assert.equal(zeroArgState.isChunkError, false);
  assert.match(zeroArgState.errorId, /^ERR-[A-Z0-9]+-[A-Z0-9]{4}$/);

  // Detección directa de error de chunk en getDerivedStateFromError
  const chunkErr = tagAsChunkLoadError(
    new TypeError('Load failed secret_jwt=eyJhbGciOiJIUzI1NiJ9.aaa.bbb'),
    'PromotoraRutaPortalView'
  );
  const chunkState = ErrorBoundary.getDerivedStateFromError(chunkErr);
  assert.equal(chunkState.isChunkError, true);

  const sectionBoundary = new ErrorBoundary({
    children: React.createElement('div', null, 'Contenido oculto'),
    variant: 'section',
    sectionLabel: 'Precios',
    sectionId: 'portal-precios',
    onNavigateSafe: () => undefined,
  });
  sectionBoundary.state = chunkState;

  const html = renderToStaticMarkup(sectionBoundary.render() as React.ReactElement);
  assert.match(html, /role="alert"/);
  assert.match(html, /Ocurrió un error inesperado/);
  assert.match(html, /actualización reciente de la app/i);
  assert.match(html, /Ir a Ruta/);
  assert.ok(html.includes(chunkState.errorId));
  assert.ok(!html.includes('secret_jwt'));
  assert.ok(!html.includes('eyJhbGciOiJIUzI1NiJ9'));

  // Clasificador y sanitizador de rutas sin PII/tokens
  assert.equal(classifyClientError(chunkErr), 'CHUNK_LOAD');
  assert.equal(classifyClientError(new TypeError('Cannot read properties of undefined')), 'TYPE_ERROR');
  assert.equal(classifyClientError(new RangeError('Invalid time zone')), 'RANGE_ERROR');
  assert.equal(
    sanitizeClientPathForTelemetry(
      '/portal/ruta/11111111-1111-4111-8111-111111111111?t=secret123&email=foo@bar.com#hash'
    ),
    '/portal/ruta/:uuid'
  );
});

test('POST /api/client-errors registra telemetría estructurada sin PII y rechaza payloads inválidos', () => {
  const loggedLines: string[] = [];
  const testLogger = createLogger({
    sink: { write: (line) => loggedLines.push(line) },
    base: { service: 'test' },
  });
  const handler = createClientErrorTelemetryHandler({ logger: testLogger });

  // Caso válido con ruta sucia -> debe enmascarar UUID y querystring
  const { res: okRes, state: okState } = createMockExpressRes();
  handler(
    {
      body: {
        errorId: 'ERR-MXGJ8U0Q-EGQY',
        category: 'CHUNK_LOAD',
        routePath: '/portal/precios/11111111-1111-4111-8111-111111111111?token=abc123',
        section: 'portal-precios',
        buildId: 'v3.4.3',
        chunkName: 'PromotoraRutaPortalView',
        online: true,
        isChunkError: true,
        viewportWidth: 390,
        ignoredExtraPii: 'maria@codizulca.com',
      },
      headers: {
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
      },
    } as unknown as Request,
    okRes
  );

  assert.equal(okState.statusCode, 204);
  assert.equal(okState.headers['cache-control'], 'no-store');
  assert.equal(loggedLines.length, 1);
  const parsedLog = JSON.parse(loggedLines[0]) as Record<string, unknown>;
  assert.equal(parsedLog.msg, 'client_ui_error_boundary');
  assert.equal(parsedLog.errorId, 'ERR-MXGJ8U0Q-EGQY');
  assert.equal(parsedLog.category, 'CHUNK_LOAD');
  assert.equal(parsedLog.routePath, '/portal/precios/:uuid');
  assert.equal(parsedLog.clientPlatform, 'iOS-Safari');
  assert.equal('ignoredExtraPii' in parsedLog, false);
  assert.ok(!loggedLines[0].includes('maria@codizulca.com'));
  assert.ok(!loggedLines[0].includes('abc123'));

  // Caso inválido -> 400
  const { res: badRes, state: badState } = createMockExpressRes();
  handler(
    {
      body: {
        errorId: 'NOT-AN-ERROR-ID',
        category: 'CHUNK_LOAD',
      },
      headers: {},
    } as unknown as Request,
    badRes
  );
  assert.equal(badState.statusCode, 400);
  assert.equal(
    sanitizeClientRoutePath('https://trade-marketing-qi6j.onrender.com/portal/asistencia?t=xyz#top'),
    '/portal/asistencia'
  );
  assert.equal(
    classifyUserAgentPlatform('Mozilla/5.0 (Linux; Android 13; SM-A546E; wv) AppleWebKit/537.36 Chrome/122.0'),
    'Android-WebView'
  );
});

test('sortAndDeduplicateRutas tolera filas Realtime con campos nulos o indefinidos sin lanzar TypeError', () => {
  const malformedRows = [
    null,
    undefined,
    {
      id: 'ruta-1',
      fecha: null,
      hora_inicio: undefined,
      cliente_nombre: undefined,
      estado_ruta: 'ASIGNADA',
      productos: null,
      producto_resumen: null,
    },
    {
      id: 'ruta-2',
      fecha: '2026-12-09',
      hora_inicio: '08:00',
      cliente_nombre: 'Fiorella Norte',
      estado_ruta: 'EN_CURSO',
      productos: ['Jamón Superior'],
      producto_resumen: 'Jamón Superior',
    },
  ] as unknown as RutaPromotoraRecord[];

  const sorted = sortAndDeduplicateRutas(malformedRows);
  assert.equal(sorted.length, 2);
  assert.equal(sorted[0].id, 'ruta-1');
  assert.deepEqual(sorted[0].productos, []);
  assert.equal(sorted[1].cliente_nombre, 'Fiorella Norte');
});

test('Normalizadores defensivos IA (Precios OCR y Escaneo Góndola) protegen .toFixed() y arreglos contra respuestas parciales', () => {
  const normalizedOcr = normalizePriceOcrResponseResult({
    marca_detectada: 'Asturias',
    monto_detectado: '4,25',
    moneda_detectada: 'usd',
    confianza: 'INVALIDA',
    etiquetas_detectadas: [
      null,
      { marca_detectada: 'Plumrose', monto_detectado: undefined, moneda_detectada: 'VES' },
      { marca_detectada: 'Asturias', monto_detectado: '3.90', moneda_detectada: 'USD', es_marca_propia: true },
    ],
  });
  assert.equal(normalizedOcr.monto_detectado, 4.25);
  assert.equal(normalizedOcr.moneda_detectada, 'USD');
  assert.equal(normalizedOcr.confianza, 'media');
  const tags = normalizedOcr.etiquetas_detectadas ?? [];
  assert.equal(tags.length, 2);
  assert.equal(tags[0].monto_detectado, null);
  assert.equal(tags[1].monto_detectado, 3.9);

  const normalizedShelf = normalizeShelfScanResponseResult({
    category_detected: '',
    our_facings: '6',
    competitor_facings: null,
    estimated_our_sq_meters: undefined,
    estimated_competitor_sq_meters: 'NaN',
    share_of_shelf_percent: undefined,
    positioning_score: '84',
    shelf_position: 'DESCONOCIDA',
    competitive_status: 'OTRO',
    action_items: null,
    detected_own_brands: 'not-an-array',
  });
  assert.equal(normalizedShelf.our_facings, 6);
  assert.equal(normalizedShelf.competitor_facings, 0);
  assert.equal(normalizedShelf.estimated_our_sq_meters.toFixed(2), '0.00');
  assert.equal(normalizedShelf.estimated_competitor_sq_meters.toFixed(2), '0.00');
  assert.equal(normalizedShelf.share_of_shelf_percent, 100);
  assert.equal(normalizedShelf.shelf_position, 'MIXTO');
  assert.equal(normalizedShelf.competitive_status, 'COMPETITIVO');
  assert.deepEqual(normalizedShelf.action_items, []);
  assert.deepEqual(normalizedShelf.detected_own_brands, []);
});

test('Smoke SSR defensivo de pestañas y selectores del Portal ante props parciales/edge-case', () => {
  const dirtyClients = [
    null,
    { id: 'c1', codigo: '001', nombre: 'MAKRO SAN DIEGO', zona: 'Valencia', region: 'Valencia' },
  ] as unknown as PortalClientOption[];
  const dirtyProducts = [
    undefined,
    { id: 'p1', codigo: '001496', nombre: 'MORTADELA ASTURIAS 900GR', categoria: 'MORTADELAS', presentacion: '900GR' },
  ] as unknown as PortalProductOption[];

  assert.equal(filterPortalProductsSmart(dirtyProducts, 'asturias').length, 1);

  const storeHtml = renderToStaticMarkup(
    <PortalStoreSelector value="" onChange={() => undefined} clients={dirtyClients} />
  );
  assert.match(storeHtml, /Punto de Venta/);

  const prodHtml = renderToStaticMarkup(
    <PortalProductSelector value="" onChange={() => undefined} products={dirtyProducts} />
  );
  assert.match(prodHtml, /Producto/);

  const preciosHtml = renderToStaticMarkup(
    <PortalPreciosTab
      context={SAMPLE_CONTEXT}
      clients={dirtyClients}
      products={dirtyProducts}
      activeStore=""
      onActiveStoreChange={() => undefined}
      onNotify={() => undefined}
    />
  );
  assert.match(preciosHtml, /portal-precios-tab/);
  assert.match(preciosHtml, /Sin conexión/);

  const merchHtml = renderToStaticMarkup(
    <PortalMerchandisingTab
      context={SAMPLE_CONTEXT}
      clients={dirtyClients}
      products={dirtyProducts}
      activeStore=""
      onActiveStoreChange={() => undefined}
      onNotify={() => undefined}
    />
  );
  assert.match(merchHtml, /portal-merchandising-tab/);

  const asistenciaHtml = renderToStaticMarkup(
    <PortalAsistenciaTab
      context={{ ...SAMPLE_CONTEXT, perfilAsistencia: 'eventual' as unknown as 'EVENTUAL' }}
      clients={dirtyClients}
      activeStore=""
      onActiveStoreChange={() => undefined}
      onNotify={() => undefined}
    />
  );
  assert.match(asistenciaHtml, /Jornada de Hoy/);

  const invHtml = renderToStaticMarkup(
    <PortalInventarioTab
      context={SAMPLE_CONTEXT}
      clients={dirtyClients}
      products={dirtyProducts}
      activeStore=""
      onActiveStoreChange={() => undefined}
      onNotify={() => undefined}
    />
  );
  assert.match(invHtml, /portal-inventario-tab/);

  const perfilHtml = renderToStaticMarkup(
    <PortalPerfilTab
      context={{ ...SAMPLE_CONTEXT, nombre: '' }}
      routes={[] as RutaPromotoraRecord[]}
      onGoToRuta={() => undefined}
      onSignOut={() => undefined}
    />
  );
  assert.match(perfilHtml, /portal-perfil-tab/);

  const rutaHtml = renderToStaticMarkup(
    <PortalRutaTab
      context={SAMPLE_CONTEXT}
      routes={[null] as unknown as RutaPromotoraRecord[]}
      isLoading={false}
      isRefreshing={false}
      isSuperAdminMode={false}
      onRefresh={() => undefined}
      onRouteUpdated={() => undefined}
      onStartRouteStep={() => undefined}
      onCompleteRouteStep={() => undefined}
      onOpenIncidencia={() => undefined}
      onJumpToModule={() => undefined}
      onNotify={() => undefined}
    />
  );
  assert.match(rutaHtml, /portal-ruta-tab/);

  const mockAuthProfile: VerifiedAuthProfile = {
    userId: SAMPLE_CONTEXT.authUserId,
    email: SAMPLE_CONTEXT.correo,
    displayName: SAMPLE_CONTEXT.nombre,
    appRole: 'promotora',
    iamRole: 'promotora',
    sucursal: 'ZULIA',
    canonicalSucursal: 'OCCIDENTE',
    assignedRegions: ['OCCIDENTE'],
    rawAppRole: 'promotora',
    legacyRole: 'promotora',
    staffId: SAMPLE_CONTEXT.promotoraId,
    isCoordinatorOrAdmin: false,
    canAccessTorreControl: false,
    mustChangePassword: false,
  };
  const portalShellHtml = renderToStaticMarkup(
    <PromotoraRutaPortalView initialProfile={mockAuthProfile} initialRoutes={[]} />
  );
  assert.match(portalShellHtml, /Codizulca/);
  assert.match(portalShellHtml, /portal-tab-precios/);
});

test('Utilidades de fecha Caracas proveen respaldo determinístico UTC-4 sin lanzar errores', () => {
  // 2026-12-09T19:40:10.874Z en Caracas (UTC-4) es 2026-12-09 15:40:10
  const instant = new Date('2026-12-09T19:40:10.874Z');
  const fallbackParts = extractCaracasWallClockPartsUtc4Fallback(instant);
  assert.equal(fallbackParts.ymd, '2026-12-09');
  assert.equal(fallbackParts.hour, 15);
  assert.equal(fallbackParts.minute, 40);
  assert.equal(fallbackParts.second, 10);

  assert.equal(getCaracasTodayYmd(instant), '2026-12-09');
  assert.match(formatServerTimestampCaracas(instant), /03:40|3:40/);
  const clock = getCaracasClockAndPunctuality(instant);
  assert.equal(clock.status, 'retardo');
  assert.ok(clock.formattedDate.length >= 8);
});

test('Supabase Realtime defensivo: tópicos únicos anti-colisión y captura segura de errores síncronos en iOS Safari', () => {
  const t1 = createUniqueRealtimeTopic('portal-ruta:user-1:staff-1');
  const t2 = createUniqueRealtimeTopic('portal-ruta:user-1:staff-1');
  assert.notEqual(t1, t2, 'Cada suscripción debe usar un tópico único para no reutilizar canales huérfanos');
  assert.ok(t1.startsWith('portal-ruta:user-1:staff-1:sub-'));

  let caughtRealtimeErr = false;
  const resultAfterSubscribe = runRealtimeSubscriptionSafely(
    () => {
      throw new Error(
        "cannot add 'postgres_changes' callbacks for 'realtime:portal-ruta:1' after 'subscribe()'."
      );
    },
    () => {
      caughtRealtimeErr = true;
    }
  );
  assert.equal(resultAfterSubscribe, null);
  assert.equal(caughtRealtimeErr, true);

  let caughtWsErr = false;
  const resultWs = runRealtimeSubscriptionSafely(
    () => {
      throw new Error('WebSocket not available: restricted iOS Safari tab');
    },
    () => {
      caughtWsErr = true;
    }
  );
  assert.equal(resultWs, null);
  assert.equal(caughtWsErr, true);

  // Limpieza segura aunque removeChannel lance o devuelva promesa rechazada
  assert.doesNotThrow(() =>
    safeRemoveSupabaseChannel(
      {
        removeChannel: () => {
          throw new Error('sync cleanup error');
        },
      },
      { topic: 'x' }
    )
  );
  assert.doesNotThrow(() =>
    safeRemoveSupabaseChannel(
      {
        removeChannel: () => Promise.reject(new Error('async timeout')),
      },
      { topic: 'x' }
    )
  );

  // Invariante estático: los 6 hooks Realtime deben usar tópicos únicos y suscripción segura
  const realtimeHookFiles = [
    'src/hooks/usePromotoraRutaRealtime.ts',
    'src/hooks/useCronogramaRealtimeSync.ts',
    'src/hooks/useSolicitudesContraloria.ts',
    'src/hooks/useDegustacionesNotifications.ts',
    'src/hooks/useMasterData.ts',
    'src/hooks/useMasterEntitiesSync.ts',
  ];
  for (const relPath of realtimeHookFiles) {
    const src = fs.readFileSync(path.resolve(relPath), 'utf8');
    assert.ok(
      src.includes('createUniqueRealtimeTopic(') &&
        src.includes('runRealtimeSubscriptionSafely(') &&
        src.includes('safeRemoveSupabaseChannel('),
      `${relPath} debe blindar todas sus suscripciones Realtime`
    );
  }
});

test('matchRutaPdvGeofence y PublicTokenPdvView toleran catálogos parciales, códigos numéricos y caché corrupta', async () => {
  const dirtyCatalog = [
    null,
    undefined,
    { id: 'cli-num', codigoCliente: 1496, nombreComercial: 'MAKRO SAN DIEGO', latitud: null, longitud: null, radioGeocercaM: 150 },
    { id: 'cli-name', codigoCliente: null, nombreComercial: 'Fiorella Norte', latitud: 10.6, longitud: -71.6, radioGeocercaM: 150 },
  ] as unknown as PortalPdvGeofenceRef[];

  assert.equal(
    matchRutaPdvGeofence({ cliente_codigo: '1496', cliente_nombre: 'Otro' }, dirtyCatalog)?.id,
    'cli-num'
  );
  assert.equal(
    matchRutaPdvGeofence(
      { cliente_codigo: null as unknown as string, cliente_nombre: 'fiorella norte' },
      dirtyCatalog
    )?.id,
    'cli-name'
  );
  assert.equal(matchRutaPdvGeofence(null, dirtyCatalog), null);
  assert.equal(matchRutaPdvGeofence({ cliente_codigo: '1', cliente_nombre: 'X' }, null), null);

  // PublicTokenPdvView SSR con payload parcial (arrays faltantes o filas nulas)
  const partialBootstrap = {
    sucursal: 'OCCIDENTE',
    tiendas: [null, { id: 't1', codigo_cliente: '001', nombre_comercial: 'FIORELLA NORTE', ciudad: 'Maracaibo', estado: 'Zulia', zona: null, ruta: null, latitud: null, longitud: null, radio_geocerca_m: 150 }],
    promotoras: undefined,
    degustacionesAutorizadas: null,
    productos: [undefined],
    serverTime: '2026-12-17T13:15:00Z',
    fromOfflineCache: true,
  } as unknown as PublicPdvBootstrapPayload;

  const publicPdvHtml = renderToStaticMarkup(
    <PublicTokenPdvView token="abcdefghijklmnopqrstuvwxyz123456" initialBootstrapForQa={partialBootstrap} />
  );
  assert.match(publicPdvHtml, /public-token-pdv-view/);
  assert.match(publicPdvHtml, /FIORELLA NORTE/);

  // obtenerDatosPdvPorToken normaliza caché offline corrupta sin romper arrays
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const token = 'abcdefghijklmnopqrstuvwxyz123456';
  try {
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) =>
          k.startsWith('codizulca.pdv_token_snapshot.')
            ? JSON.stringify({ sucursal: 'CENTRO', tiendas: null, promotoras: [null] })
            : null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
    };
    const fakeClient = {
      rpc: async () => {
        throw new TypeError('Load failed');
      },
    } as unknown as Parameters<typeof obtenerDatosPdvPorToken>[1] extends { clientOverride?: infer C }
      ? C
      : never;

    const recovered = await obtenerDatosPdvPorToken(token, { clientOverride: fakeClient });
    assert.equal(recovered.sucursal, 'CENTRO');
    assert.equal(recovered.fromOfflineCache, true);
    assert.deepEqual(recovered.tiendas, []);
    assert.deepEqual(recovered.promotoras, []);
    assert.deepEqual(recovered.degustacionesAutorizadas, []);
    assert.deepEqual(recovered.productos, []);
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
  }
});

test('Reloj Caracas resiste offsets extremos o corruptos sin lanzar Invalid Date en el primer render', () => {
  resetServerClockForTests();
  try {
    setServerClockOffsetForTests(1e20, true);
    const nowDate = getOfficialNowDate();
    assert.equal(Number.isNaN(nowDate.getTime()), false);
    const ymd = getCaracasWeekTodayYmd();
    assert.match(ymd, /^\d{4}-\d{2}-\d{2}$/);
  } finally {
    resetServerClockForTests();
  }
});

test('ErrorBoundary clasifica códigos sin PII, auto-recupera DOM_RECONCILE una sola vez y /api/client-errors los registra', () => {
  assert.equal(isChunkLoadErrorMessage(new SyntaxError("Unexpected token '<'")), true);
  assert.equal(
    isChunkLoadErrorMessage(new TypeError('FetchEvent.respondWith received an error')),
    true
  );

  const webkitDomErr = new Error('The object can not be found here.');
  webkitDomErr.name = 'NotFoundError';
  assert.equal(isDomReconcileError(webkitDomErr), true);
  assert.equal(classifyClientErrorCode(webkitDomErr), 'DOM_RECONCILE');
  assert.equal(
    classifyClientErrorCode(
      new Error("cannot add 'postgres_changes' callbacks for 'realtime:x' after 'subscribe()'.")
    ),
    'REALTIME_SUBSCRIBE'
  );
  assert.equal(
    extractComponentHintFromStack(
      '\n    at ErrorBoundary\n    at Suspense\n    at PromotoraRutaPortalView (https://app.example/assets/index.js:1:2)\n'
    ),
    'PromotoraRutaPortalView'
  );

  // Auto-recuperación única de DOM_RECONCILE sin bucle infinito
  const boundary = new ErrorBoundary({
    children: React.createElement('div', null, 'OK'),
    sectionId: 'global',
  });
  let stateTransitions = 0;
  boundary.state = ErrorBoundary.getDerivedStateFromError(webkitDomErr);
  boundary.setState = ((updater: unknown) => {
    stateTransitions += 1;
    const next =
      typeof updater === 'function'
        ? (updater as (prev: typeof boundary.state) => Partial<typeof boundary.state>)(boundary.state)
        : (updater as Partial<typeof boundary.state>);
    boundary.state = { ...boundary.state, ...next };
  }) as typeof boundary.setState;

  const origConsoleError = console.error;
  console.error = () => undefined;
  try {
    // 1er fallo DOM_RECONCILE -> se auto-recupera y limpia hasError
    boundary.componentDidCatch(webkitDomErr, { componentStack: '\n    at PromotoraRutaPortalView' });
    assert.equal(boundary.state.hasError, false);
    assert.equal(boundary.state.remountKey, 1);
    assert.equal(stateTransitions, 1);

    // 2do fallo DOM_RECONCILE consecutivo -> permanece en fallback UI (cero bucle)
    boundary.state = { ...boundary.state, ...ErrorBoundary.getDerivedStateFromError(webkitDomErr) };
    boundary.componentDidCatch(webkitDomErr, { componentStack: '\n    at PromotoraRutaPortalView' });
    assert.equal(boundary.state.hasError, true);
  } finally {
    console.error = origConsoleError;
  }

  // Endpoint /api/client-errors acepta campos simbólicos nuevos y filtra caracteres inválidos
  const loggedLines: string[] = [];
  const handler = createClientErrorTelemetryHandler({
    logger: createLogger({ sink: { write: (line) => loggedLines.push(line) } }),
  });
  const { res, state } = createMockExpressRes();
  handler(
    {
      body: {
        errorId: 'ERR-MXRL0I21-LK6G',
        category: 'RENDER_ERROR',
        errorCode: 'DOM_RECONCILE',
        errorName: 'NotFoundError',
        componentHint: 'PromotoraRutaPortalView',
        autoRecovered: true,
        routePath: '/portal',
        section: 'global',
        buildId: '20261217T020701Z-9dc795e',
      },
      headers: {
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
      },
    } as unknown as Request,
    res
  );
  assert.equal(state.statusCode, 204);
  const parsedLog = JSON.parse(loggedLines[0]) as Record<string, unknown>;
  assert.equal(parsedLog.errorCode, 'DOM_RECONCILE');
  assert.equal(parsedLog.errorName, 'NotFoundError');
  assert.equal(parsedLog.componentHint, 'PromotoraRutaPortalView');
  assert.equal(parsedLog.autoRecovered, true);
});

test('iOS Safari / WebView restringido: navigateTo, sessionCacheHygiene y pestañas con props indefinidas no lanzan', async () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  try {
    const restrictedWindow = {
      location: { pathname: '/portal/ruta' },
      history: {
        pushState() {
          throw new Error('SecurityError: History API blocked');
        },
        replaceState() {
          throw new Error('SecurityError: History API blocked');
        },
      },
      dispatchEvent() {
        return true;
      },
      get localStorage() {
        throw new Error('SecurityError: localStorage blocked');
      },
      get sessionStorage() {
        throw new Error('SecurityError: sessionStorage blocked');
      },
    };
    (globalThis as Record<string, unknown>).window = restrictedWindow;

    assert.doesNotThrow(() => navigateTo('/portal/asistencia'));
    assert.deepEqual(sanitizeLegacyRegionalStorage(), { removedKeys: [] });
    const purgeReport = await purgeAllSessionCaches({ reason: 'sign_out', indexedDbImpl: null });
    assert.equal(purgeReport.sessionStorageCleared, false);
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
  }

  // Smoke SSR con props undefined en Encuestas, Inventario y Perfil
  const encHtml = renderToStaticMarkup(
    <PortalEncuestasTab
      context={SAMPLE_CONTEXT}
      clients={undefined as unknown as PortalClientOption[]}
      products={undefined as unknown as PortalProductOption[]}
      activeStore={undefined as unknown as string}
      onActiveStoreChange={() => undefined}
      onNotify={() => undefined}
    />
  );
  assert.match(encHtml, /portal-encuestas-tab/);

  const invHtml = renderToStaticMarkup(
    <PortalInventarioTab
      context={SAMPLE_CONTEXT}
      clients={undefined as unknown as PortalClientOption[]}
      products={undefined as unknown as PortalProductOption[]}
      activeStore={undefined as unknown as string}
      onActiveStoreChange={() => undefined}
      onNotify={() => undefined}
    />
  );
  assert.match(invHtml, /portal-inventario-tab/);

  const perfilHtml = renderToStaticMarkup(
    <PortalPerfilTab
      context={SAMPLE_CONTEXT}
      routes={undefined as unknown as RutaPromotoraRecord[]}
      onGoToRuta={() => undefined}
      onSignOut={() => undefined}
    />
  );
  assert.match(perfilHtml, /portal-perfil-tab/);
});

test('Multisede Occidente y Centro en App de Promotoras: resolución de perfil, alcance territorial, SSR y sesión reanudada', () => {
  const centroPromotoraProfile: VerifiedAuthProfile = {
    userId: '33333333-3333-4333-8333-333333333333',
    email: 'promotora.centro@codizulca.com',
    displayName: 'Yulimar Centro',
    appRole: 'promotora',
    iamRole: 'promotora',
    sucursal: null,
    canonicalSucursal: 'CENTRO',
    regionId: null,
    regionLabel: 'Centro',
    assignedRegions: ['CENTRO'],
    rawAppRole: 'promotora',
    legacyRole: 'promotora',
    staffId: '44444444-4444-4444-8444-444444444444',
    isCoordinatorOrAdmin: false,
    canAccessTorreControl: false,
    mustChangePassword: false,
  };

  const occidentePromotoraProfile: VerifiedAuthProfile = {
    ...centroPromotoraProfile,
    userId: '55555555-5555-4555-8555-555555555555',
    email: 'promotora.occidente@codizulca.com',
    displayName: 'Camila Occidente',
    sucursal: 'ZULIA',
    canonicalSucursal: 'OCCIDENTE',
    regionLabel: 'Occidente',
    assignedRegions: ['OCCIDENTE'],
    staffId: '66666666-6666-4666-8666-666666666666',
  };

  const unassignedPromotoraProfile: VerifiedAuthProfile = {
    ...centroPromotoraProfile,
    sucursal: null,
    canonicalSucursal: null,
    regionId: null,
    regionLabel: null,
    assignedRegions: [],
  };

  // 1. Alcance territorial: Centro y Occidente habilitadas; sin región sigue fail-closed
  assert.equal(hasAssignedRegionalScope(centroPromotoraProfile), true);
  assert.equal(hasAssignedRegionalScope(occidentePromotoraProfile), true);
  assert.equal(hasAssignedRegionalScope(unassignedPromotoraProfile), false);

  // 2. Fallback de contexto: Centro JAMÁS cae por error en Occidente
  const centroCtx = buildFallbackPromotoraContext(centroPromotoraProfile);
  assert.equal(centroCtx.region, 'Valencia');
  assert.equal(toCanonicalMultisedeSucursal(centroCtx.sucursal, centroCtx.region), 'CENTRO');

  const occidenteCtx = buildFallbackPromotoraContext(occidentePromotoraProfile);
  assert.equal(occidenteCtx.region, 'Occidente');
  assert.equal(toCanonicalMultisedeSucursal(occidenteCtx.sucursal, occidenteCtx.region), 'OCCIDENTE');

  // 3. Renderizado SSR estable para ambas sedes (Centro y Occidente)
  const centroHtml = renderToStaticMarkup(
    <PromotoraRutaPortalView initialProfile={centroPromotoraProfile} initialRoutes={[]} />
  );
  assert.match(centroHtml, /Yulimar Centro/);
  assert.match(centroHtml, /Valencia/);
  assert.match(centroHtml, /portal-tab-asistencia/);

  const occidenteHtml = renderToStaticMarkup(
    <PromotoraRutaPortalView initialProfile={occidentePromotoraProfile} initialRoutes={[]} />
  );
  assert.match(occidenteHtml, /Camila Occidente/);
  assert.match(occidenteHtml, /Occidente/);
  assert.match(occidenteHtml, /portal-tab-asistencia/);

  // 4. Invariante estático: soporte dual correo/email y sincronización x-sucursal-activa en sesión reanudada
  const authSrc = fs.readFileSync(path.resolve('src/services/authService.ts'), 'utf8');
  assert.ok(
    authSrc.includes(".ilike('correo', normalizedEmail)") &&
      authSrc.includes(".ilike('email', normalizedEmail)"),
    'authService debe buscar promotoras tanto en columna correo como en email'
  );
  const portalSrc = fs.readFileSync(
    path.resolve('src/components/portal/PromotoraRutaPortalView.tsx'),
    'utf8'
  );
  assert.ok(
    portalSrc.includes('setActiveClientSucursalHeader(') &&
      portalSrc.includes('normalizeCanonicalSucursal('),
    'PromotoraRutaPortalView debe sincronizar x-sucursal-activa y normalizar sucursales Centro/Occidente'
  );
});
