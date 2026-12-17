import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import type { Request, Response } from 'express';
import { runStaticCertification } from '../scripts/certifySchemaProduction';
import { MOCK_PUBLIC_ANON_KEY } from './antigravity_audit/localMockInfra';
import { createFdvPlanificadorProxyHandlers } from '../src/server/fdvPlanificadorProxyHandler';
import { mergeSupabaseAndRenderDegustacionRows } from '../src/services/fdvDegustacionesAdapter';
import type { RawSupabaseSurvey } from '../src/services/supabaseModule1';
import {
  buildBatchFillPlan,
  classifyVisitsForLogicalCancel,
  mergeMasterStoresWithFallback,
  resolveMatrixRoutingFromRegion,
} from '../src/services/scheduleMatrixService';
import { sortAndDeduplicateRutas } from '../src/services/promotoraRutaPortalService';
import {
  canAccessModule,
  canAccessPromotoraPortal,
  hasAssignedRegionalScope,
} from '../src/utils/permissions';
import {
  inferCanonicalSucursalFromText,
  normalizeCanonicalSucursal,
} from '../src/utils/regionalSyncClassifier';
import {
  evaluateIncidenciaSlaStatus,
  fetchPopIncidenciasBundle,
} from '../src/services/popIncidenciasService';
import {
  CONTRALORIA_CERTIFICADOS_COLUMNS,
  fetchContraloriaFinancialBundle,
  resolveContraloriaSucursalFilterValues,
  upsertCampanaTrade,
  upsertPresupuestoTrade,
  upsertTarifarioCostoTrade,
} from '../src/services/contraloriaFinancialService';
import {
  buildDeterministicInvoiceStoragePath,
  CONTRALORIA_FACTURAS_BUCKET_ID,
} from '../src/server/fiscalReceiptFileValidator';
import {
  createContraloriaInvoicesHandlers,
  type ContraloriaInvoiceDbRow,
  type ContraloriaInvoicesGateway,
} from '../src/server/contraloriaInvoicesHandler';
import {
  computeAuditIntegrityHash,
  fetchAuditLogsPage,
  fetchDiscrepancyAlertsPage,
} from '../src/services/auditAndAlertsService';
import type { ScheduledVisit, Store, User } from '../src/types';
import type { RutaPromotoraRecord } from '../src/types/degustacionesPipeline';

const ROOT_DIR = process.cwd();
const MIGRATIONS_DIR = path.join(ROOT_DIR, 'supabase', 'migrations');
const HARDENING_MIGRATION = '20261217000100_hardening_contraloria_multisede_e_indices.sql';

const VALID_PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
const UUID_REGION_OCC = '11111111-1111-4111-8111-111111111101';
const UUID_REGION_CEN = '22222222-2222-4222-8222-222222222202';

function computePercentiles(samplesMs: number[]): { p50: number; p95: number; max: number } {
  if (samplesMs.length === 0) return { p50: 0, p95: 0, max: 0 };
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const pick = (p: number) =>
    Number(sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1))]!.toFixed(2));
  return {
    p50: pick(50),
    p95: pick(95),
    max: Number(sorted[sorted.length - 1]!.toFixed(2)),
  };
}

function createMockExpressRes() {
  let statusCode = 200;
  let body: any = null;
  const headers: Record<string, string> = {};
  const res = {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = String(value);
      return this;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;
  return { res, getStatus: () => statusCode, getBody: () => body, getHeaders: () => headers };
}

interface RecordedReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

async function startMockHttpServer(
  handler: (req: RecordedReq, res: http.ServerResponse) => void
): Promise<{
  baseUrl: string;
  requests: RecordedReq[];
  close: () => Promise<void>;
}> {
  const requests: RecordedReq[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: unknown = null;
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
      }
      const rec: RecordedReq = {
        method: req.method || 'GET',
        url: req.url || '/',
        headers: req.headers,
        body: parsed,
      };
      requests.push(rec);
      handler(rec, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>
): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...(extraHeaders || {}) });
  res.end(JSON.stringify(payload));
}

// ============================================================================
// MÓDULO 1 — ESTRÉS FDV <-> DEGUSTACIONES (OCCIDENTE + CENTRO CONCURRENTE)
// ============================================================================
test('Estrés Módulo 1 (Promotoras y FDV): 60 lecturas + 40 actualizaciones concurrentes OCCIDENTE/CENTRO con 100% aislamiento y protocolo Origin sin Authorization', async () => {
  const occItems = Array.from({ length: 100 }, (_, i) => ({
    id: `DEG-OCC-${String(i + 1).padStart(3, '0')}`,
    sucursal: 'OCCIDENTE',
    region: 'Occidente',
    clienteNombre: `FIORELLA MARACAIBO ${i + 1}`,
    vendedorNombre: `VENDEDOR OCC ${(i % 15) + 1}`,
    ruta: `RUTA ZULIA ${(i % 10) + 1} (OCCIDENTE)`,
    fecha: '2026-12-20',
    turno: i % 2 === 0 ? 'MAÑANA' : 'TARDE',
    productos: ['MORTADELA', 'ESPALDA'],
    estado: 'SOLICITADA',
    personasEstimadas: 150,
  }));
  const cenItems = Array.from({ length: 100 }, (_, i) => ({
    id: `DEG-CEN-${String(i + 1).padStart(3, '0')}`,
    sucursal: 'CENTRO',
    region: 'Centro',
    clienteNombre: `MAKRO SAN DIEGO ${i + 1}`,
    vendedorNombre: `VENDEDOR CEN ${(i % 15) + 1}`,
    ruta: `VALENCIA CARABOBO ${(i % 10) + 1} (CENTRO)`,
    fecha: '2026-12-20',
    turno: i % 2 === 0 ? 'MAÑANA' : 'TARDE',
    productos: ['ESPALDA', 'PAVO'],
    estado: 'SOLICITADA',
    personasEstimadas: 180,
  }));

  let unauthorizedAuthHeaderHits = 0;
  let missingOriginHits = 0;
  const mockFdv = await startMockHttpServer((req, res) => {
    if (req.headers.authorization) unauthorizedAuthHeaderHits += 1;
    if (req.headers.origin !== 'https://trade-marketing-qi6j.onrender.com') missingOriginHits += 1;

    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/degustaciones') {
      const suc = (u.searchParams.get('sucursal') || '').toUpperCase();
      const rows = suc === 'CENTRO' ? cenItems : suc === 'OCCIDENTE' ? occItems : [...occItems, ...cenItems];
      return sendJson(res, 200, { success: true, count: rows.length, data: rows });
    }
    if (req.method === 'PUT' && u.pathname.startsWith('/api/degustaciones/')) {
      const id = decodeURIComponent(u.pathname.replace('/api/degustaciones/', ''));
      return sendJson(res, 200, {
        success: true,
        data: { id, ...(req.body as Record<string, unknown>) },
      });
    }
    return sendJson(res, 404, { error: 'Not found' });
  });

  try {
    const handlers = createFdvPlanificadorProxyHandlers({
      endpointUrl: `${mockFdv.baseUrl}/api/degustaciones`,
      bridgeOrigin: 'https://trade-marketing-qi6j.onrender.com',
    });

    // 60 GETs concurrentes (30 OCCIDENTE + 30 CENTRO)
    const getLatencies: number[] = [];
    const getTasks = Array.from({ length: 60 }, (_, idx) => async () => {
      const isCentro = idx % 2 === 0;
      const sucursal = isCentro ? 'CENTRO' : 'OCCIDENTE';
      const t0 = performance.now();
      const mockRes = createMockExpressRes();
      await handlers.handleListPlanificadorDegustaciones(
        {
          query: { sucursal },
          authUser: {
            id: `u-${idx}`,
            email: isCentro ? 'maria01@codizulca.com' : 'grecia01@codizulca.com',
            appRole: 'coordinacion',
            sucursal: isCentro ? 'CENTRO' : 'ZULIA',
          },
        } as unknown as Request,
        mockRes.res
      );
      getLatencies.push(performance.now() - t0);
      assert.equal(mockRes.getStatus(), 200);
      const data = mockRes.getBody().data as Array<{ sucursal: string }>;
      assert.equal(data.length, 100);
      assert.ok(
        data.every((r) => r.sucursal === sucursal),
        `Cruce de sede detectado en GET ${sucursal}`
      );
    });
    await Promise.all(getTasks.map((fn) => fn()));

    // 40 PUTs concurrentes (20 OCCIDENTE + 20 CENTRO)
    const putLatencies: number[] = [];
    const putTasks = Array.from({ length: 40 }, (_, idx) => async () => {
      const isCentro = idx % 2 === 0;
      const id = isCentro ? `DEG-CEN-${String(idx + 1).padStart(3, '0')}` : `DEG-OCC-${String(idx + 1).padStart(3, '0')}`;
      const t0 = performance.now();
      const mockRes = createMockExpressRes();
      await handlers.handleSyncPlanificadorDecision(
        {
          params: { id },
          body: { estado: 'APROBADA', sucursal: isCentro ? 'CENTRO' : 'OCCIDENTE' },
          authUser: {
            id: `u-put-${idx}`,
            email: isCentro ? 'maria01@codizulca.com' : 'grecia01@codizulca.com',
            appRole: 'coordinacion',
            sucursal: isCentro ? 'CENTRO' : 'ZULIA',
          },
        } as unknown as Request,
        mockRes.res
      );
      putLatencies.push(performance.now() - t0);
      assert.equal(mockRes.getStatus(), 200);
      assert.equal(mockRes.getBody().ok, true);
    });
    await Promise.all(putTasks.map((fn) => fn()));

    // Fusión de 200 filas mixtas preservando sucursal sin contaminar ruta Centro con Maracaibo
    const renderRows: RawSupabaseSurvey[] = [...occItems, ...cenItems].map((it) => ({
      id: `fdv-render:${it.id}`,
      type: 'Degustacion',
      date: it.fecha,
      store: it.clienteNombre,
      promoter: 'Por Asignar Trade',
      product: it.productos.join(', '),
      sucursal: it.sucursal,
      region: it.region,
      comments: JSON.stringify({
        degustacionId: it.id,
        sucursal: it.sucursal,
        region: it.region,
        vendedor: it.vendedorNombre,
        ruta: it.ruta,
        estado: it.estado,
      }),
    }));
    const merged = mergeSupabaseAndRenderDegustacionRows([], renderRows);
    assert.equal(merged.mergedRows.length, 200);
    assert.equal(merged.mergedRows.filter((r) => r.sucursal === 'CENTRO').length, 100);
    assert.equal(merged.mergedRows.filter((r) => r.sucursal === 'OCCIDENTE').length, 100);

    assert.equal(unauthorizedAuthHeaderHits, 0, 'Nunca debe enviar Authorization al puente FDV');
    assert.equal(missingOriginHits, 0, 'Siempre debe enviar Origin oficial de Trade Marketing');

    const getP = computePercentiles(getLatencies);
    const putP = computePercentiles(putLatencies);
    assert.ok(getP.p95 < 2500 && putP.p95 < 2500);
  } finally {
    await mockFdv.close();
  }
});

// ============================================================================
// MÓDULO 2 — ESTRÉS CRONOGRAMA Y MATRIZ DE PRODUCTOS (120 ACTIVACIONES)
// ============================================================================
test('Estrés Módulo 2 (Cronograma y Matriz): 120 activaciones multi-producto CENTRO/OCCIDENTE con cero colisiones y protección histórica', () => {
  const stores: Store[] = [
    ...Array.from({ length: 30 }, (_, i) => ({
      id: `st-cen-${i + 1}`,
      name: `MAKRO VALENCIA ${i + 1}`,
      clientCode: `CEN-${1000 + i}`,
      address: 'San Diego, Carabobo',
      zone: 'Carabobo / Centro',
      city: 'Valencia',
      latitude: 10.22,
      longitude: -67.96,
      geofenceRadiusMeters: 250,
      sellerName: `Vendedor Centro ${(i % 10) + 1}`,
      channel: 'Supermercado' as const,
    })),
    ...Array.from({ length: 30 }, (_, i) => ({
      id: `st-occ-${i + 1}`,
      name: `FIORELLA MARACAIBO ${i + 1}`,
      clientCode: `OCC-${2000 + i}`,
      address: 'Av. Bella Vista, Maracaibo',
      zone: 'Maracaibo / Zulia',
      city: 'Maracaibo',
      latitude: 10.65,
      longitude: -71.61,
      geofenceRadiusMeters: 250,
      sellerName: `Vendedor Occidente ${(i % 10) + 1}`,
      channel: 'Supermercado' as const,
    })),
  ];

  const users: User[] = Array.from({ length: 20 }, (_, i) => ({
    id: `33333333-3333-4333-8333-${String(i + 1).padStart(12, '0')}`,
    name: `Promotora ${i + 1}`,
    email: `promotora${i + 1}@codizulca.com`,
    role: 'promotora',
    assignedZone: i < 10 ? 'Valencia / Centro' : 'Maracaibo / Occidente',
  }));

  const t0 = performance.now();
  // Lote 1: 60 tiendas con Mortadela Asturias
  const plan1 = buildBatchFillPlan({
    existingVisits: [],
    stores,
    users,
    storeIds: stores.map((s) => s.id),
    product: 'Mortadela Asturias',
    quantityInput: '5',
    quantityUnit: 'KG',
    shift: 'MAÑANA',
    dayLabel: 'Jueves',
    date: '2026-12-24',
  });
  assert.equal(plan1.countCreated, 60);
  assert.equal(plan1.affectedVisits.length, 60);

  // Lote 2: mismas 60 tiendas, misma fecha y turno pero producto distinto (Espalda) -> 60 filas nuevas sin sobrescribir las 60 anteriores
  const plan2 = buildBatchFillPlan({
    existingVisits: plan1.nextVisits,
    stores,
    users,
    storeIds: stores.map((s) => s.id),
    product: 'Espalda Asturias',
    quantityInput: '3',
    quantityUnit: 'UNIDAD',
    shift: 'MAÑANA',
    dayLabel: 'Jueves',
    date: '2026-12-24',
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(plan2.countCreated, 60);
  assert.equal(plan2.nextVisits.length, 120);
  assert.ok(elapsedMs < 1000, `Planificación de 120 activaciones tardó demasiado: ${elapsedMs}ms`);

  // Enrutamiento determinista Centro vs Occidente
  assert.equal(resolveMatrixRoutingFromRegion('Centro', 'CENTRO').region, 'Centro');
  assert.equal(resolveMatrixRoutingFromRegion('Occidente', 'ZULIA').region, 'Occidente');

  // Protección histórica en cancelación lógica por lote
  const mixedVisits: ScheduledVisit[] = plan2.nextVisits.map((v, idx) => ({
    ...v,
    cronogramaId: `44444444-4444-4444-8444-${String(idx + 1).padStart(12, '0')}`,
    status: idx < 40 ? 'COMPLETADA' : 'PENDIENTE',
    enHistorial: idx < 40,
  }));
  const classified = classifyVisitsForLogicalCancel(
    mixedVisits,
    mixedVisits.map((v) => v.id)
  );
  assert.equal(classified.preservedHistoricalIds.length, 40);
  assert.equal(classified.cancelableCronogramaIds.length, 80);
});

// ============================================================================
// MÓDULO PORTAL DE PROMOTORAS — ESTRÉS DE DEDUPLICACIÓN Y RBAC
// ============================================================================
test('Estrés Portal de Promotoras (/portal): 240 rutas con reasignaciones duplicadas y verificación RBAC/alcance regional', () => {
  const rawRoutes: RutaPromotoraRecord[] = [];
  for (let i = 0; i < 100; i += 1) {
    const cronId = `55555555-5555-4555-8555-${String(i + 1).padStart(12, '0')}`;
    const isCentro = i % 2 === 0;
    rawRoutes.push({
      id: `old-route-${i}`,
      cronograma_id: cronId,
      promotora_id: `prom-${(i % 10) + 1}`,
      promotora_nombre: `Promotora ${(i % 10) + 1}`,
      promotora_email: `prom${(i % 10) + 1}@codizulca.com`,
      cliente_nombre: isCentro ? `MAKRO NAGUANAGUA ${i}` : `FIORELLA ZULIA ${i}`,
      fecha: `2026-12-${String(18 + (i % 7)).padStart(2, '0')}`,
      hora_inicio: i % 2 === 0 ? '09:00' : '14:00',
      turno: i % 2 === 0 ? 'Mañana' : 'Tarde',
      producto_resumen: 'Mortadela Asturias',
      productos: ['Mortadela Asturias'],
      estado_ruta: 'ASIGNADA',
    } as unknown as RutaPromotoraRecord);
    // Reasignación posterior para mismo cronograma_id
    rawRoutes.push({
      id: `new-route-${i}`,
      cronograma_id: cronId,
      promotora_id: `prom-${(i % 10) + 1}`,
      promotora_nombre: `Promotora ${(i % 10) + 1}`,
      promotora_email: `prom${(i % 10) + 1}@codizulca.com`,
      cliente_nombre: isCentro ? `MAKRO NAGUANAGUA ${i}` : `FIORELLA ZULIA ${i}`,
      fecha: `2026-12-${String(18 + (i % 7)).padStart(2, '0')}`,
      hora_inicio: i % 2 === 0 ? '09:00' : '14:00',
      turno: i % 2 === 0 ? 'Mañana' : 'Tarde',
      producto_resumen: 'Mortadela Asturias',
      productos: ['Mortadela Asturias'],
      estado_ruta: 'EN_CURSO',
    } as unknown as RutaPromotoraRecord);
  }
  // 40 rutas CANCELADA que deben excluirse
  for (let i = 0; i < 40; i += 1) {
    rawRoutes.push({
      id: `cancel-${i}`,
      cronograma_id: `cancel-cron-${i}`,
      cliente_nombre: `CANCELADA ${i}`,
      fecha: '2026-12-20',
      hora_inicio: '09:00',
      turno: 'Mañana',
      producto_resumen: 'Espalda',
      productos: ['Espalda'],
      estado_ruta: 'CANCELADA',
    } as unknown as RutaPromotoraRecord);
  }

  const t0 = performance.now();
  const deduped = sortAndDeduplicateRutas(rawRoutes);
  const elapsedMs = performance.now() - t0;
  assert.equal(deduped.length, 100);
  assert.ok(deduped.every((r) => r.id.startsWith('new-route-') && r.estado_ruta === 'EN_CURSO'));
  assert.ok(elapsedMs < 250);

  // Permisos Portal y alcance territorial fail-closed
  assert.equal(
    canAccessPromotoraPortal({ iamRole: 'promotora', appRole: 'promotora', staffId: 'staff-centro-1' }),
    true
  );
  assert.equal(
    canAccessPromotoraPortal({ iamRole: 'contraloria', appRole: 'contraloria', staffId: null }),
    false
  );
  assert.equal(
    hasAssignedRegionalScope({ iamRole: 'coordinacion', sucursal: null, canonicalSucursal: null, regionId: null }),
    false,
    'Coordinador sin región asignada debe fallar cerrado'
  );
  assert.equal(
    hasAssignedRegionalScope({ iamRole: 'contraloria', sucursal: 'GLOBAL', canonicalSucursal: null, regionId: null }),
    true
  );
  assert.equal(
    hasAssignedRegionalScope({ iamRole: 'contraloria', sucursal: 'CENTRO', canonicalSucursal: 'CENTRO', regionId: null }),
    true
  );
});

// ============================================================================
// MÓDULO DATA MAESTRA — ESTRÉS DE CLASIFICACIÓN Y FUSIÓN (500 PDVs)
// ============================================================================
test('Estrés Data Maestra: clasificación determinista y deduplicación de 500 PDVs CENTRO vs OCCIDENTE', () => {
  const centroSamples = [
    'Makro San Diego Carabobo',
    'Makro Naguanagua Valencia',
    'Makro El Samán Maracay Aragua',
    'Makro La Urbina Caracas Miranda',
    'Supermercado Fin de Siglo San Diego',
    'Central Madeirense Guacara',
    'Excelsior Gama Turmero Aragua',
  ];
  const occidenteSamples = [
    'Makro Maracaibo La Limpia Zulia',
    'Fiorella Supermarket Bella Vista Maracaibo',
    'Supermercado Enne San Francisco Zulia',
    'Makro Cabimas Costa Oriental',
    'Hipermercado Punto Fijo Falcón',
    'Supermercado Barquisimeto Lara',
    'Automercado Ciudad Ojeda Lagunillas',
  ];

  const masterStores: Store[] = [];
  const fallbackStores: Store[] = [];
  for (let i = 0; i < 250; i += 1) {
    const cLabel = centroSamples[i % centroSamples.length]!;
    const oLabel = occidenteSamples[i % occidenteSamples.length]!;
    assert.equal(inferCanonicalSucursalFromText(cLabel), 'CENTRO');
    assert.equal(inferCanonicalSucursalFromText(oLabel), 'OCCIDENTE');
    masterStores.push({
      id: `m-c-${i}`,
      name: `${cLabel} #${i}`,
      clientCode: `C-${i}`,
      address: cLabel,
      zone: 'CENTRO',
      city: 'Valencia',
      latitude: 10.2,
      longitude: -68.0,
      geofenceRadiusMeters: 250,
      sellerName: 'Vendedor Centro',
      channel: 'Supermercado',
    });
    masterStores.push({
      id: `m-o-${i}`,
      name: `${oLabel} #${i}`,
      clientCode: `O-${i}`,
      address: oLabel,
      zone: 'OCCIDENTE',
      city: 'Maracaibo',
      latitude: 10.65,
      longitude: -71.6,
      geofenceRadiusMeters: 250,
      sellerName: 'Vendedor Occidente',
      channel: 'Supermercado',
    });
    // Duplicados en fallback que deben ser absorbidos sin crear duplicados
    fallbackStores.push({
      ...masterStores[masterStores.length - 1]!,
      id: `fb-dup-${i}`,
    });
  }

  const t0 = performance.now();
  const merged = mergeMasterStoresWithFallback(masterStores, fallbackStores);
  const elapsedMs = performance.now() - t0;
  assert.equal(merged.length, 500);
  assert.ok(elapsedMs < 300);
});

// ============================================================================
// MÓDULO POP E INCIDENCIAS — ESTRÉS MULTISEDE Y PROYECCIÓN DE COLUMNAS
// ============================================================================
test('Estrés Módulo POP e Incidencias: 40 cargas concurrentes CENTRO/OCCIDENTE sin select(*) y evaluación SLA de 200 incidencias', async () => {
  const seenSelectStars: string[] = [];
  const mockDb = await startMockHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const sel = u.searchParams.get('select') || '';
    if (sel === '*') seenSelectStars.push(u.pathname);

    const sucParam = u.searchParams.get('sucursal') || '';
    const isCentro = sucParam.includes('CENTRO');
    const branch = isCentro ? 'CENTRO' : 'OCCIDENTE';

    if (u.pathname.endsWith('/material_pop_inventario')) {
      return sendJson(res, 200, [
        {
          id: `pop-${branch}-1`,
          sku: `POP-${branch}-001`,
          nombre: `Exhibidor ${branch}`,
          categoria: 'EXHIBIDOR',
          marca: 'ASTURIAS',
          unidad: 'UND',
          stock_disponible: 12,
          stock_minimo: 5,
          activo: true,
          sucursal: branch,
          updated_at: '2026-12-17T10:00:00Z',
        },
      ]);
    }
    if (u.pathname.endsWith('/material_pop_entregas')) {
      return sendJson(res, 200, [
        {
          id: `mov-${branch}-1`,
          material_id: `pop-${branch}-1`,
          pdv_nombre: `PDV ${branch}`,
          responsable_nombre: 'Trade Ops',
          tipo_movimiento: 'ENTREGA_PDV',
          cantidad: 2,
          fecha_movimiento: '2026-12-17',
          observaciones: '',
          sucursal: branch,
          created_at: '2026-12-17T10:00:00Z',
        },
      ]);
    }
    if (u.pathname.endsWith('/incidencias_pdv')) {
      return sendJson(res, 200, [
        {
          id: `inc-${branch}-1`,
          codigo_incidencia: `INC-${branch}-01`,
          pdv_nombre: `PDV ${branch}`,
          reportado_por_uid: 'u1',
          reportado_por_nombre: 'Promotora',
          responsable_nombre: 'Coordinación',
          tipo_incidencia: 'QUIEBRE_STOCK',
          severidad: 'ALTA',
          descripcion: 'Stock bajo en góndola',
          estado: 'ABIERTA',
          sla_horas: 12,
          sla_vence_en: '2026-12-18T12:00:00Z',
          resuelta_en: null,
          notas_resolucion: '',
          sucursal: branch,
          created_at: '2026-12-17T10:00:00Z',
        },
      ]);
    }
    if (u.pathname.endsWith('/alertas_geocerca_auditoria')) {
      return sendJson(res, 200, []);
    }
    return sendJson(res, 200, []);
  });

  try {
    const client = createClient(mockDb.baseUrl, MOCK_PUBLIC_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const latencies: number[] = [];
    await Promise.all(
      Array.from({ length: 40 }, (_, idx) => async () => {
        const branch = idx % 2 === 0 ? 'CENTRO' : 'OCCIDENTE';
        const t0 = performance.now();
        const bundle = await fetchPopIncidenciasBundle(client, { sucursal: branch });
        latencies.push(performance.now() - t0);
        assert.equal(bundle.inventarioPop.length, 1);
        assert.equal(bundle.inventarioPop[0]!.sucursal, branch);
        assert.equal(bundle.incidenciasPdv[0]!.sucursal, branch);
      }).map((fn) => fn())
    );

    assert.equal(seenSelectStars.length, 0, `No debe existir select(*) en POP/Incidencias: ${seenSelectStars.join(', ')}`);

    // Evaluación SLA de 200 incidencias concurrentes
    const nowMs = Date.parse('2026-12-17T15:00:00Z');
    let overdueCount = 0;
    for (let i = 0; i < 200; i += 1) {
      const res = evaluateIncidenciaSlaStatus(
        {
          estado: i % 4 === 0 ? 'RESUELTA' : 'ABIERTA',
          slaVenceEn: i % 2 === 0 ? '2026-12-17T12:00:00Z' : '2026-12-18T12:00:00Z',
          resueltaEn: i % 4 === 0 ? '2026-12-17T11:00:00Z' : null,
        },
        nowMs
      );
      if (res.isOverdue) overdueCount += 1;
    }
    assert.equal(overdueCount, 50);
    assert.ok(computePercentiles(latencies).p95 < 2000);
  } finally {
    await mockDb.close();
  }
});

// ============================================================================
// MÓDULO 3 — CONTRALORÍA INTERNA: SQL HARDENING, RBAC, ESTRÉS FINANCIERO Y FACTURAS
// ============================================================================
test('Estrés Módulo 3 (Contraloría): blindaje SQL/RLS, matriz RBAC, 50 cargas financieras + 30 facturas binarias concurrentes CENTRO/OCCIDENTE', async () => {
  // 1. Verificar migración de hardening e índices en certificador estático
  const cert = runStaticCertification(MIGRATIONS_DIR);
  assert.equal(cert.passed, true, 'La certificación estática SQL debe pasar con 0 errores');
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, HARDENING_MIGRATION), 'utf8');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.tiene_acceso_sucursal\(p_sucursal TEXT\)/i);
  assert.match(sql, /REVOKE DELETE ON TABLE public\.%I FROM authenticated/i);
  assert.match(sql, /storage_path ~ '\^facturas\/\(OCCIDENTE\|CENTRO\|ZULIA\|VALENCIA\|ORIENTE\|CAPITAL\)/i);
  assert.match(sql, /idx_solicitudes_contraloria_sucursal_estado_created/i);
  assert.match(sql, /idx_surveys_sucursal_type_hist_created/i);
  assert.match(sql, /idx_cronograma_sucursal_hist_fecha/i);

  // 2. Verificar matriz RBAC estricta para rol `contraloria`
  assert.equal(canAccessModule('contraloria', 'contraloria'), true);
  assert.equal(canAccessModule('contraloria', 'pop_incidencias'), true);
  assert.equal(canAccessModule('contraloria', 'kpis_trazabilidad'), true);
  assert.equal(canAccessModule('contraloria', 'promotoras'), false);
  assert.equal(canAccessModule('contraloria', 'llenado_cronograma'), false);
  assert.equal(canAccessModule('contraloria', 'maestros'), false);
  assert.equal(canAccessModule('contraloria', 'gestion_usuarios'), false);

  // 3. Verificar resolución de filtros sucursal y rutas Storage para OCCIDENTE y CENTRO
  assert.deepEqual(resolveContraloriaSucursalFilterValues('OCCIDENTE'), ['OCCIDENTE', 'ZULIA']);
  assert.deepEqual(resolveContraloriaSucursalFilterValues('CENTRO'), ['CENTRO', 'VALENCIA', 'CAPITAL']);
  assert.equal(normalizeCanonicalSucursal('VALENCIA'), 'CENTRO');
  assert.equal(normalizeCanonicalSucursal('ZULIA'), 'OCCIDENTE');
  assert.doesNotThrow(() =>
    buildDeterministicInvoiceStoragePath({
      sucursal: 'OCCIDENTE',
      requisicionId: '44444444-4444-4444-8444-444444444410',
      extension: 'pdf',
    })
  );
  assert.equal(CONTRALORIA_CERTIFICADOS_COLUMNS.includes('payload_canonico'), false);

  // 4. Estrés de 50 cargas paralelas del bundle financiero (25 CENTRO + 25 OCCIDENTE) sin select(*) ni payload_canonico
  const seenSelectStars: string[] = [];
  const seenPayloadCanonico: string[] = [];
  const mockFinancial = await startMockHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const sel = u.searchParams.get('select') || '';
    if (req.method === 'GET' && sel === '*') seenSelectStars.push(u.pathname);
    if (sel.includes('payload_canonico')) seenPayloadCanonico.push(u.pathname);

    const sucParam = u.searchParams.get('sucursal') || '';
    const branch = sucParam.includes('CENTRO') ? 'CENTRO' : 'OCCIDENTE';

    if (req.method === 'POST') {
      return sendJson(res, 201, {
        id: '99999999-9999-4999-8999-999999999999',
        ...(req.body as Record<string, unknown>),
        created_at: '2026-12-17T10:00:00Z',
        updated_at: '2026-12-17T10:00:00Z',
      });
    }

    if (u.pathname.endsWith('/contraloria_requisiciones')) {
      return sendJson(res, 200, [
        {
          id: branch === 'CENTRO' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222',
          codigo_correlativo: branch === 'CENTRO' ? 'MP-07-0201' : 'MP-07-0101',
          fecha_solicitud: '17/12/2026',
          proposito_campana: `Campaña ${branch}`,
          solicitante_nombre: `Coordinación ${branch}`,
          estado: 'REVISION_FINANCIERA',
          items: [],
          total_unidades: 20,
          costo_estimado_usd: 240,
          tope_presupuesto_usd: 300,
          sucursal: branch,
        },
      ]);
    }
    if (u.pathname.endsWith('/contraloria_conciliaciones')) {
      return sendJson(res, 200, [
        {
          id: branch === 'CENTRO' ? '33333333-3333-4333-8333-333333333331' : '33333333-3333-4333-8333-333333333332',
          requisicion_id: branch === 'CENTRO' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222',
          codigo_correlativo: branch === 'CENTRO' ? 'MP-07-0201' : 'MP-07-0101',
          producto_principal: 'MORTADELA ASTURIAS',
          unidades_entregadas: 20,
          unidades_degustadas: 15,
          unidades_devueltas: 5,
          fondo_asignado_usd: 100,
          total_gastos_reportados_usd: 50,
          cerrada: false,
          sucursal: branch,
        },
      ]);
    }
    if (u.pathname.endsWith('/contraloria_facturas')) return sendJson(res, 200, []);
    if (u.pathname.endsWith('/certificados_paz_y_salvo')) return sendJson(res, 200, []);
    if (u.pathname.endsWith('/campanas_trade')) {
      return sendJson(res, 200, [
        {
          id: `camp-${branch}`,
          codigo: `CAMP-${branch}`,
          nombre: `Activación ${branch}`,
          marca: 'ASTURIAS',
          fecha_inicio: '2026-12-01',
          fecha_fin: '2026-12-31',
          estado: 'ACTIVA',
          observaciones: '',
          sucursal: branch,
        },
      ]);
    }
    if (u.pathname.endsWith('/presupuestos_trade')) {
      return sendJson(res, 200, [
        {
          id: `pres-${branch}`,
          campana_id: null,
          periodo_ym: '2026-12',
          categoria: 'Degustaciones BTL',
          monto_asignado_usd: 5000,
          monto_comprometido_usd: 1200,
          monto_ejecutado_usd: 800,
          activo: true,
          observaciones: '',
          sucursal: branch,
        },
      ]);
    }
    if (u.pathname.endsWith('/tarifario_costos_trade')) {
      return sendJson(res, 200, [
        {
          id: `tar-${branch}`,
          line_id: 'mortadela_asturias',
          etiqueta: 'Mortadela Asturias',
          marca: 'ASTURIAS',
          unidad_medida: 'Piezas (1kg)',
          costo_unitario_usd: 12,
          precio_referencia_usd: 5.25,
          vigente_desde: '2026-12-01',
          vigente_hasta: null,
          activo: true,
          sucursal: branch,
        },
      ]);
    }
    return sendJson(res, 200, []);
  });

  try {
    const client = createClient(mockFinancial.baseUrl, MOCK_PUBLIC_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const latencies: number[] = [];
    await Promise.all(
      Array.from({ length: 50 }, (_, idx) => async () => {
        const branch = idx % 2 === 0 ? 'CENTRO' : 'OCCIDENTE';
        const t0 = performance.now();
        const bundle = await fetchContraloriaFinancialBundle(client, { sucursal: branch });
        latencies.push(performance.now() - t0);
        assert.equal(bundle.requisiciones.length, 1);
        assert.equal(bundle.requisiciones[0]!.sucursal, branch);
        assert.equal(bundle.campanas[0]!.sucursal, branch);
        assert.equal(bundle.presupuestos[0]!.sucursal, branch);
        assert.equal(bundle.tarifario[0]!.sucursal, branch);
      }).map((fn) => fn())
    );

    assert.equal(seenSelectStars.length, 0, `No debe existir select(*) en Contraloría: ${seenSelectStars.join(', ')}`);
    assert.equal(seenPayloadCanonico.length, 0, 'No debe descargar payload_canonico en carga masiva');
    assert.ok(computePercentiles(latencies).p95 < 2500);

    // Validar que los schemas Zod aceptan sucursal canónica 'OCCIDENTE' y 'CENTRO'
    const campOcc = await upsertCampanaTrade(
      {
        codigo: 'CMP-OCC-2026',
        nombre: 'Campaña Occidente',
        marca: 'ASTURIAS',
        fecha_inicio: '2026-12-01',
        fecha_fin: '2026-12-31',
        sucursal: 'OCCIDENTE',
      },
      client
    );
    assert.equal(campOcc.sucursal, 'OCCIDENTE');
    const presCen = await upsertPresupuestoTrade(
      {
        periodo_ym: '2026-12',
        categoria: 'Degustaciones Centro',
        monto_asignado_usd: 3000,
        sucursal: 'CENTRO',
      },
      client
    );
    assert.equal(presCen.sucursal, 'CENTRO');
    const tarOcc = await upsertTarifarioCostoTrade(
      {
        line_id: 'mortadela_asturias',
        etiqueta: 'Mortadela Asturias',
        marca: 'ASTURIAS',
        costo_unitario_usd: 12.5,
        precio_referencia_usd: 5.5,
        sucursal: 'OCCIDENTE',
      },
      client
    );
    assert.equal(tarOcc.sucursal, 'OCCIDENTE');
  } finally {
    await mockFinancial.close();
  }

  // 5. Estrés de 30 cargas concurrentes de facturas PDF con antifraude duplicado y rollback cero huérfanos
  const storageObjects = new Set<string>();
  const seenRifNum = new Set<string>();
  const storedRows = new Map<string, ContraloriaInvoiceDbRow>();
  const concCenId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const reqCenId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  const concZulId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  const reqZulId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

  const gateway: ContraloriaInvoicesGateway = {
    async lookupConciliacion(concId) {
      if (concId === concCenId) {
        return { id: concCenId, requisicion_id: reqCenId, cerrada: false, sucursal: 'CENTRO' };
      }
      if (concId === concZulId) {
        return { id: concZulId, requisicion_id: reqZulId, cerrada: false, sucursal: 'ZULIA' };
      }
      return null;
    },
    async uploadPrivateInvoiceObject({ path: objPath }) {
      storageObjects.add(objPath);
    },
    async deletePrivateInvoiceObjects(_bucket, paths) {
      for (const p of paths) storageObjects.delete(p);
    },
    async insertFiscalReceiptRow(params) {
      const k = `${params.rifProveedor}::${params.numeroFactura}`;
      if (seenRifNum.has(k)) {
        const err = new Error('duplicate key value violates unique constraint "uq_contraloria_facturas_rif_numero"');
        (err as unknown as { pgCode?: string }).pgCode = '23505';
        throw err;
      }
      seenRifNum.add(k);
      const id = `cccccccc-cccc-4ccc-8ccc-${String(storedRows.size + 1).padStart(12, '0')}`;
      const row: ContraloriaInvoiceDbRow = {
        id,
        conciliacion_id: params.conciliacionId,
        requisicion_id: params.requisicionId,
        numero_factura: params.numeroFactura,
        rif_proveedor: params.rifProveedor,
        razon_social_proveedor: params.razonSocialProveedor,
        concepto: params.concepto,
        subtotal_usd: params.subtotalUsd,
        impuesto_usd: params.impuestoUsd,
        total_usd: params.totalUsd,
        storage_bucket: params.storageBucket,
        storage_path: params.storagePath,
        mime_type: params.mimeType,
        tamano_bytes: params.tamanoBytes,
        archivo_sha256_hex: params.archivoSha256Hex,
        validada_contraloria: false,
        notas_validacion: null,
        sucursal: params.sucursal,
        created_at: '2026-12-17T12:00:00Z',
      };
      storedRows.set(id, row);
      return row;
    },
    async findInvoicesByIds(ids) {
      return ids.map((id) => storedRows.get(id)).filter((r): r is ContraloriaInvoiceDbRow => Boolean(r));
    },
    async createSignedUrls(bucket, paths) {
      assert.equal(bucket, CONTRALORIA_FACTURAS_BUCKET_ID);
      const out: Record<string, string> = {};
      for (const p of paths) out[p] = `https://signed.local/${p}`;
      return out;
    },
  };

  const invoiceHandlers = createContraloriaInvoicesHandlers({ resolveGateway: () => gateway });
  const uploadResults = await Promise.all(
    Array.from({ length: 30 }, (_, idx) => async () => {
      const isCentro = idx % 2 === 0;
      const isCrossAttempt = idx >= 26; // 4 intentos cruzados maliciosos -> deben ser 403
      const meta = {
        requisicionId: isCentro ? reqCenId : reqZulId,
        conciliacionId: isCentro ? concCenId : concZulId,
        invoiceNumber: `FAC-STRESS-${idx + 1}`,
        supplierRif: `J-30111${String(idx + 1).padStart(3, '0')}-0`,
        supplierName: isCentro ? 'Proveedor Centro C.A.' : 'Proveedor Occidente C.A.',
        concept: 'Insumos degustación',
        subtotalUsd: 43.1,
        taxAmountUsd: 6.9,
        totalUsd: 50,
      };
      const mockRes = createMockExpressRes();
      await invoiceHandlers.handleUploadFiscalReceipt(
        {
          authUser: {
            id: `u-inv-${idx}`,
            email: isCentro ? 'maria01@codizulca.com' : 'grecia01@codizulca.com',
            appRole: 'coordinacion',
            sucursal: isCrossAttempt ? (isCentro ? 'ZULIA' : 'CENTRO') : isCentro ? 'CENTRO' : 'ZULIA',
          },
          headers: { 'x-factura-meta': Buffer.from(JSON.stringify(meta), 'utf8').toString('base64') },
          body: VALID_PDF_BYTES,
        } as unknown as Request,
        mockRes.res
      );
      return { status: mockRes.getStatus(), isCrossAttempt };
    }).map((fn) => fn())
  );

  assert.equal(uploadResults.filter((r) => !r.isCrossAttempt && r.status === 201).length, 26);
  assert.equal(uploadResults.filter((r) => r.isCrossAttempt && r.status === 403).length, 4);
  assert.equal(storageObjects.size, 26, 'Exactamente 26 objetos legítimos en Storage privado (0 huérfanos)');
});

// ============================================================================
// MÓDULO 4 — KPIs, AUDITORÍA Y ALERTAS DE DISCREPANCIA (40 CARGAS + 50 SHA-256)
// ============================================================================
test('Estrés Módulo 4 (KPIs y Trazabilidad): 40 consultas paginadas concurrentes CENTRO/OCCIDENTE + 50 hashes SHA-256 deterministas', async () => {
  const mockAudit = await startMockHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const reg = u.searchParams.get('region_id') || '';
    const isCen = reg.includes(UUID_REGION_CEN);
    const regionId = isCen ? UUID_REGION_CEN : UUID_REGION_OCC;

    if (u.pathname.endsWith('/audit_logs')) {
      return sendJson(
        res,
        200,
        [
          {
            id: `log-${regionId}-1`,
            created_at: '2026-12-17T10:00:00Z',
            actor_id: 'actor-1',
            actor_role: 'contraloria',
            action: 'WORKFLOW_TRANSICION_APROBADO_CONTRALORIA',
            entity_type: 'REQUISITION',
            entity_id: isCen ? 'MP-07-0201' : 'MP-07-0101',
            region_id: regionId,
            metadata: { userName: 'Contraloría Interna' },
            ip_address: null,
          },
        ],
        { 'Content-Range': '0-0/1' }
      );
    }
    if (u.pathname.endsWith('/discrepancy_alerts')) {
      return sendJson(
        res,
        200,
        [
          {
            id: `alert-${regionId}-1`,
            created_at: '2026-12-17T10:00:00Z',
            updated_at: '2026-12-17T10:00:00Z',
            severity: 'ALTA',
            status: 'OPEN',
            category: 'VARIANCE',
            title: `Alerta ${isCen ? 'Centro' : 'Occidente'}`,
            description: 'Diferencia detectada en auditoría',
            entity_type: 'RECONCILIATION',
            entity_id: isCen ? 'MP-07-0201' : 'MP-07-0101',
            region_id: regionId,
            resolved_by: null,
            resolved_at: null,
            metadata: {},
          },
        ],
        { 'Content-Range': '0-0/1' }
      );
    }
    return sendJson(res, 200, []);
  });

  try {
    const client = createClient(mockAudit.baseUrl, MOCK_PUBLIC_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    await Promise.all(
      Array.from({ length: 40 }, (_, idx) => async () => {
        const isCen = idx % 2 === 0;
        const regionId = isCen ? UUID_REGION_CEN : UUID_REGION_OCC;
        const [logsPage, alertsPage] = await Promise.all([
          fetchAuditLogsPage({ regionId, limit: 50, offset: 0 }, client),
          fetchDiscrepancyAlertsPage({ regionId, limit: 50, offset: 0 }, client),
        ]);
        assert.equal(logsPage.items.length, 1);
        assert.equal(logsPage.items[0]!.entityId, isCen ? 'MP-07-0201' : 'MP-07-0101');
        assert.equal(alertsPage.items.length, 1);
        assert.equal(alertsPage.items[0]!.entityCode, isCen ? 'MP-07-0201' : 'MP-07-0101');
      }).map((fn) => fn())
    );

    const hashes = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        computeAuditIntegrityHash({ seq: i, region: i % 2 === 0 ? 'CENTRO' : 'OCCIDENTE' })
      )
    );
    assert.equal(hashes.length, 50);
    assert.ok(hashes.every((h) => /^sha256:[0-9a-f]{64}$/.test(h)));
    assert.equal(new Set(hashes).size, 50);
  } finally {
    await mockAudit.close();
  }
});
