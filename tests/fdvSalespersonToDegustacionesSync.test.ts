import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import {
  adaptRenderDegustacionToSurveyRow,
  clearFdvRenderAdapterCache,
  fetchFdvPlanificadorRenderDegustaciones,
  mergeSupabaseAndRenderDegustacionRows,
  syncDecisionToFdvPlanificadorRender,
} from '../src/services/fdvDegustacionesAdapter';
import {
  matchesAssignedRegionsForExternalFdvRow,
  parseDegustacionNotificationRow,
  type RawSupabaseSurvey,
} from '../src/services/supabaseModule1';
import {
  createFdvPlanificadorProxyHandlers,
} from '../src/server/fdvPlanificadorProxyHandler';
import type { AuthenticatedServerUser } from '../src/server/supabaseAdminAuth';

function createMockRes() {
  const state: { statusCode: number; body: unknown; headers: Record<string, string> } = {
    statusCode: 200,
    body: null,
    headers: {},
  };
  const res = {
    setHeader(k: string, v: string) {
      state.headers[k.toLowerCase()] = v;
      return this;
    },
    status(code: number) {
      state.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      state.body = payload;
      return this;
    },
  } as unknown as Response;
  return { res, state };
}

const GRECIA_OCC_ACTOR: AuthenticatedServerUser = {
  id: '447fbee6-6b89-46c7-b830-5194645ed534',
  email: 'grecia01@codizulca.com',
  appRole: 'coordinacion',
  sucursal: 'ZULIA',
  allowedRegions: ['OCCIDENTE'],
  isCoordinatorOrAdmin: true,
};

const MARIA_CEN_ACTOR: AuthenticatedServerUser = {
  id: '5cd175ce-3ffc-4a00-b2f3-a3577d0b29af',
  email: 'maria01@codizulca.com',
  appRole: 'coordinacion',
  sucursal: 'CENTRO',
  allowedRegions: ['CENTRO'],
  isCoordinatorOrAdmin: true,
};

const ADMIN_GLOBAL_ACTOR: AuthenticatedServerUser = {
  id: '13fcc651-99df-4760-84e0-7e62ccb53f12',
  email: 'admin@codizulca.com',
  appRole: 'super_admin',
  sucursal: 'GLOBAL',
  isSuperAdmin: true,
  isCoordinatorOrAdmin: true,
  activeSucursalHeader: null,
};

test('FDV Planificador -> Degustaciones: preserva sucursal CENTRO sin contaminar con Maracaibo/Zulia cuando ruta viene vacía', () => {
  const centroPayloadFromLiveApp = {
    id: 'deg-20261218-cen-001',
    sucursal: 'CENTRO',
    clienteCodigo: 'C-8841',
    clienteNombre: 'AUTOMERCADO EL GRAN AHORRO',
    vendedorNombre: 'JASMIN VELAZQUEZ',
    vendedorId: '505',
    vendedorEmail: 'jvelazquez@codizulca.com',
    ruta: '',
    fecha: '2026-12-19',
    turno: 'MAÑANA',
    hora: '09:00 AM - 01:00 PM',
    productos: ['MORTADELA ESPECIAL ASTURIAS 0.900KG', 'ARROZ VENCAMPO 1KG'],
    kilosEstimados: 4.5,
    personasEstimadas: 110,
    requierePromotora: true,
    promotoraAsignada: '',
    materialPop: true,
    contactoPunto: 'Carlos Méndez',
    telefonoContacto: '0414-5550101',
    observaciones: 'Solicitud directa desde App Vendedores Centro',
    estado: 'SOLICITADA',
    notasTradeMarketing: '',
    createdAt: '2026-12-17T14:00:00.000Z',
  };

  const adapted = adaptRenderDegustacionToSurveyRow(centroPayloadFromLiveApp);
  assert.ok(adapted, 'Debe adaptar la solicitud de CENTRO');
  assert.equal(adapted.sucursal, 'CENTRO');
  assert.equal(adapted.region, 'Centro');

  const comments = JSON.parse(String(adapted.comments));
  assert.equal(comments.sucursal, 'CENTRO');
  assert.equal(comments.region, 'Centro');
  assert.equal(comments.vendedorEmail, 'jvelazquez@codizulca.com');
  assert.equal(comments.ruta, 'Centro / Valencia');
  assert.doesNotMatch(comments.ruta, /Maracaibo|Zulia/i);

  // Aislamiento estricto: visible en CENTRO, bloqueada en OCCIDENTE
  assert.equal(matchesAssignedRegionsForExternalFdvRow(adapted, ['CENTRO']), true);
  assert.equal(matchesAssignedRegionsForExternalFdvRow(adapted, ['OCCIDENTE']), false);

  // Notificación también conserva zona de Centro
  const notif = parseDegustacionNotificationRow(adapted, '2026-12-17');
  assert.ok(notif);
  assert.equal(notif.zone, 'Centro / Valencia');
  assert.equal(notif.leidoTrade, false);
});

test('FDV Planificador -> Degustaciones: solicitud de CENTRO en surveys con columna legado ZULIA/OCCIDENTE pero comments.sucursal=CENTRO llega a CENTRO', () => {
  const rowWithLegacyDbDefault: RawSupabaseSurvey = {
    id: 'aaaaaaaa-1111-4111-8111-111111111111',
    type: 'Degustacion',
    date: '2026-12-19',
    store: 'FRIGORIFICO LA GRANJA',
    promoter: 'JASMIN VELAZQUEZ',
    product: 'MORTADELA ASTURIAS',
    sucursal: 'OCCIDENTE',
    region: 'Occidente',
    comments: JSON.stringify({
      isTasting: true,
      source: 'vendedor_app',
      degustacionId: 'deg-20261218-cen-legacy',
      sucursal: 'CENTRO',
      vendedor: 'JASMIN VELAZQUEZ',
      ruta: 'Maracaibo / Zulia', // incluso si un fallback antiguo ensució ruta
      estado: 'SOLICITADA',
    }),
    created_at: '2026-12-17T14:10:00.000Z',
  };

  assert.equal(matchesAssignedRegionsForExternalFdvRow(rowWithLegacyDbDefault, ['CENTRO']), true);
  assert.equal(matchesAssignedRegionsForExternalFdvRow(rowWithLegacyDbDefault, ['OCCIDENTE']), false);
});

test('FDV Planificador -> Degustaciones: solicitud de OCCIDENTE llega exclusivamente a OCCIDENTE y se deduplica con BD real', () => {
  const occFromRender = adaptRenderDegustacionToSurveyRow({
    id: 'deg-20261218-occ-009',
    sucursal: 'OCCIDENTE',
    clienteNombre: 'HIPER AHORRO CABIMAS',
    vendedorNombre: 'MARIA BRICEÑO',
    ruta: 'Cabimas / COL',
    fecha: '2026-12-19',
    turno: 'TARDE',
    productos: ['MORTADELA ASTURIAS'],
    kilosEstimados: 3,
    personasEstimadas: 80,
    materialPop: true,
    estado: 'SOLICITADA',
  });
  assert.ok(occFromRender);
  assert.equal(occFromRender.sucursal, 'OCCIDENTE');
  assert.equal(matchesAssignedRegionsForExternalFdvRow(occFromRender, ['OCCIDENTE']), true);
  assert.equal(matchesAssignedRegionsForExternalFdvRow(occFromRender, ['CENTRO']), false);

  const persistedInDb: RawSupabaseSurvey = {
    id: 'bbbbbbbb-2222-4222-8222-222222222222',
    type: 'Degustacion',
    date: '2026-12-19',
    store: 'HIPER AHORRO CABIMAS',
    promoter: 'Nicole Godoy',
    product: 'MORTADELA ASTURIAS',
    sucursal: 'OCCIDENTE',
    region: 'Occidente',
    leido_trade: true,
    comments: JSON.stringify({
      isTasting: true,
      source: 'vendedor_app',
      degustacionId: 'deg-20261218-occ-009',
      sucursal: 'OCCIDENTE',
      estado: 'APROBADA',
      promotoraAsignada: 'Nicole Godoy',
    }),
  };

  const { mergedRows, renderOnlyRows } = mergeSupabaseAndRenderDegustacionRows(
    [persistedInDb],
    [occFromRender]
  );
  assert.equal(renderOnlyRows.length, 0);
  assert.equal(mergedRows.length, 1);
  assert.equal(mergedRows[0]?.id, persistedInDb.id);
  const mergedComments = JSON.parse(String(mergedRows[0]?.comments));
  assert.equal(mergedComments.estado, 'APROBADA');
  assert.equal(mergedComments.sucursal, 'OCCIDENTE');
  assert.equal(mergedComments.ruta, 'Cabimas / COL');
});

test('fetchFdvPlanificadorRenderDegustaciones acepta array directo y envelope { data }', async () => {
  clearFdvRenderAdapterCache();
  const sampleItem = {
    id: 'deg-direct-array-1',
    sucursal: 'CENTRO',
    clienteNombre: 'MAKRO NAGUANAGUA',
    vendedorNombre: 'VENDEDOR CENTRO',
    fecha: '2026-12-19',
    turno: 'MAÑANA',
    productos: ['ESPALDA DE CERDO'],
    estado: 'SOLICITADA',
  };

  const rows = await fetchFdvPlanificadorRenderDegustaciones({
    forceRefresh: true,
    fetchImpl: (async () =>
      new Response(JSON.stringify([sampleItem]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.sucursal, 'CENTRO');
  assert.equal(rows[0]?.store, 'MAKRO NAGUANAGUA');

  let capturedMethod = '';
  let capturedBranchHeader = '';
  const synced = await syncDecisionToFdvPlanificadorRender(
    'deg-direct-array-1',
    {
      estado: 'APROBADA',
      promotoraAsignada: 'Paola Maldonado',
      sucursal: 'CENTRO',
    },
    {
      fetchImpl: (async (_url, init) => {
        capturedMethod = String(init?.method || '');
        const hdrs = (init?.headers || {}) as Record<string, string>;
        capturedBranchHeader = hdrs['X-Active-Sucursal'] || '';
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch,
    }
  );
  assert.equal(synced, true);
  assert.equal(capturedMethod, 'PUT');
  assert.equal(capturedBranchHeader, 'CENTRO');
});

test('BFF Proxy /api/fdv/planificador-degustaciones: degrada limpio sin token, inyecta Bearer + X-Active-Sucursal y bloquea cruce de sede', async () => {
  // 1) Sin token configurado: 200 { configured: false, data: [] } (cero 401 en cliente)
  {
    const handlers = createFdvPlanificadorProxyHandlers({ apiToken: '' });
    const { res, state } = createMockRes();
    await handlers.handleListPlanificadorDegustaciones(
      { authUser: MARIA_CEN_ACTOR, query: {} } as unknown as Request,
      res
    );
    assert.equal(state.statusCode, 200);
    const body = state.body as { ok: boolean; configured: boolean; data: unknown[] };
    assert.equal(body.ok, true);
    assert.equal(body.configured, false);
    assert.deepEqual(body.data, []);
  }

  // 2) Con token configurado: consulta por sucursal con Bearer + X-Active-Sucursal y aísla sedes
  const calledUrls: Array<{ url: string; auth: string; branch: string }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    calledUrls.push({
      url,
      auth: headers.Authorization || '',
      branch: headers['X-Active-Sucursal'] || '',
    });

    if (init?.method === 'PUT') {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }

    const isCentro = url.includes('sucursal=CENTRO');
    return new Response(
      JSON.stringify({
        success: true,
        data: [
          {
            id: isCentro ? 'deg-cen-77' : 'deg-occ-88',
            sucursal: isCentro ? 'CENTRO' : 'OCCIDENTE',
            clienteNombre: isCentro ? 'MAKRO SAN DIEGO' : 'SUPERMERCADO ZULIA',
            vendedorNombre: isCentro ? 'JASMIN VELAZQUEZ' : 'MARIA BRICEÑO',
            fecha: '2026-12-19',
            turno: 'MAÑANA',
            productos: ['MORTADELA ASTURIAS'],
            estado: 'SOLICITADA',
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const handlers = createFdvPlanificadorProxyHandlers({
    endpointUrl: 'https://dashboard-fdv-planificador.onrender.com/api/degustaciones',
    apiToken: 'test-server-only-jwt',
    fetchImpl: mockFetch,
  });

  // María (CENTRO) solo consulta CENTRO y recibe datos de CENTRO
  {
    const { res, state } = createMockRes();
    await handlers.handleListPlanificadorDegustaciones(
      { authUser: MARIA_CEN_ACTOR, query: {} } as unknown as Request,
      res
    );
    assert.equal(state.statusCode, 200);
    const body = state.body as { total: number; data: RawSupabaseSurvey[] };
    assert.equal(body.total, 1);
    assert.equal(body.data[0]?.sucursal, 'CENTRO');
    assert.equal(calledUrls[0]?.auth, 'Bearer test-server-only-jwt');
    assert.equal(calledUrls[0]?.branch, 'CENTRO');
  }

  // Super Admin sin filtro consulta ambas sedes (OCCIDENTE + CENTRO)
  {
    const { res, state } = createMockRes();
    await handlers.handleListPlanificadorDegustaciones(
      { authUser: ADMIN_GLOBAL_ACTOR, query: {} } as unknown as Request,
      res
    );
    assert.equal(state.statusCode, 200);
    const body = state.body as { total: number; data: RawSupabaseSurvey[] };
    assert.equal(body.total, 2);
    assert.deepEqual(
      body.data.map((r) => r.sucursal).sort(),
      ['CENTRO', 'OCCIDENTE']
    );
  }

  // Grecia (OCCIDENTE) intenta sincronizar decisión en CENTRO -> 403
  {
    const { res, state } = createMockRes();
    await handlers.handleSyncPlanificadorDecision(
      {
        authUser: GRECIA_OCC_ACTOR,
        params: { id: 'deg-cen-77' },
        body: { estado: 'APROBADA', promotoraAsignada: 'Cruce Ilegal', sucursal: 'CENTRO' },
      } as unknown as Request,
      res
    );
    assert.equal(state.statusCode, 403);
  }

  // María (CENTRO) sincroniza decisión en CENTRO -> 200 PUT con Bearer y X-Active-Sucursal: CENTRO
  {
    const { res, state } = createMockRes();
    await handlers.handleSyncPlanificadorDecision(
      {
        authUser: MARIA_CEN_ACTOR,
        params: { id: 'deg-cen-77' },
        body: { estado: 'APROBADA', promotoraAsignada: 'Paola Maldonado', sucursal: 'CENTRO' },
      } as unknown as Request,
      res
    );
    assert.equal(state.statusCode, 200);
    const lastPut = calledUrls[calledUrls.length - 1];
    assert.equal(lastPut?.branch, 'CENTRO');
    assert.equal(lastPut?.auth, 'Bearer test-server-only-jwt');
  }
});

test('Regresión estática: AppContext atrapa errores en refreshSupabaseData y FieldPromotoraView no hardcodea Occidente al aprobar', () => {
  const appCtxSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'context', 'AppContext.tsx'),
    'utf8'
  );
  assert.match(
    appCtxSrc,
    /\}\s*catch\s*\{\s*if\s*\(seq\s*!==\s*refreshSupabaseSeqRef\.current\)/,
    'refreshSupabaseData debe envolver setSupabaseError dentro de un bloque catch'
  );

  const fieldViewSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'field', 'FieldPromotoraView.tsx'),
    'utf8'
  );
  assert.doesNotMatch(
    fieldViewSrc,
    /region:\s*'Occidente'/,
    'FieldPromotoraView no debe hardcodear region: Occidente al aprobar degustaciones multisede'
  );
  assert.match(
    fieldViewSrc,
    /isVirtualImpulsoSurveyId\(id\)\s*\|\|\s*isVirtualFdvRenderSurveyId\(id\)/,
    'handleRejectTastingRequest debe persistir y sincronizar solicitudes virtuales de App de Vendedores'
  );
});
