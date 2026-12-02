-- =============================================================================
-- MIGRACIÓN: 20261213000200_desglose_makro_san_diego_y_fin_de_siglo.sql
-- OBJETIVO:
--   Desglosar `MAKRO SAN DIEGO Y FIN DE SIGLO` en dos tiendas independientes
--   dentro de la base de datos de Valencia / Región CENTRO (`public."Clientes"`),
--   conservando intactos todos los demás clientes existentes:
--     1. MAKRO SAN DIEGO    (código `MAKRO-SDG`)
--     2. MAKRO FIN DE SIGLO (código `MAKRO-FDS`)
--   Consolidando así las 8 tiendas oficiales de Makro en Valencia / CENTRO:
--     MAKRO URBINA, MAKRO ALTAGRACIAS CARACAS, MAKRO LA YAGUARA, MAKRO TURMERO,
--     MAKRO EL SAMAN, MAKRO NAGUANAGUA, MAKRO SAN DIEGO y MAKRO FIN DE SIGLO.
--
-- SEGURIDAD E IDEMPOTENCIA:
--   - Cero DDL destructivo y cero eliminación de filas.
--   - 100 % idempotente (UPDATE condicionado + INSERT ... WHERE NOT EXISTS).
--   - Mantiene RLS habilitado y cero acceso para rol anon.
-- =============================================================================

DO $$
DECLARE
  v_region_centro UUID;
  v_vend_oficina_centro UUID;
  v_tipi_cadenas_nacionales UUID;
  v_lipr_default UUID;
  v_esta_carabobo UUID;
  v_muni_san_diego UUID;
BEGIN
  IF to_regclass('public."Clientes"') IS NULL THEN
    RETURN;
  END IF;

  -- Reafirmar blindaje de permisos y RLS en public."Clientes"
  EXECUTE 'REVOKE ALL ON TABLE public."Clientes" FROM PUBLIC, anon';
  EXECUTE 'GRANT SELECT ON TABLE public."Clientes" TO authenticated';
  EXECUTE 'GRANT ALL ON TABLE public."Clientes" TO service_role';
  EXECUTE 'ALTER TABLE public."Clientes" ENABLE ROW LEVEL SECURITY';

  IF to_regclass('public."Regiones"') IS NOT NULL THEN
    SELECT id_regi INTO v_region_centro
    FROM public."Regiones"
    WHERE UPPER(BTRIM(regi_desd)) = 'CENTRO'
    LIMIT 1;
  END IF;

  IF to_regclass('public."Vendedores"') IS NOT NULL THEN
    SELECT id_vend INTO v_vend_oficina_centro
    FROM public."Vendedores"
    WHERE UPPER(BTRIM(vend_nomb)) = 'OFICINA CENTRO'
    LIMIT 1;
  END IF;

  IF to_regclass('public."Tipificacion_Clientes"') IS NOT NULL THEN
    SELECT id_tipi INTO v_tipi_cadenas_nacionales
    FROM public."Tipificacion_Clientes"
    WHERE UPPER(BTRIM(tipi_desc)) = 'TIENDAS CADENAS NACIONALES'
    LIMIT 1;
  END IF;

  SELECT id_lipr INTO v_lipr_default
  FROM public."Clientes"
  WHERE sucursal = 'CENTRO' AND id_lipr IS NOT NULL
  LIMIT 1;

  IF to_regclass('public."Estados"') IS NOT NULL THEN
    SELECT id_esta INTO v_esta_carabobo
    FROM public."Estados"
    WHERE UPPER(BTRIM(esta_desc)) = 'CARABOBO'
    LIMIT 1;
  END IF;

  IF to_regclass('public."Municipios"') IS NOT NULL AND v_esta_carabobo IS NOT NULL THEN
    SELECT id_muni INTO v_muni_san_diego
    FROM public."Municipios"
    WHERE id_esta = v_esta_carabobo AND UPPER(BTRIM(muni_desc)) = 'SAN DIEGO'
    LIMIT 1;
  END IF;

  -- 1. Renombrar la fila combinada `MAKRO SAN DIEGO Y FIN DE SIGLO` -> `MAKRO SAN DIEGO`
  --    preservando su `id_clie` original.
  UPDATE public."Clientes"
  SET clie_nomb = 'MAKRO SAN DIEGO',
      clie_rif = 'MAKRO-SDG',
      clie_acti = TRUE,
      sucursal = 'CENTRO'
  WHERE UPPER(BTRIM(COALESCE(clie_rif, ''))) = 'MAKRO-SDG'
     OR UPPER(BTRIM(COALESCE(clie_nomb, ''))) = 'MAKRO SAN DIEGO Y FIN DE SIGLO';

  IF v_region_centro IS NULL OR v_vend_oficina_centro IS NULL OR v_esta_carabobo IS NULL THEN
    RETURN;
  END IF;

  -- 2. Garantizar existencia idempotente de `MAKRO SAN DIEGO`
  INSERT INTO public."Clientes" (
    clie_rif,
    clie_nomb,
    id_esta,
    id_muni,
    id_vend,
    clie_regi,
    clie_acti,
    id_tipi,
    id_lipr,
    sucursal
  )
  SELECT
    'MAKRO-SDG',
    'MAKRO SAN DIEGO',
    v_esta_carabobo,
    v_muni_san_diego,
    v_vend_oficina_centro,
    v_region_centro,
    TRUE,
    v_tipi_cadenas_nacionales,
    v_lipr_default,
    'CENTRO'
  WHERE NOT EXISTS (
    SELECT 1
    FROM public."Clientes" existing
    WHERE UPPER(BTRIM(COALESCE(existing.clie_rif, ''))) = 'MAKRO-SDG'
       OR UPPER(BTRIM(COALESCE(existing.clie_nomb, ''))) = 'MAKRO SAN DIEGO'
  );

  -- 3. Insertar de forma idempotente `MAKRO FIN DE SIGLO` como tienda independiente
  INSERT INTO public."Clientes" (
    clie_rif,
    clie_nomb,
    id_esta,
    id_muni,
    id_vend,
    clie_regi,
    clie_acti,
    id_tipi,
    id_lipr,
    sucursal
  )
  SELECT
    'MAKRO-FDS',
    'MAKRO FIN DE SIGLO',
    v_esta_carabobo,
    v_muni_san_diego,
    v_vend_oficina_centro,
    v_region_centro,
    TRUE,
    v_tipi_cadenas_nacionales,
    v_lipr_default,
    'CENTRO'
  WHERE NOT EXISTS (
    SELECT 1
    FROM public."Clientes" existing
    WHERE UPPER(BTRIM(COALESCE(existing.clie_rif, ''))) = 'MAKRO-FDS'
       OR UPPER(BTRIM(COALESCE(existing.clie_nomb, ''))) = 'MAKRO FIN DE SIGLO'
  );
END $$;

NOTIFY pgrst, 'reload schema';
