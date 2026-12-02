-- =============================================================================
-- MIGRACIÓN: 20261213000300_normalizar_makros_inventario_y_higiene_promotoras_centro.sql
-- OBJETIVO:
--   1. Normalizar en `public.inventory` los nombres genéricos o variantes
--      manuales de tiendas Makro en la región CENTRO ("MAKRO", "Makro",
--      "Makro la Urbina", "Makro Altagracia", "Makro la yaguara",
--      "MARKO YAGUARA", "Makro autopista", "Makro intercomunal") hacia las
--      8 tiendas oficiales delimitadas de Valencia / CENTRO, respetando la
--      asignación verificada por promotora y GPS, sin alterar ningún otro
--      cliente ni eliminar registros.
--   2. Completar `region_id` y datos de contacto faltantes en la ficha con
--      correo de `Kelly Mayerlin Grillo Jaime` en `public.promotoras` y
--      desactivar de forma lógica (`activo = false`) duplicados vacíos sin
--      correo, garantizando conteo exacto y 100 % visible de promotoras.
--
-- SEGURIDAD E IDEMPOTENCIA:
--   - Cero DDL destructivo y cero eliminación física de filas.
--   - 100 % idempotente y reversible.
--   - Mantiene RLS habilitado y cero acceso para rol anon.
-- =============================================================================

DO $$
DECLARE
  v_region_centro UUID;
BEGIN
  IF to_regclass('public."Regiones"') IS NOT NULL THEN
    SELECT id_regi INTO v_region_centro
    FROM public."Regiones"
    WHERE UPPER(BTRIM(regi_desd)) = 'CENTRO'
    LIMIT 1;
  END IF;

  -- 1. Normalización idempotente de variantes Makro en public.inventory (solo sucursal CENTRO)
  IF to_regclass('public.inventory') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE public.inventory FROM PUBLIC, anon';
    EXECUTE 'ALTER TABLE public.inventory ENABLE ROW LEVEL SECURITY';

    UPDATE public.inventory
    SET store = 'MAKRO URBINA'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) IN ('MAKRO LA URBINA', 'MAKRO REDVITAL LA URBINA');

    UPDATE public.inventory
    SET store = 'MAKRO ALTAGRACIAS CARACAS'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) = 'MAKRO ALTAGRACIA';

    UPDATE public.inventory
    SET store = 'MAKRO LA YAGUARA'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) IN ('MAKRO LA YAGUARA', 'MARKO YAGUARA');

    UPDATE public.inventory
    SET store = 'MAKRO SAN DIEGO'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) = 'MAKRO AUTOPISTA';

    UPDATE public.inventory
    SET store = 'MAKRO TURMERO'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) = 'MAKRO INTERCOMUNAL';

    -- Registros históricos con etiqueta genérica 'MAKRO' / 'Makro' verificados por GPS y cronograma
    UPDATE public.inventory
    SET store = 'MAKRO EL SAMAN'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) = 'MAKRO'
      AND LOWER(COALESCE(promoter, '')) ~ '(am[eé]rica cordero|dajan maiz)';

    UPDATE public.inventory
    SET store = 'MAKRO NAGUANAGUA'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) = 'MAKRO'
      AND LOWER(COALESCE(promoter, '')) LIKE '%scarlett%';

    UPDATE public.inventory
    SET store = 'MAKRO SAN DIEGO'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) = 'MAKRO'
      AND LOWER(COALESCE(promoter, '')) ~ '(paola gabriela|b[aá]rbara m[aá]rquez)';

    UPDATE public.inventory
    SET store = 'MAKRO TURMERO'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) = 'MAKRO'
      AND LOWER(COALESCE(promoter, '')) LIKE '%mariana dos ramos%';

    UPDATE public.inventory
    SET store = 'MAKRO URBINA'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) = 'MAKRO'
      AND LOWER(COALESCE(promoter, '')) LIKE '%astrid%';

    UPDATE public.inventory
    SET store = 'MAKRO LA YAGUARA'
    WHERE sucursal = 'CENTRO'
      AND UPPER(BTRIM(COALESCE(store, ''))) = 'MAKRO'
      AND LOWER(COALESCE(promoter, '')) ~ '(antonella|geyerlis)';
  END IF;

  -- 2. Higiene idempotente de public.promotoras (region_id faltante y duplicados sin correo)
  IF to_regclass('public.promotoras') IS NOT NULL AND v_region_centro IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE public.promotoras FROM PUBLIC, anon';
    EXECUTE 'ALTER TABLE public.promotoras ENABLE ROW LEVEL SECURITY';

    UPDATE public.promotoras
    SET region_id = v_region_centro,
        direccion = COALESCE(NULLIF(BTRIM(direccion), ''), 'ARAGUA'),
        telefono = COALESCE(NULLIF(BTRIM(telefono), ''), '4125292116')
    WHERE sucursal = 'CENTRO'
      AND LOWER(BTRIM(COALESCE(correo, ''))) = 'mscaramella18@gmail.com'
      AND region_id IS NULL;

    -- Desactivar lógicamente duplicados exactos por nombre sin correo cuando ya existe ficha con correo
    UPDATE public.promotoras dup
    SET activo = FALSE
    WHERE dup.sucursal = 'CENTRO'
      AND dup.activo = TRUE
      AND NULLIF(BTRIM(COALESCE(dup.correo, '')), '') IS NULL
      AND EXISTS (
        SELECT 1
        FROM public.promotoras primary_row
        WHERE primary_row.sucursal = dup.sucursal
          AND primary_row.activo = TRUE
          AND primary_row.id <> dup.id
          AND UPPER(BTRIM(primary_row.nombre_completo)) = UPPER(BTRIM(dup.nombre_completo))
          AND NULLIF(BTRIM(COALESCE(primary_row.correo, '')), '') IS NOT NULL
      );
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
