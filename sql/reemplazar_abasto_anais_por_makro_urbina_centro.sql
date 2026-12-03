-- =============================================================================
-- MIGRACIÓN: 20261213000400_reemplazar_abasto_anais_por_makro_urbina_centro.sql
-- OBJETIVO:
--   Reemplazar de forma idempotente y exclusiva en la Región CENTRO todas las
--   apariciones del cliente fantasma "ABASTO ANAIS VI, C.A." (derivado de la
--   antigua autoselección del primer cliente alfabético en informes) por la
--   tienda oficial "MAKRO URBINA" en los 5 módulos operativos de informes:
--     1. public.inventory (store)
--     2. public.prices (store)
--     3. public.surveys (store)
--     4. public.asistencias_jornada (pdv_nombre)
--     5. public.asistencia_evidencias (pdv_nombre)
--
-- ALCANCE Y SEGURIDAD:
--   - No modifica ni elimina ningún cliente del catálogo maestro public."Clientes".
--   - No afecta ningún registro de la Región OCCIDENTE (sucursal = 'CENTRO' estricto).
--   - Cero DDL destructivo, cero DELETE, 100 % idempotente.
--   - Mantiene RLS habilitado y cero acceso para rol anon.
-- =============================================================================

DO $$
BEGIN
  -- 1. Inventario y Degustación (public.inventory)
  IF to_regclass('public.inventory') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE public.inventory FROM PUBLIC, anon';
    EXECUTE 'ALTER TABLE public.inventory ENABLE ROW LEVEL SECURITY';

    UPDATE public.inventory
    SET store = 'MAKRO URBINA'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) LIKE 'ABASTO%ANAIS%';
  END IF;

  -- 2. Comparativa de Precios (public.prices)
  IF to_regclass('public.prices') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE public.prices FROM PUBLIC, anon';
    EXECUTE 'ALTER TABLE public.prices ENABLE ROW LEVEL SECURITY';

    UPDATE public.prices
    SET store = 'MAKRO URBINA'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) LIKE 'ABASTO%ANAIS%';
  END IF;

  -- 3. Encuestas e Impulsos / Degustaciones (public.surveys)
  IF to_regclass('public.surveys') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE public.surveys FROM PUBLIC, anon';
    EXECUTE 'ALTER TABLE public.surveys ENABLE ROW LEVEL SECURITY';

    UPDATE public.surveys
    SET store = 'MAKRO URBINA'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) LIKE 'ABASTO%ANAIS%';
  END IF;

  -- 4. Cabeceras de Asistencia en PDV (public.asistencias_jornada)
  IF to_regclass('public.asistencias_jornada') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE public.asistencias_jornada FROM PUBLIC, anon';
    EXECUTE 'ALTER TABLE public.asistencias_jornada ENABLE ROW LEVEL SECURITY';

    UPDATE public.asistencias_jornada
    SET pdv_nombre = 'MAKRO URBINA'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(pdv_nombre, ''))) LIKE 'ABASTO%ANAIS%';
  END IF;

  -- 5. Evidencias Fotográficas de Asistencia (public.asistencia_evidencias)
  IF to_regclass('public.asistencia_evidencias') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE public.asistencia_evidencias FROM PUBLIC, anon';
    EXECUTE 'ALTER TABLE public.asistencia_evidencias ENABLE ROW LEVEL SECURITY';

    UPDATE public.asistencia_evidencias
    SET pdv_nombre = 'MAKRO URBINA'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(pdv_nombre, ''))) LIKE 'ABASTO%ANAIS%';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
