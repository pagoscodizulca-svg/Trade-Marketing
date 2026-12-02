import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { inferCanonicalSucursalFromText } from '../src/utils/regionalSyncClassifier';
import {
  PORTAL_ACTIVE_STORE_STORAGE_KEY,
  inferRegionFromText,
} from '../src/services/promotoraCampoService';

const ROOT_DIR = process.cwd();

const SEVEN_DELIMITED_MAKRO_STORES = [
  { code: 'MAKRO-URB', canonical: 'MAKRO URBINA', raw: 'Makro Urbina' },
  { code: 'MAKRO-ALT', canonical: 'MAKRO ALTAGRACIAS CARACAS', raw: 'Makro Altagracias Caracas' },
  { code: 'MAKRO-YAG', canonical: 'MAKRO LA YAGUARA', raw: 'Makro La Yaguara' },
  { code: 'MAKRO-TUR', canonical: 'MAKRO TURMERO', raw: 'Makro Turmero' },
  { code: 'MAKRO-SAM', canonical: 'MAKRO EL SAMAN', raw: 'Makro EL Saman' },
  { code: 'MAKRO-NAG', canonical: 'MAKRO NAGUANAGUA', raw: 'Makro Naguanagua' },
  {
    code: 'MAKRO-SDG',
    canonical: 'MAKRO SAN DIEGO Y FIN DE SIGLO',
    raw: 'Makro San Diego y Fin de siglo',
  },
] as const;

test('Valencia/Centro Makros — los 7 nombres delimitados clasifican determinísticamente en CENTRO', () => {
  for (const store of SEVEN_DELIMITED_MAKRO_STORES) {
    assert.equal(
      inferCanonicalSucursalFromText(store.raw),
      'CENTRO',
      `${store.raw} debe clasificar estrictamente en CENTRO`
    );
    assert.equal(
      inferCanonicalSucursalFromText(store.canonical),
      'CENTRO',
      `${store.canonical} debe clasificar estrictamente en CENTRO`
    );
  }
});

test('App de Promotoras — inferRegionFromText clasifica los 7 Makros y Gran Caracas/Centro en Valencia (jamás Occidente)', () => {
  assert.equal(inferRegionFromText('CENTRO', 'CAPITAL', 'DISTRITO CAPITAL · LIBERTADOR'), 'Valencia');
  assert.equal(inferRegionFromText('', 'CAPITAL', 'CARACAS'), 'Valencia');
  for (const store of SEVEN_DELIMITED_MAKRO_STORES) {
    assert.equal(
      inferRegionFromText('', '', store.canonical),
      'Valencia',
      `${store.canonical} debe clasificarse en región Valencia para promotoras`
    );
  }
  assert.equal(inferRegionFromText('OCCIDENTE', 'ZULIA', 'MARACAIBO'), 'Occidente');
});

test('Anti-regresión ABASTO ANAIS — PromotoraRutaPortalView jamás autoselecciona cls[0] alfabético', () => {
  const portalViewPath = path.join(ROOT_DIR, 'src', 'components', 'portal', 'PromotoraRutaPortalView.tsx');
  const source = fs.readFileSync(portalViewPath, 'utf8');

  assert.doesNotMatch(
    source,
    /setActiveStore\([^)]*cls\[0\]/,
    'PromotoraRutaPortalView no debe autoseleccionar cls[0] (previene asignación fantasma al 1er cliente alfabético como ABASTO ANAIS VI, C.A.)'
  );

  assert.equal(
    PORTAL_ACTIVE_STORE_STORAGE_KEY,
    'codizulca_portal_active_store_v3',
    'Debe incrementar la clave de localStorage a v3 para purgar valores legados contaminados por cls[0]'
  );

  const selectorPath = path.join(ROOT_DIR, 'src', 'components', 'portal', 'PortalCatalogSelectors.tsx');
  const selectorSource = fs.readFileSync(selectorPath, 'utf8');
  assert.match(selectorSource, /clearPortalActiveStore\(\)/, 'El botón limpiar debe purgar el PDV activo guardado');
  assert.match(selectorSource, /onChange\(''\)/, 'El botón limpiar debe vaciar el PDV seleccionado');
});

test('Migración SQL 20261213000100 — carga idempotente de los 7 Makros, espejo idéntico y cero DDL destructivo', () => {
  const migrationPath = path.join(
    ROOT_DIR,
    'supabase',
    'migrations',
    '20261213000100_cargar_siete_tiendas_makro_valencia_centro.sql'
  );
  const mirrorPath = path.join(ROOT_DIR, 'sql', 'cargar_siete_tiendas_makro_valencia_centro.sql');

  const migrationSql = fs.readFileSync(migrationPath, 'utf8');
  const mirrorSql = fs.readFileSync(mirrorPath, 'utf8');

  assert.equal(migrationSql, mirrorSql, 'El archivo en sql/ debe ser idéntico a supabase/migrations/');

  for (const store of SEVEN_DELIMITED_MAKRO_STORES) {
    assert.ok(migrationSql.includes(`'${store.code}'`), `Debe incluir código ${store.code}`);
    assert.ok(migrationSql.includes(`'${store.canonical}'`), `Debe incluir nombre ${store.canonical}`);
  }

  assert.match(migrationSql, /WHERE NOT EXISTS/i, 'La inserción debe ser 100% idempotente');
  assert.match(migrationSql, /SET search_path = public/i, 'La función SQL debe fijar search_path = public');
  assert.match(migrationSql, /REVOKE ALL[\s\S]*FROM PUBLIC,\s*anon/i, 'Debe revocar acceso de PUBLIC y anon');
  assert.match(migrationSql, /NOTIFY pgrst,\s*'reload schema'/i, 'Debe recargar caché de PostgREST');

  const executableSql = migrationSql
    .replace(/--[^\r\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  assert.doesNotMatch(executableSql, /\bDROP\s+TABLE\b/i, 'Prohibido DROP TABLE');
  assert.doesNotMatch(executableSql, /\bDROP\s+COLUMN\b/i, 'Prohibido DROP COLUMN');
  assert.doesNotMatch(executableSql, /\bTRUNCATE\b/i, 'Prohibido TRUNCATE');
  assert.doesNotMatch(executableSql, /\bDELETE\s+FROM\b/i, 'No debe eliminar ningún cliente existente de Valencia');
  assert.doesNotMatch(executableSql, /\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i, 'Prohibido desactivar RLS');
  assert.doesNotMatch(executableSql, /GRANT\s+[^;]+\s+TO\s+[^;]*\banon\b/i, 'Prohibido otorgar permisos a anon');
});
