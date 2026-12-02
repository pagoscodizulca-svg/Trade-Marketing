-- =============================================================================
-- MIGRACIÓN: 20261213000100_cargar_siete_tiendas_makro_valencia_centro.sql
-- OBJETIVO:
--   1. Delimitar y cargar exclusivamente las 7 tiendas oficiales de MAKRO
--      correspondientes a la operación de Valencia / Región CENTRO en
--      `public."Clientes"` sin modificar ni eliminar ningún otro cliente
--      existente en la base de datos:
--        - MAKRO URBINA
--        - MAKRO ALTAGRACIAS CARACAS
--        - MAKRO LA YAGUARA
--        - MAKRO TURMERO
--        - MAKRO EL SAMAN
--        - MAKRO NAGUANAGUA
--        - MAKRO SAN DIEGO Y FIN DE SIGLO
--   2. Ampliar `public.fn_inferir_sucursal_geografica(TEXT)` para que los 7
--      nombres delimitados de Makro (incluyendo "Makro Urbina", "Makro
--      Altagracias Caracas" y "Makro San Diego y Fin de siglo") clasifiquen
--      determinísticamente como 'CENTRO' y jamás queden huérfanos o en
--      'OCCIDENTE'.
--
-- SEGURIDAD E IDEMPOTENCIA:
--   - Cero DDL destructivo (sin DROP TABLE, DROP COLUMN ni TRUNCATE).
--   - 100 % idempotente (INSERT ... WHERE NOT EXISTS por código/nombre).
--   - Cero acceso anon en tablas operativas y RLS siempre habilitado.
-- =============================================================================

-- 1. Actualizar clasificador geográfico puro para cubrir los 7 nombres exactos de Makro (CENTRO)
CREATE OR REPLACE FUNCTION public.fn_inferir_sucursal_geografica(p_texto TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_txt TEXT;
  v_direct TEXT;
BEGIN
  v_direct := public.normalizar_sucursal_multisede(p_texto);
  IF v_direct IS NOT NULL THEN
    RETURN v_direct;
  END IF;

  v_txt := LOWER(
    TRANSLATE(
      BTRIM(COALESCE(p_texto, '')),
      'ÁÉÍÓÚÀÈÌÒÙÄËÏÖÜáéíóúàèìòùäëïöü',
      'AEIOUAEIOUAEIOUaeiouaeiouaeiou'
    )
  );
  IF v_txt = '' THEN
    RETURN NULL;
  END IF;

  -- Prioridad explícita sobre las 7 tiendas Makro de Valencia/Centro y municipios del eje Centro
  IF v_txt ~ '(makro\s+(urbina|la urbina|altagracias caracas|altagracias|altagracia|la yaguara|yaguara|turmero|el saman|saman|naguanagua|san diego y fin de siglo|san diego|fin de siglo|maracay|valencia|guarenas|charallave)|\m(san diego|fin de siglo|naguanagua|el saman|saman maracay|turmero|maracay|aragua|carabobo|valencia|guacara|tocuyito|los guayos|paraparal|puerto cabello|mariara|bejuma|moron|cagua|la victoria|villa de cura|santa cruz|palo negro|el limon|cojedes|san carlos|tinaquillo|guarico|caracas|distrito capital|miranda|la urbina|la yaguara|la guaira|vargas|tachira|san cristobal|merida|barinas|el vigia|andes|region centro|sucursal centro)\M)' THEN
    RETURN 'CENTRO';
  END IF;

  -- Coincidencias explícitas de Zulia y estados de Occidente
  IF v_txt ~ '(makro\s+(maracaibo|limpia|punto fijo|barquisimeto|cabimas)|\m(occidente|zulia|maracaibo|san francisco|cabimas|ciudad ojeda|lagunillas|machiques|la villa|mara|mojan|santa rita|costa oriental|cuatricentenario|varillal|la limpia|falcon|coro|punto fijo|paraguana|trujillo|valera|bocono|lara|barquisimeto|cabudare|carora|region occidente|sucursal occidente)\M)' THEN
    RETURN 'OCCIDENTE';
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_inferir_sucursal_geografica(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_inferir_sucursal_geografica(TEXT) TO authenticated, service_role;

-- 2. Carga idempotente de las 7 tiendas Makro delimitadas para Valencia / Región CENTRO
--    sin modificar ni eliminar ningún otro cliente en `public."Clientes"`.
DO $$
DECLARE
  v_region_centro UUID;
  v_vend_oficina_centro UUID;
  v_tipi_cadenas_nacionales UUID;
  v_lipr_default UUID;
  v_esta_dtto_capital UUID;
  v_muni_libertador_ccs UUID;
  v_esta_aragua UUID;
  v_muni_santiago_marino UUID;
  v_muni_girardot UUID;
  v_esta_carabobo UUID;
  v_muni_naguanagua UUID;
  v_muni_san_diego UUID;
  v_item RECORD;
BEGIN
  IF to_regclass('public."Clientes"') IS NULL THEN
    RETURN;
  END IF;

  -- Reafirmar blindaje de permisos y RLS en public."Clientes"
  EXECUTE 'REVOKE ALL ON TABLE public."Clientes" FROM PUBLIC, anon';
  EXECUTE 'GRANT SELECT ON TABLE public."Clientes" TO authenticated';
  EXECUTE 'GRANT ALL ON TABLE public."Clientes" TO service_role';
  EXECUTE 'ALTER TABLE public."Clientes" ENABLE ROW LEVEL SECURITY';

  -- Resolver llaves foráneas reales desde catálogos ERP existentes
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
    SELECT id_esta INTO v_esta_dtto_capital FROM public."Estados" WHERE UPPER(BTRIM(esta_desc)) = 'DISTRITO CAPITAL' LIMIT 1;
    SELECT id_esta INTO v_esta_aragua FROM public."Estados" WHERE UPPER(BTRIM(esta_desc)) = 'ARAGUA' LIMIT 1;
    SELECT id_esta INTO v_esta_carabobo FROM public."Estados" WHERE UPPER(BTRIM(esta_desc)) = 'CARABOBO' LIMIT 1;
  END IF;

  IF to_regclass('public."Municipios"') IS NOT NULL THEN
    SELECT id_muni INTO v_muni_libertador_ccs
    FROM public."Municipios"
    WHERE id_esta = v_esta_dtto_capital AND UPPER(BTRIM(muni_desc)) = 'LIBERTADOR'
    LIMIT 1;

    SELECT id_muni INTO v_muni_santiago_marino
    FROM public."Municipios"
    WHERE id_esta = v_esta_aragua AND UPPER(BTRIM(muni_desc)) LIKE 'SANTIAGO MARI%'
    LIMIT 1;

    SELECT id_muni INTO v_muni_girardot
    FROM public."Municipios"
    WHERE id_esta = v_esta_aragua AND UPPER(BTRIM(muni_desc)) = 'GIRARDOT'
    LIMIT 1;

    SELECT id_muni INTO v_muni_naguanagua
    FROM public."Municipios"
    WHERE id_esta = v_esta_carabobo AND UPPER(BTRIM(muni_desc)) = 'NAGUANAGUA'
    LIMIT 1;

    SELECT id_muni INTO v_muni_san_diego
    FROM public."Municipios"
    WHERE id_esta = v_esta_carabobo AND UPPER(BTRIM(muni_desc)) = 'SAN DIEGO'
    LIMIT 1;
  END IF;

  IF v_region_centro IS NULL OR v_vend_oficina_centro IS NULL THEN
    RETURN;
  END IF;

  -- Nota ERP: todos los clientes de Gran Caracas en Región CENTRO utilizan el estado
  -- `DISTRITO CAPITAL` (cuyo `id_regi` apunta a CENTRO) para que el trigger ERP mantenga
  -- `clie_regi = CENTRO` sin enviar el registro a cuarentena (`clie_regi IS NULL`).
  FOR v_item IN
    SELECT *
    FROM (
      VALUES
        ('MAKRO-URB', 'MAKRO URBINA', v_esta_dtto_capital, v_muni_libertador_ccs),
        ('MAKRO-ALT', 'MAKRO ALTAGRACIAS CARACAS', v_esta_dtto_capital, v_muni_libertador_ccs),
        ('MAKRO-YAG', 'MAKRO LA YAGUARA', v_esta_dtto_capital, v_muni_libertador_ccs),
        ('MAKRO-TUR', 'MAKRO TURMERO', v_esta_aragua, v_muni_santiago_marino),
        ('MAKRO-SAM', 'MAKRO EL SAMAN', v_esta_aragua, v_muni_girardot),
        ('MAKRO-NAG', 'MAKRO NAGUANAGUA', v_esta_carabobo, v_muni_naguanagua),
        ('MAKRO-SDG', 'MAKRO SAN DIEGO Y FIN DE SIGLO', v_esta_carabobo, v_muni_san_diego)
    ) AS t(clie_rif, clie_nomb, id_esta, id_muni)
  LOOP
    IF v_item.id_esta IS NULL THEN
      CONTINUE;
    END IF;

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
      v_item.clie_rif,
      v_item.clie_nomb,
      v_item.id_esta,
      v_item.id_muni,
      v_vend_oficina_centro,
      v_region_centro,
      TRUE,
      v_tipi_cadenas_nacionales,
      v_lipr_default,
      'CENTRO'
    WHERE NOT EXISTS (
      SELECT 1
      FROM public."Clientes" existing
      WHERE UPPER(BTRIM(COALESCE(existing.clie_rif, ''))) = UPPER(v_item.clie_rif)
         OR UPPER(BTRIM(COALESCE(existing.clie_nomb, ''))) = UPPER(v_item.clie_nomb)
    );
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
