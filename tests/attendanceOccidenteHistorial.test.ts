import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AttendanceEvidenceSubTab,
  filterAttendanceViewModels,
  summarizeAttendanceByPromotora,
} from '../src/components/field/AttendanceEvidenceSubTab';
import { buildDailyPromotoraAttendanceViewModels } from '../src/services/attendanceEvidencesService';
import type { StaffMemberRecord } from '../src/services/supabaseModule1';
import {
  type AsistenciaEvidenciaDbRow,
  type AsistenciaJornadaDbRow,
  getCaracasYesterdayYmd,
  shiftIsoDateYmd,
} from '../src/types/attendanceEvidences';

const ROOT_DIR = process.cwd();

test('shiftIsoDateYmd y getCaracasYesterdayYmd calculan correctamente "Ayer" en hora Caracas (UTC-4)', () => {
  assert.equal(shiftIsoDateYmd('2026-12-03', -1), '2026-12-02');
  assert.equal(shiftIsoDateYmd('2026-12-01', -1), '2026-11-30');
  assert.equal(shiftIsoDateYmd('2026-01-01', -1), '2025-12-31');
  assert.equal(shiftIsoDateYmd('2024-03-01', -1), '2024-02-29');

  // 2026-12-03 13:33 UTC = 2026-12-03 09:33 America/Caracas -> ayer = 2026-12-02
  const middayCaracas = new Date('2026-12-03T13:33:00.000Z');
  assert.equal(getCaracasYesterdayYmd(middayCaracas), '2026-12-02');

  // 2026-12-03 02:30 UTC = 2026-12-02 22:30 America/Caracas -> ayer = 2026-12-01
  const lateNightCaracas = new Date('2026-12-03T02:30:00.000Z');
  assert.equal(getCaracasYesterdayYmd(lateNightCaracas), '2026-12-01');
});

test('Asistencia Occidente (ayer hacia atrás) — filtra <= 2026-12-02, enriquece Merchandising sin inyectar tarjetas 0/2 y resume por promotora', () => {
  const mkStaff = (
    overrides: Partial<StaffMemberRecord> & Pick<StaffMemberRecord, 'id' | 'name' | 'email' | 'assignedStore' | 'category' | 'region'>
  ): StaffMemberRecord => ({
    canonicalKey: overrides.name.toLowerCase(),
    role: overrides.category === 'merchandising' ? 'Merchandising' : 'Promotora',
    roleCategory: overrides.category === 'merchandising' ? 'MERCHANDISING' : 'PROMOTORA',
    phone: '',
    address: overrides.region === 'Valencia' ? 'Valencia' : 'Maracaibo',
    status: 'Activo',
    password: '',
    shift: 'Diurno',
    tastingCompleted: 0,
    salesAssisted: 0,
    activationsCount: 0,
    totalUnits: 0,
    ...overrides,
  });

  const staffMembers: StaffMemberRecord[] = [
    mkStaff({
      id: '101',
      name: 'Camila Vilchez',
      email: 'camila@codizulca.com',
      assignedStore: 'COMERCIAL LEA, C.A',
      category: 'fija',
      region: 'Occidente',
    }),
    mkStaff({
      id: '102',
      name: 'Jose Barroso',
      email: 'jose.barroso@codizulca.com',
      address: 'Maracaibo Norte',
      assignedStore: 'Farma Venezuela San Jacinto',
      category: 'merchandising',
      region: 'Occidente',
    }),
    mkStaff({
      id: '103',
      name: 'Maria de los Angeles Almarza Arandia',
      email: 'maria.almarza@codizulca.com',
      assignedStore: 'Hiper ahorro',
      category: 'eventual',
      region: 'Occidente',
    }),
    mkStaff({
      id: '201',
      name: 'Promotora Valencia',
      email: 'valencia@codizulca.com',
      assignedStore: 'MAKRO SAN DIEGO',
      category: 'fija',
      region: 'Valencia',
    }),
  ];

  const jornadas: AsistenciaJornadaDbRow[] = [
    // Hoy (2026-12-03) Occidente -> debe quedar fuera con dateTo = '2026-12-02'
    {
      id: 'j-occ-today',
      fecha_jornada: '2026-12-03',
      promotora_id: '101',
      promotora_nombre: 'Camila Vilchez',
      perfil_aplicado: 'FIJA',
      pdv_nombre: 'COMERCIAL LEA, C.A',
      zona: 'Maracaibo',
      region: 'Occidente',
      sucursal: 'OCCIDENTE',
      opened_at_server: '2026-12-03T12:00:00.000Z',
      updated_at_server: '2026-12-03T12:00:00.000Z',
      opened_by_uid: null,
    },
    // Ayer (2026-12-02) Occidente — Camila (FIJA 2/2)
    {
      id: 'j-occ-camila-02',
      fecha_jornada: '2026-12-02',
      promotora_id: '101',
      promotora_nombre: 'Camila Vilchez',
      perfil_aplicado: 'FIJA',
      pdv_nombre: 'COMERCIAL LEA, C.A',
      zona: 'Maracaibo',
      region: 'Occidente',
      sucursal: 'OCCIDENTE',
      opened_at_server: '2026-12-02T12:30:00.000Z',
      updated_at_server: '2026-12-02T20:30:00.000Z',
      opened_by_uid: null,
    },
    // Ayer (2026-12-02) Occidente — Jose Barroso (Merchandising con registro real en Supabase)
    {
      id: 'j-occ-jose-02',
      fecha_jornada: '2026-12-02',
      promotora_id: '102',
      promotora_nombre: 'Jose Barroso',
      perfil_aplicado: 'FIJA',
      pdv_nombre: 'Farma Venezuela San Jacinto',
      zona: 'Maracaibo',
      region: null,
      sucursal: 'OCCIDENTE',
      opened_at_server: '2026-12-02T14:05:00.000Z',
      updated_at_server: '2026-12-02T16:05:00.000Z',
      opened_by_uid: null,
    },
    // Anterior (2026-11-30) Occidente — Maria (EVENTUAL 2/4 parcial)
    {
      id: 'j-occ-maria-30',
      fecha_jornada: '2026-11-30',
      promotora_id: '103',
      promotora_nombre: 'Maria de los Angeles Almarza Arandia',
      perfil_aplicado: 'EVENTUAL',
      pdv_nombre: 'Hiper ahorro',
      zona: 'Maracaibo',
      region: 'Occidente',
      sucursal: 'OCCIDENTE',
      opened_at_server: '2026-11-30T13:00:00.000Z',
      updated_at_server: '2026-11-30T17:00:00.000Z',
      opened_by_uid: null,
    },
    // Ayer (2026-12-02) Centro/Valencia -> debe quedar fuera en filtro Occidente
    {
      id: 'j-cen-02',
      fecha_jornada: '2026-12-02',
      promotora_id: '201',
      promotora_nombre: 'Promotora Valencia',
      perfil_aplicado: 'FIJA',
      pdv_nombre: 'MAKRO SAN DIEGO',
      zona: 'Valencia',
      region: 'Valencia',
      sucursal: 'CENTRO',
      opened_at_server: '2026-12-02T13:00:00.000Z',
      updated_at_server: '2026-12-02T13:00:00.000Z',
      opened_by_uid: null,
    },
  ];

  const mkEv = (
    id: string,
    asistenciaId: string,
    slotFoto: AsistenciaEvidenciaDbRow['slot_foto'],
    pdv: string
  ): AsistenciaEvidenciaDbRow => ({
    id,
    asistencia_id: asistenciaId,
    slot_foto: slotFoto,
    storage_bucket: 'asistencia-evidencias',
    storage_path: `occidente/${id}.webp`,
    mime_type: 'image/webp',
    tamano_bytes: 54000,
    sha256_hex: 'a'.repeat(64),
    ancho_px: 1200,
    alto_px: 1600,
    pdv_nombre: pdv,
    lat: 10.65,
    lng: -71.63,
    gps_accuracy: 15,
    region: 'Occidente',
    sucursal: 'OCCIDENTE',
    capturado_en_servidor: '2026-12-02T13:00:00.000Z',
    cargado_por_uid: null,
    cargado_por_rol: 'promotora',
  });

  const evidencias: AsistenciaEvidenciaDbRow[] = [
    mkEv('ev-1', 'j-occ-camila-02', 'JORNADA_INGRESO', 'COMERCIAL LEA, C.A'),
    mkEv('ev-2', 'j-occ-camila-02', 'JORNADA_SALIDA', 'COMERCIAL LEA, C.A'),
    mkEv('ev-3', 'j-occ-jose-02', 'JORNADA_INGRESO', 'Farma Venezuela San Jacinto'),
    mkEv('ev-4', 'j-occ-maria-30', 'MANANA_INGRESO', 'Hiper ahorro'),
    mkEv('ev-5', 'j-occ-maria-30', 'MANANA_SALIDA', 'Hiper ahorro'),
  ];

  // Modo historial completo (`selectedDateYmd: null`)
  const allHistory = buildDailyPromotoraAttendanceViewModels({
    staffMembers,
    asistenciaJornadas: jornadas,
    asistenciaEvidencias: evidencias,
    legacyAttendanceRecords: [],
    selectedDateYmd: null,
  });

  // Filtro "Occidente" + "Ayer hacia atrás" (dateTo: '2026-12-02'), sin truncamiento
  const occYesterdayBack = filterAttendanceViewModels(allHistory, {
    regionFilter: 'Occidente',
    dateTo: '2026-12-02',
  });

  assert.equal(occYesterdayBack.length, 3, 'Debe incluir exactamente las 3 jornadas Occidente <= 2026-12-02');
  assert.ok(
    occYesterdayBack.every((vm) => vm.fechaJornada <= '2026-12-02' && vm.region === 'Occidente'),
    'Todas las tarjetas deben ser Occidente y <= 2026-12-02'
  );

  // Jose Barroso (Merchandising) sí resuelve correo y región Occidente desde personal activo
  const joseVm = occYesterdayBack.find((vm) => vm.promotoraId === '102');
  assert.ok(joseVm, 'Debe incluir la jornada registrada de Jose Barroso');
  assert.equal(joseVm.promotoraEmail, 'jose.barroso@codizulca.com');
  assert.equal(joseVm.region, 'Occidente');

  // En modo día único sin check-in de Jose (2026-11-30), NO se debe inyectar tarjeta 0/2 de Merchandising
  const singleDateNov30 = buildDailyPromotoraAttendanceViewModels({
    staffMembers,
    asistenciaJornadas: jornadas,
    asistenciaEvidencias: evidencias,
    legacyAttendanceRecords: [],
    selectedDateYmd: '2026-11-30',
  });
  assert.equal(
    singleDateNov30.some((vm) => vm.promotoraId === '102'),
    false,
    'Merchandising sin asistencia ese día no debe agregarse como 0/2 a la lista diaria de Fijas/Eventuales'
  );

  // Resumen consolidado por promotora
  const summary = summarizeAttendanceByPromotora(occYesterdayBack);
  assert.equal(summary.length, 3);
  const camilaSum = summary.find((r) => r.promotoraId === '101');
  const mariaSum = summary.find((r) => r.promotoraId === '103');
  assert.ok(camilaSum && mariaSum);
  assert.equal(camilaSum.completas, 1);
  assert.equal(camilaSum.totalFotos, 2);
  assert.equal(mariaSum.incompletas, 1);
  assert.equal(mariaSum.totalFotos, 2);
  assert.deepEqual(camilaSum.pdvs, ['COMERCIAL LEA, C.A']);
});

test('AttendanceEvidenceSubTab — expone preset "Ayer hacia atrás", desactiva truncado en historial y calcula KPIs filtrados', () => {
  const filePath = path.join(ROOT_DIR, 'src', 'components', 'field', 'AttendanceEvidenceSubTab.tsx');
  const source = fs.readFileSync(filePath, 'utf8');

  assert.match(source, /data-testid="asistencia-mode-yesterday-back"/);
  assert.match(source, /data-testid="asistencia-truncation-banner"/);
  assert.match(source, /data-testid="asistencia-summary-table"/);
  assert.match(
    source,
    /handleSelectAllHistoryMode[\s\S]*setCardLimit\(0\)/,
    'Al cambiar a "Todas las Fechas Registradas" debe desactivar el límite de 30 tarjetas'
  );
  assert.match(
    source,
    /handleSelectYesterdayBackMode[\s\S]*setDateTo\(yesterdayCaracasYmd\)[\s\S]*setCardLimit\(0\)/,
    'El preset "Ayer hacia atrás" debe fijar dateTo = yesterdayCaracasYmd y cargar todas las tarjetas sin truncar'
  );
  assert.match(
    source,
    /const kpiStats = useMemo\(\(\) => \{[\s\S]*filteredUnboundedViewModels\.filter/,
    'Los KPIs superiores deben calcularse sobre filteredUnboundedViewModels y no sobre allViewModels sin filtrar'
  );

  // Verificación SSR básica
  const markup = renderToStaticMarkup(
    React.createElement(AttendanceEvidenceSubTab, {
      staffMembers: [],
      asistenciaJornadas: [],
      asistenciaEvidencias: [],
      legacyAttendanceRecords: [],
      searchQuery: '',
      onSearchQueryChange: () => {},
      onRefreshData: async () => {},
      onNotifyToast: () => {},
    })
  );
  assert.match(markup, /Ayer hacia atrás/);
  assert.match(markup, /Todas las Fechas Registradas/);
  assert.match(markup, /Resumen \(0\)/);
});
