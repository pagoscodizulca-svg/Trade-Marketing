-- ==============================================================================
-- MIGRACIÓN IDEMPOTENTE Y NO DESTRUCTIVA:
--   BLINDAJE MULTISEDE DE CONTRALORÍA (CENTRO | OCCIDENTE), SEGREGACIÓN DE
--   FUNCIONES EN RLS, ACTUALIZACIÓN DE RPCs AL DOMINIO CANÓNICO TEXT E ÍNDICES
--   COMPUESTOS DE RENDIMIENTO POR MÓDULO
--
-- Archivo: supabase/migrations/20261217000100_hardening_contraloria_multisede_e_indices.sql
--
-- Corrige:
--   1. Sobrecarga `public.tiene_acceso_sucursal(TEXT)` para compatibilidad total
--      tras la migración de columnas `sucursal` a TEXT ('CENTRO' | 'OCCIDENTE').
--   2. RPCs `rpc_crear_solicitud_contraloria`, `rpc_crear_requisicion_contraloria`,
--      `rpc_transicionar_requisicion_contraloria` y `rpc_emitir_paz_y_salvo`
--      alineados al dominio canónico ('CENTRO' | 'OCCIDENTE') con `SECURITY DEFINER`
--      y `SET search_path = public`.
--   3. Restaura Segregación de Funciones + RLS estricto (`ENABLE` + `FORCE`) en
--      las 8 tablas de Contraloría (revoca `DELETE` en tablas fiscales, restringe
--      lectura a Torre de Control y escritura de presupuestos/tarifario a
--      Contraloría / Super Admin).
--   4. Amplía `chk_contraloria_facturas_storage_path` y políticas `storage.objects`
--      para aceptar rutas canónicas `OCCIDENTE` / `CENTRO` junto con las históricas.
--   5. Crea índices compuestos multisede (`CREATE INDEX IF NOT EXISTS`) para
--      acelerar consultas paginadas y filtros por sucursal en todos los módulos.
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- 1. SOBRECARGA TEXT DE `public.tiene_acceso_sucursal(TEXT)`
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.tiene_acceso_sucursal(p_sucursal TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    (SELECT auth.uid()) IS NOT NULL
    AND (
      (SELECT public.es_admin_nacional())
      OR (
        public.normalizar_sucursal_multisede(p_sucursal) IS NOT NULL
        AND public.normalizar_sucursal_multisede(p_sucursal) = (SELECT public.obtener_mi_sucursal())
      )
    );
$$;

REVOKE ALL ON FUNCTION public.tiene_acceso_sucursal(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tiene_acceso_sucursal(TEXT) TO authenticated, service_role;

-- ==============================================================================
-- 2. TRIGGER CANÓNICO DE NORMALIZACIÓN DE SUCURSAL PARA TABLAS DE CONTRALORÍA
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.fn_trg_normalizar_sucursal_contraloria()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_norm TEXT;
  v_session_suc TEXT;
BEGIN
  v_norm := public.normalizar_sucursal_multisede(NEW.sucursal::text);
  IF v_norm IS NULL THEN
    v_session_suc := public.normalizar_sucursal_multisede((SELECT public.obtener_mi_sucursal()));
    v_norm := v_session_suc;
  END IF;

  IF v_norm IS NULL THEN
    RAISE EXCEPTION 'REGION_CONTEXT_REQUIRED: Debe indicar una sucursal válida (CENTRO u OCCIDENTE).'
      USING ERRCODE = '42501';
  END IF;

  NEW.sucursal := v_norm;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_trg_normalizar_sucursal_contraloria() FROM PUBLIC, anon;

DO $$
DECLARE
  v_tbl TEXT;
  v_contraloria_tables TEXT[] := ARRAY[
    'solicitudes_contraloria',
    'contraloria_requisiciones',
    'contraloria_conciliaciones',
    'contraloria_facturas',
    'certificados_paz_y_salvo',
    'campanas_trade',
    'presupuestos_trade',
    'tarifario_costos_trade'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_contraloria_tables LOOP
    IF to_regclass(format('public.%I', v_tbl)) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_aa_normalizar_sucursal_contraloria ON public.%I', v_tbl);
      EXECUTE format(
        'CREATE TRIGGER trg_aa_normalizar_sucursal_contraloria BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.fn_trg_normalizar_sucursal_contraloria()',
        v_tbl
      );
    END IF;
  END LOOP;
END
$$;

-- ==============================================================================
-- 3. RESTAURAR SEGREGACIÓN DE FUNCIONES Y RLS ESTRICTO EN LAS 8 TABLAS DE CONTRALORÍA
--    (Cero acceso a anon, cero acceso a promotoras/vendedores/clientes/choferes,
--     cero GRANT DELETE sobre tablas fiscales e inmutables)
-- ==============================================================================
DO $$
DECLARE
  v_tbl TEXT;
  v_pol RECORD;
  v_tables TEXT[] := ARRAY[
    'solicitudes_contraloria',
    'contraloria_requisiciones',
    'contraloria_conciliaciones',
    'contraloria_facturas',
    'certificados_paz_y_salvo',
    'campanas_trade',
    'presupuestos_trade',
    'tarifario_costos_trade'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    IF to_regclass(format('public.%I', v_tbl)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon', v_tbl);
      EXECUTE format('REVOKE DELETE ON TABLE public.%I FROM authenticated', v_tbl);
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', v_tbl);
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_tbl);

      FOR v_pol IN
        SELECT policyname
        FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_tbl
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_pol.policyname, v_tbl);
      END LOOP;
    END IF;
  END LOOP;
END
$$;

-- 3.1 `public.solicitudes_contraloria` (Torre lee; Coordinación/Admin radica; Contraloría/Admin resuelve)
DO $$
BEGIN
  IF to_regclass('public.solicitudes_contraloria') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.solicitudes_contraloria TO authenticated;

    DROP POLICY IF EXISTS solicitudes_contraloria_select_torre ON public.solicitudes_contraloria;
    CREATE POLICY solicitudes_contraloria_select_torre
      ON public.solicitudes_contraloria
      FOR SELECT
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS solicitudes_contraloria_insert_coord ON public.solicitudes_contraloria;
    CREATE POLICY solicitudes_contraloria_insert_coord
      ON public.solicitudes_contraloria
      FOR INSERT
      TO authenticated
      WITH CHECK (
        (SELECT public.is_coordinadora_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS solicitudes_contraloria_update_contraloria ON public.solicitudes_contraloria;
    CREATE POLICY solicitudes_contraloria_update_contraloria
      ON public.solicitudes_contraloria
      FOR UPDATE
      TO authenticated
      USING (
        (SELECT public.is_contraloria_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      )
      WITH CHECK (
        (SELECT public.is_contraloria_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );
  END IF;
END
$$;

-- 3.2 `public.campanas_trade` (Torre de Control lee/crea/actualiza dentro de su sede)
DO $$
BEGIN
  IF to_regclass('public.campanas_trade') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.campanas_trade TO authenticated;

    DROP POLICY IF EXISTS campanas_trade_select_sede ON public.campanas_trade;
    CREATE POLICY campanas_trade_select_sede
      ON public.campanas_trade
      FOR SELECT
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS campanas_trade_insert_torre ON public.campanas_trade;
    CREATE POLICY campanas_trade_insert_torre
      ON public.campanas_trade
      FOR INSERT
      TO authenticated
      WITH CHECK (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS campanas_trade_update_torre ON public.campanas_trade;
    CREATE POLICY campanas_trade_update_torre
      ON public.campanas_trade
      FOR UPDATE
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      )
      WITH CHECK (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );
  END IF;
END
$$;

-- 3.3 `public.presupuestos_trade` (Torre lee; SOLO Contraloría/Admin escribe)
DO $$
BEGIN
  IF to_regclass('public.presupuestos_trade') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.presupuestos_trade TO authenticated;

    DROP POLICY IF EXISTS presupuestos_trade_select_sede ON public.presupuestos_trade;
    CREATE POLICY presupuestos_trade_select_sede
      ON public.presupuestos_trade
      FOR SELECT
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS presupuestos_trade_write_contraloria_admin ON public.presupuestos_trade;
    CREATE POLICY presupuestos_trade_write_contraloria_admin
      ON public.presupuestos_trade
      FOR INSERT
      TO authenticated
      WITH CHECK (
        (SELECT public.is_contraloria_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS presupuestos_trade_update_contraloria_admin ON public.presupuestos_trade;
    CREATE POLICY presupuestos_trade_update_contraloria_admin
      ON public.presupuestos_trade
      FOR UPDATE
      TO authenticated
      USING (
        (SELECT public.is_contraloria_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      )
      WITH CHECK (
        (SELECT public.is_contraloria_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );
  END IF;
END
$$;

-- 3.4 `public.tarifario_costos_trade` (Torre lee; SOLO Contraloría/Admin escribe)
DO $$
BEGIN
  IF to_regclass('public.tarifario_costos_trade') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.tarifario_costos_trade TO authenticated;

    DROP POLICY IF EXISTS tarifario_costos_select_sede ON public.tarifario_costos_trade;
    CREATE POLICY tarifario_costos_select_sede
      ON public.tarifario_costos_trade
      FOR SELECT
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS tarifario_costos_insert_contraloria_admin ON public.tarifario_costos_trade;
    CREATE POLICY tarifario_costos_insert_contraloria_admin
      ON public.tarifario_costos_trade
      FOR INSERT
      TO authenticated
      WITH CHECK (
        (SELECT public.is_contraloria_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS tarifario_costos_update_contraloria_admin ON public.tarifario_costos_trade;
    CREATE POLICY tarifario_costos_update_contraloria_admin
      ON public.tarifario_costos_trade
      FOR UPDATE
      TO authenticated
      USING (
        (SELECT public.is_contraloria_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      )
      WITH CHECK (
        (SELECT public.is_contraloria_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );
  END IF;
END
$$;

-- 3.5 `public.contraloria_requisiciones` (Torre opera dentro de su sede; transiciones protegidas por trigger/RPC)
DO $$
BEGIN
  IF to_regclass('public.contraloria_requisiciones') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.contraloria_requisiciones TO authenticated;

    DROP POLICY IF EXISTS contraloria_requisiciones_select_sede ON public.contraloria_requisiciones;
    CREATE POLICY contraloria_requisiciones_select_sede
      ON public.contraloria_requisiciones
      FOR SELECT
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS contraloria_requisiciones_insert_torre ON public.contraloria_requisiciones;
    CREATE POLICY contraloria_requisiciones_insert_torre
      ON public.contraloria_requisiciones
      FOR INSERT
      TO authenticated
      WITH CHECK (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS contraloria_requisiciones_update_torre ON public.contraloria_requisiciones;
    CREATE POLICY contraloria_requisiciones_update_torre
      ON public.contraloria_requisiciones
      FOR UPDATE
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      )
      WITH CHECK (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );
  END IF;
END
$$;

-- 3.6 `public.contraloria_conciliaciones` (Torre opera mientras cerrada = false; cierre exclusivo vía RPC)
DO $$
BEGIN
  IF to_regclass('public.contraloria_conciliaciones') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.contraloria_conciliaciones TO authenticated;

    DROP POLICY IF EXISTS contraloria_conciliaciones_select_sede ON public.contraloria_conciliaciones;
    CREATE POLICY contraloria_conciliaciones_select_sede
      ON public.contraloria_conciliaciones
      FOR SELECT
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS contraloria_conciliaciones_insert_torre ON public.contraloria_conciliaciones;
    CREATE POLICY contraloria_conciliaciones_insert_torre
      ON public.contraloria_conciliaciones
      FOR INSERT
      TO authenticated
      WITH CHECK (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS contraloria_conciliaciones_update_torre ON public.contraloria_conciliaciones;
    CREATE POLICY contraloria_conciliaciones_update_torre
      ON public.contraloria_conciliaciones
      FOR UPDATE
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
        AND cerrada = false
      )
      WITH CHECK (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );
  END IF;
END
$$;

-- 3.7 `public.contraloria_facturas` (Torre lee/carga; SOLO Contraloría/Admin valida conformidad fiscal)
DO $$
BEGIN
  IF to_regclass('public.contraloria_facturas') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.contraloria_facturas TO authenticated;

    DROP POLICY IF EXISTS contraloria_facturas_select_sede ON public.contraloria_facturas;
    CREATE POLICY contraloria_facturas_select_sede
      ON public.contraloria_facturas
      FOR SELECT
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS contraloria_facturas_insert_torre ON public.contraloria_facturas;
    CREATE POLICY contraloria_facturas_insert_torre
      ON public.contraloria_facturas
      FOR INSERT
      TO authenticated
      WITH CHECK (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );

    DROP POLICY IF EXISTS contraloria_facturas_update_contraloria ON public.contraloria_facturas;
    CREATE POLICY contraloria_facturas_update_contraloria
      ON public.contraloria_facturas
      FOR UPDATE
      TO authenticated
      USING (
        (SELECT public.is_contraloria_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      )
      WITH CHECK (
        (SELECT public.is_contraloria_or_admin())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );
  END IF;
END
$$;

-- 3.8 `public.certificados_paz_y_salvo` (Inmutable: solo SELECT para Torre; inserción exclusiva vía RPC)
DO $$
BEGIN
  IF to_regclass('public.certificados_paz_y_salvo') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE ON TABLE public.certificados_paz_y_salvo FROM authenticated;
    GRANT SELECT ON TABLE public.certificados_paz_y_salvo TO authenticated;

    DROP POLICY IF EXISTS certificados_paz_y_salvo_select_sede ON public.certificados_paz_y_salvo;
    CREATE POLICY certificados_paz_y_salvo_select_sede
      ON public.certificados_paz_y_salvo
      FOR SELECT
      TO authenticated
      USING (
        (SELECT public.is_torre_control_viewer())
        AND (SELECT public.tiene_acceso_sucursal(sucursal::text))
      );
  END IF;
END
$$;

-- ==============================================================================
-- 4. STORAGE PATH CHECK + POLÍTICAS DE BUCKET PRIVADO `contraloria-facturas`
--    (Acepta OCCIDENTE y CENTRO canónicos + compatibilidad con rutas históricas)
-- ==============================================================================
DO $$
DECLARE
  v_con RECORD;
BEGIN
  IF to_regclass('public.contraloria_facturas') IS NOT NULL THEN
    FOR v_con IN
      SELECT c.conname
      FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = 'public.contraloria_facturas'::regclass
        AND c.contype = 'c'
        AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%storage_path%'
    LOOP
      EXECUTE format('ALTER TABLE public.contraloria_facturas DROP CONSTRAINT IF EXISTS %I', v_con.conname);
    END LOOP;

    ALTER TABLE public.contraloria_facturas
      DROP CONSTRAINT IF EXISTS chk_contraloria_facturas_storage_path;

    ALTER TABLE public.contraloria_facturas
      ADD CONSTRAINT chk_contraloria_facturas_storage_path
      CHECK (
        storage_path IS NULL
        OR storage_path ~ '^facturas/(OCCIDENTE|CENTRO|ZULIA|VALENCIA|ORIENTE|CAPITAL)/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.(pdf|jpg|png|webp)$'
      );
  END IF;

  IF to_regclass('storage.objects') IS NOT NULL THEN
    DROP POLICY IF EXISTS storage_contraloria_facturas_select ON storage.objects;
    CREATE POLICY storage_contraloria_facturas_select
      ON storage.objects
      FOR SELECT
      TO authenticated
      USING (
        bucket_id = 'contraloria-facturas'
        AND (storage.foldername(name))[1] = 'facturas'
        AND (SELECT public.is_torre_control_viewer())
        AND (
          (SELECT public.es_admin_nacional())
          OR public.normalizar_sucursal_multisede((storage.foldername(name))[2]) = (SELECT public.obtener_mi_sucursal())
        )
      );

    DROP POLICY IF EXISTS storage_contraloria_facturas_insert ON storage.objects;
    CREATE POLICY storage_contraloria_facturas_insert
      ON storage.objects
      FOR INSERT
      TO authenticated
      WITH CHECK (
        bucket_id = 'contraloria-facturas'
        AND (storage.foldername(name))[1] = 'facturas'
        AND (SELECT public.is_torre_control_viewer())
        AND (
          (SELECT public.es_admin_nacional())
          OR public.normalizar_sucursal_multisede((storage.foldername(name))[2]) = (SELECT public.obtener_mi_sucursal())
        )
      );
  END IF;
END
$$;

-- ==============================================================================
-- 5. RPCs DE CONTRALORÍA ALINEADOS AL DOMINIO CANÓNICO TEXT ('CENTRO' | 'OCCIDENTE')
-- ==============================================================================

-- 5.1 Alta atómica de Solicitud de Productos MP-07-XXXX
CREATE OR REPLACE FUNCTION public.rpc_crear_solicitud_contraloria(p_payload JSONB)
RETURNS public.solicitudes_contraloria
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := (SELECT auth.uid());
  v_code TEXT;
  v_items JSONB := COALESCE(p_payload -> 'items', '[]'::jsonb);
  v_total NUMERIC := COALESCE((p_payload ->> 'total_unidades')::numeric, 0);
  v_para TEXT := upper(btrim(COALESCE(p_payload ->> 'para_ser_utilizado', '')));
  v_is_national BOOLEAN := (SELECT public.es_admin_nacional());
  v_my_suc TEXT := public.normalizar_sucursal_multisede((SELECT public.obtener_mi_sucursal()));
  v_req_suc TEXT := public.normalizar_sucursal_multisede(p_payload ->> 'sucursal');
  v_sucursal TEXT;
  v_row public.solicitudes_contraloria;
BEGIN
  IF v_uid IS NULL OR NOT public.is_coordinadora_or_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN_ROLE: Solo Coordinación Trade o Super Admin puede radicar solicitudes a Contraloría.'
      USING ERRCODE = '42501';
  END IF;

  IF length(v_para) < 2 THEN
    RAISE EXCEPTION 'INVALID_PARA_SER_UTILIZADO: El campo para_ser_utilizado es obligatorio.'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(v_items) <> 'array' OR jsonb_array_length(v_items) = 0 THEN
    RAISE EXCEPTION 'INVALID_ITEMS: Debe incluir al menos un ítem de producto válido.'
      USING ERRCODE = '22023';
  END IF;

  IF NOT v_is_national THEN
    IF v_my_suc IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN_BRANCH: Tu perfil no tiene una sucursal operativa asignada.'
        USING ERRCODE = '42501';
    END IF;
    IF v_req_suc IS NOT NULL AND v_req_suc <> v_my_suc THEN
      RAISE EXCEPTION 'FORBIDDEN_BRANCH: Tu perfil pertenece a % y no puede radicar solicitudes en %.', v_my_suc, v_req_suc
        USING ERRCODE = '42501';
    END IF;
    v_sucursal := v_my_suc;
  ELSE
    v_sucursal := COALESCE(v_req_suc, v_my_suc);
  END IF;

  IF v_sucursal IS NULL OR v_sucursal NOT IN ('CENTRO', 'OCCIDENTE') THEN
    RAISE EXCEPTION 'REGION_CONTEXT_REQUIRED: Debe especificar una sucursal operativa válida (CENTRO u OCCIDENTE).'
      USING ERRCODE = '42501';
  END IF;

  v_code := public.fn_generar_correlativo_mp07();

  INSERT INTO public.solicitudes_contraloria (
    codigo_correlativo,
    fecha_solicitud,
    fecha_iso,
    dirigido_a,
    para_ser_utilizado,
    items,
    total_unidades,
    observacion,
    solicitado_por,
    firma_digital_texto,
    firma_digital_imagen,
    departamento_solicitante,
    estado,
    leido_contraloria,
    sucursal
  )
  VALUES (
    v_code,
    COALESCE(NULLIF(btrim(p_payload ->> 'fecha_solicitud'), ''), to_char(CURRENT_DATE, 'DD/MM/YYYY')),
    COALESCE(NULLIF(btrim(p_payload ->> 'fecha_iso'), ''), to_char(CURRENT_DATE, 'YYYY-MM-DD')),
    upper(COALESCE(NULLIF(btrim(p_payload ->> 'dirigido_a'), ''), 'CONTRALORÍA')),
    v_para,
    v_items,
    GREATEST(0, v_total),
    upper(btrim(COALESCE(p_payload ->> 'observacion', ''))),
    COALESCE(NULLIF(btrim(p_payload ->> 'solicitado_por'), ''), 'Jefatura Trade Marketing'),
    NULLIF(btrim(p_payload ->> 'firma_digital_texto'), ''),
    NULLIF(btrim(p_payload ->> 'firma_digital_imagen'), ''),
    upper(COALESCE(NULLIF(btrim(p_payload ->> 'departamento_solicitante'), ''), 'MERCADEO Y PUBLICIDAD')),
    'PENDIENTE_APROBACION',
    false,
    v_sucursal
  )
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_crear_solicitud_contraloria(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_crear_solicitud_contraloria(JSONB) TO authenticated, service_role;

-- 5.2 Alta atómica de Requisición (8 etapas) + Conciliación inicial emparejada
CREATE OR REPLACE FUNCTION public.rpc_crear_requisicion_contraloria(p_payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := (SELECT auth.uid());
  v_rol TEXT := public.obtener_mi_rol();
  v_is_national BOOLEAN := (SELECT public.es_admin_nacional());
  v_my_suc TEXT := public.normalizar_sucursal_multisede((SELECT public.obtener_mi_sucursal()));
  v_req_suc TEXT := public.normalizar_sucursal_multisede(p_payload ->> 'sucursal');
  v_target_suc TEXT;
  v_code TEXT;
  v_estado_inicial TEXT;
  v_items JSONB := COALESCE(p_payload -> 'items', '[]'::jsonb);
  v_total_units NUMERIC(12, 2) := COALESCE((p_payload ->> 'total_unidades')::numeric, 0);
  v_est_cost NUMERIC(14, 2) := COALESCE((p_payload ->> 'costo_estimado_usd')::numeric, 0);
  v_req public.contraloria_requisiciones;
  v_conc public.contraloria_conciliaciones;
  v_first_prod TEXT := '';
BEGIN
  IF v_uid IS NULL OR v_rol NOT IN ('super_admin', 'coordinacion', 'contraloria') THEN
    RAISE EXCEPTION 'FORBIDDEN_ROLE: Solo Torre de Control / Contraloría puede crear requisiciones.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT v_is_national THEN
    IF v_my_suc IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN_BRANCH: Tu perfil no posee una sucursal operativa asignada.'
        USING ERRCODE = '42501';
    END IF;
    IF v_req_suc IS NOT NULL AND v_req_suc <> v_my_suc THEN
      RAISE EXCEPTION 'FORBIDDEN_BRANCH: No tienes permiso para crear requisiciones en la sede %.', v_req_suc
        USING ERRCODE = '42501';
    END IF;
    v_target_suc := v_my_suc;
  ELSE
    v_target_suc := COALESCE(v_req_suc, v_my_suc);
  END IF;

  IF v_target_suc IS NULL OR v_target_suc NOT IN ('CENTRO', 'OCCIDENTE') THEN
    RAISE EXCEPTION 'REGION_CONTEXT_REQUIRED: Debe seleccionar una sucursal operativa activa (CENTRO u OCCIDENTE) para crear requisiciones.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.tiene_acceso_sucursal(v_target_suc) THEN
    RAISE EXCEPTION 'FORBIDDEN_BRANCH: No tienes permiso para crear requisiciones en la sede %.', v_target_suc
      USING ERRCODE = '42501';
  END IF;

  v_code := upper(btrim(COALESCE(p_payload ->> 'codigo_correlativo', '')));
  IF v_code = '' OR v_code = 'AUTO' THEN
    v_code := public.fn_generar_correlativo_mp07();
  END IF;

  v_estado_inicial := CASE
    WHEN upper(btrim(COALESCE(p_payload ->> 'estado', ''))) = 'BORRADOR' THEN 'BORRADOR'
    ELSE 'VALIDACION_COMERCIAL'
  END;

  PERFORM set_config('codizulca.workflow_rpc', '1', true);

  INSERT INTO public.contraloria_requisiciones (
    codigo_correlativo,
    solicitud_origen_id,
    campana_id,
    presupuesto_id,
    fecha_solicitud,
    fecha_iso,
    departamento_destino,
    proposito_campana,
    departamento_solicitante,
    solicitante_uid,
    solicitante_nombre,
    destinatario_facturacion,
    destino_despacho,
    observaciones,
    categoria_presupuesto,
    tope_presupuesto_usd,
    estado,
    items,
    total_unidades,
    costo_estimado_usd,
    sucursal
  )
  VALUES (
    v_code,
    CASE WHEN (p_payload ->> 'solicitud_origen_id') ~ '^[0-9a-fA-F-]{36}$'
         THEN (p_payload ->> 'solicitud_origen_id')::uuid ELSE NULL END,
    CASE WHEN (p_payload ->> 'campana_id') ~ '^[0-9a-fA-F-]{36}$'
         THEN (p_payload ->> 'campana_id')::uuid ELSE NULL END,
    CASE WHEN (p_payload ->> 'presupuesto_id') ~ '^[0-9a-fA-F-]{36}$'
         THEN (p_payload ->> 'presupuesto_id')::uuid ELSE NULL END,
    COALESCE(NULLIF(btrim(p_payload ->> 'fecha_solicitud'), ''), to_char(CURRENT_DATE, 'DD/MM/YYYY')),
    COALESCE(NULLIF(btrim(p_payload ->> 'fecha_iso'), '')::date, CURRENT_DATE),
    COALESCE(NULLIF(btrim(p_payload ->> 'departamento_destino'), ''), 'CONTRALORÍA'),
    COALESCE(NULLIF(btrim(p_payload ->> 'proposito_campana'), ''), 'Activación Trade Marketing'),
    COALESCE(NULLIF(btrim(p_payload ->> 'departamento_solicitante'), ''), 'MERCADEO Y PUBLICIDAD'),
    v_uid,
    COALESCE(NULLIF(btrim(p_payload ->> 'solicitante_nombre'), ''), 'Trade Marketing'),
    COALESCE(NULLIF(btrim(p_payload ->> 'destinatario_facturacion'), ''), 'Facturación / Almacén Codizulca'),
    COALESCE(NULLIF(btrim(p_payload ->> 'destino_despacho'), ''), 'Despacho Operativo Trade Marketing'),
    COALESCE(btrim(p_payload ->> 'observaciones'), ''),
    COALESCE(NULLIF(btrim(p_payload ->> 'categoria_presupuesto'), ''), 'Activación BTL - Trade Marketing'),
    GREATEST(v_est_cost, COALESCE((p_payload ->> 'tope_presupuesto_usd')::numeric, v_est_cost)),
    v_estado_inicial,
    v_items,
    GREATEST(0, v_total_units),
    GREATEST(0, v_est_cost),
    v_target_suc
  )
  RETURNING * INTO v_req;

  IF jsonb_typeof(v_items) = 'array' AND jsonb_array_length(v_items) > 0 THEN
    v_first_prod := COALESCE(v_items -> 0 ->> 'productName', v_items -> 0 ->> 'producto', '');
  END IF;

  INSERT INTO public.contraloria_conciliaciones (
    requisicion_id,
    codigo_correlativo,
    producto_principal,
    unidades_entregadas,
    unidades_degustadas,
    unidades_devueltas,
    fondo_asignado_usd,
    sucursal
  )
  VALUES (
    v_req.id,
    v_req.codigo_correlativo,
    COALESCE(NULLIF(v_first_prod, ''), v_req.proposito_campana),
    v_req.total_unidades,
    0,
    0,
    0,
    v_req.sucursal
  )
  RETURNING * INTO v_conc;

  RETURN jsonb_build_object(
    'ok', true,
    'requisicion', to_jsonb(v_req),
    'conciliacion', to_jsonb(v_conc)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_crear_requisicion_contraloria(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_crear_requisicion_contraloria(JSONB) TO authenticated, service_role;

-- 5.3 Transición de etapas con Segregación de Funciones en BD y acceso multisede TEXT
CREATE OR REPLACE FUNCTION public.rpc_transicionar_requisicion_contraloria(
  p_requisicion_id UUID,
  p_estado_destino TEXT,
  p_justificacion TEXT DEFAULT '',
  p_comentarios TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := (SELECT auth.uid());
  v_rol TEXT := public.obtener_mi_rol();
  v_actor_name TEXT;
  v_req public.contraloria_requisiciones;
  v_dest TEXT := upper(btrim(COALESCE(p_estado_destino, '')));
  v_note TEXT := btrim(COALESCE(NULLIF(btrim(p_justificacion), ''), p_comentarios, ''));
  v_stamp JSONB;
  v_has_pys BOOLEAN;
  v_updated public.contraloria_requisiciones;
BEGIN
  IF v_uid IS NULL OR v_rol NOT IN ('super_admin', 'coordinacion', 'contraloria') THEN
    RAISE EXCEPTION 'FORBIDDEN_ROLE: No tienes autorización sobre el flujo de Contraloría.'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_req
  FROM public.contraloria_requisiciones
  WHERE id = p_requisicion_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REQUISITION_NOT_FOUND: Requisición no encontrada.'
      USING ERRCODE = 'P0002';
  END IF;

  IF NOT public.tiene_acceso_sucursal(v_req.sucursal::text) THEN
    RAISE EXCEPTION 'FORBIDDEN_BRANCH: No puedes operar requisiciones de otra sucursal.'
      USING ERRCODE = '42501';
  END IF;

  IF v_req.estado IN ('CONCILIADO_CERRADO', 'RECHAZADO') THEN
    RAISE EXCEPTION 'TERMINAL_STATE: La requisición % se encuentra en estado terminal (%).', v_req.codigo_correlativo, v_req.estado
      USING ERRCODE = '23514';
  END IF;

  IF v_req.estado = 'BORRADOR' AND v_dest = 'VALIDACION_COMERCIAL' THEN
    IF v_rol NOT IN ('coordinacion', 'super_admin') THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: Solo Coordinación Trade o Super Admin puede radicar a Validación Comercial.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_req.estado = 'AJUSTE_SOLICITADO' AND v_dest = 'VALIDACION_COMERCIAL' THEN
    IF v_rol NOT IN ('coordinacion', 'super_admin') THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: Solo Coordinación Trade o Super Admin puede reenviar tras ajuste.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_req.estado = 'VALIDACION_COMERCIAL' AND v_dest IN ('REVISION_FINANCIERA', 'AJUSTE_SOLICITADO') THEN
    IF v_rol NOT IN ('coordinacion', 'super_admin') THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: La Validación Comercial corresponde a Coordinación Trade o Super Admin.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_req.estado = 'REVISION_FINANCIERA' AND v_dest IN ('APROBADO_CONTRALORIA', 'RECHAZADO', 'AJUSTE_SOLICITADO') THEN
    IF v_rol NOT IN ('contraloria', 'super_admin') THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: Solo Contraloría Interna o Super Admin puede aprobar o rechazar en Revisión Financiera.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_req.estado = 'APROBADO_CONTRALORIA' AND v_dest = 'DESPACHADO_ALMACEN' THEN
    IF v_rol NOT IN ('coordinacion', 'contraloria', 'super_admin') THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: Rol sin permiso para confirmar Despacho de Almacén.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_req.estado = 'DESPACHADO_ALMACEN' AND v_dest = 'EN_EJECUCION' THEN
    IF v_rol NOT IN ('coordinacion', 'super_admin') THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: Solo Coordinación Trade o Super Admin puede iniciar ejecución en PDVs.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_req.estado = 'EN_EJECUCION' AND v_dest = 'RENDICION_PENDIENTE' THEN
    IF v_rol NOT IN ('coordinacion', 'super_admin') THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: Solo Coordinación Trade o Super Admin puede pasar a Rendición Pendiente.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_req.estado = 'RENDICION_PENDIENTE' AND v_dest = 'CONCILIADO_CERRADO' THEN
    IF v_rol NOT IN ('contraloria', 'super_admin') THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: Solo Contraloría Interna o Super Admin puede cerrar definitivamente una requisición.'
        USING ERRCODE = '42501';
    END IF;
    SELECT EXISTS(
      SELECT 1 FROM public.certificados_paz_y_salvo WHERE requisicion_id = v_req.id
    ) INTO v_has_pys;
    IF NOT v_has_pys THEN
      RAISE EXCEPTION 'PAZ_Y_SALVO_REQUIRED: Debe emitir el certificado de Paz y Salvo (rpc_emitir_paz_y_salvo) para cerrar definitivamente.'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'INVALID_WORKFLOW_TRANSITION: Transición no permitida de % hacia %.', v_req.estado, v_dest
      USING ERRCODE = '23514';
  END IF;

  SELECT COALESCE(NULLIF(btrim(full_name), ''), email, v_rol)
  INTO v_actor_name
  FROM public.profiles
  WHERE id = v_uid;

  v_stamp := jsonb_build_object(
    'uid', v_uid,
    'name', COALESCE(v_actor_name, v_rol),
    'role', v_rol,
    'date', to_char(now() AT TIME ZONE 'America/Caracas', 'DD/MM/YYYY HH24:MI:SS'),
    'comments', v_note
  );

  PERFORM set_config('codizulca.workflow_rpc', '1', true);

  UPDATE public.contraloria_requisiciones
  SET
    estado = v_dest,
    aprobador_comercial = CASE WHEN v_dest = 'REVISION_FINANCIERA' THEN v_stamp ELSE aprobador_comercial END,
    auditor_financiero = CASE WHEN v_dest IN ('APROBADO_CONTRALORIA', 'RECHAZADO', 'AJUSTE_SOLICITADO') AND v_req.estado = 'REVISION_FINANCIERA' THEN v_stamp ELSE auditor_financiero END,
    aprobador_final = CASE WHEN v_dest IN ('APROBADO_CONTRALORIA', 'CONCILIADO_CERRADO') THEN v_stamp ELSE aprobador_final END,
    motivo_rechazo = CASE WHEN v_dest = 'RECHAZADO' THEN COALESCE(NULLIF(v_note, ''), 'Rechazado por Contraloría Interna.') ELSE motivo_rechazo END,
    updated_at = now()
  WHERE id = v_req.id
  RETURNING * INTO v_updated;

  RETURN jsonb_build_object(
    'ok', true,
    'estado_anterior', v_req.estado,
    'estado_actual', v_updated.estado,
    'requisicion', to_jsonb(v_updated)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_transicionar_requisicion_contraloria(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_transicionar_requisicion_contraloria(UUID, TEXT, TEXT, TEXT) TO authenticated, service_role;

-- 5.4 Emisión de Paz y Salvo con SHA-256 en servidor (`pgcrypto`) y acceso TEXT
CREATE OR REPLACE FUNCTION public.rpc_emitir_paz_y_salvo(
  p_requisicion_id UUID,
  p_notas_cierre TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := (SELECT auth.uid());
  v_rol TEXT := public.obtener_mi_rol();
  v_actor_name TEXT;
  v_req public.contraloria_requisiciones;
  v_conc public.contraloria_conciliaciones;
  v_unvalidated_count INTEGER := 0;
  v_facturas_json JSONB := '[]'::jsonb;
  v_now TIMESTAMPTZ := now();
  v_cert_code TEXT;
  v_notes TEXT;
  v_canonical JSONB;
  v_sha256 TEXT;
  v_cert public.certificados_paz_y_salvo;
  v_req_closed public.contraloria_requisiciones;
  v_conc_closed public.contraloria_conciliaciones;
BEGIN
  IF v_uid IS NULL OR NOT public.is_contraloria_or_admin() THEN
    RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: Solo Contraloría Interna o Super Admin puede emitir y sellar un Paz y Salvo.'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_req
  FROM public.contraloria_requisiciones
  WHERE id = p_requisicion_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REQUISITION_NOT_FOUND: Requisición no encontrada.'
      USING ERRCODE = 'P0002';
  END IF;

  IF NOT public.tiene_acceso_sucursal(v_req.sucursal::text) THEN
    RAISE EXCEPTION 'FORBIDDEN_BRANCH: No tienes permiso para emitir Paz y Salvo en otra sede.'
      USING ERRCODE = '42501';
  END IF;

  IF v_req.estado = 'RECHAZADO' THEN
    RAISE EXCEPTION 'REJECTED_REQUISITION: No se puede emitir Paz y Salvo sobre una requisición rechazada.'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_conc
  FROM public.contraloria_conciliaciones
  WHERE requisicion_id = v_req.id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RECONCILIATION_NOT_FOUND: No existe registro de conciliación para la requisición %.', v_req.codigo_correlativo
      USING ERRCODE = 'P0002';
  END IF;

  IF v_conc.cerrada = true OR v_req.paz_y_salvo_id IS NOT NULL THEN
    RAISE EXCEPTION 'PAZ_Y_SALVO_ALREADY_ISSUED: Ya existe un certificado Paz y Salvo inmutable para %.', v_req.codigo_correlativo
      USING ERRCODE = '23505';
  END IF;

  IF (v_conc.unidades_entregadas - (v_conc.unidades_degustadas + v_conc.unidades_devueltas)) <> 0 THEN
    RAISE EXCEPTION 'VARIANCE_BLOCK: No se puede emitir Paz y Salvo con una diferencia física de % unidades sin justificar.',
      (v_conc.unidades_entregadas - (v_conc.unidades_degustadas + v_conc.unidades_devueltas))
      USING ERRCODE = '23514';
  END IF;

  SELECT COUNT(*) INTO v_unvalidated_count
  FROM public.contraloria_facturas
  WHERE conciliacion_id = v_conc.id
    AND validada_contraloria = false;

  IF v_unvalidated_count > 0 THEN
    RAISE EXCEPTION 'UNVALIDATED_INVOICES: Existen % factura(s) fiscal(es) sin conformidad de Contraloría.', v_unvalidated_count
      USING ERRCODE = '23514';
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', f.id,
        'numero_factura', f.numero_factura,
        'rif_proveedor', f.rif_proveedor,
        'total_usd', f.total_usd,
        'archivo_sha256_hex', f.archivo_sha256_hex
      )
      ORDER BY f.id
    ),
    '[]'::jsonb
  )
  INTO v_facturas_json
  FROM public.contraloria_facturas f
  WHERE f.conciliacion_id = v_conc.id;

  SELECT COALESCE(NULLIF(btrim(full_name), ''), email, v_rol)
  INTO v_actor_name
  FROM public.profiles
  WHERE id = v_uid;

  v_cert_code := 'PYS-' || v_req.codigo_correlativo;
  v_notes := COALESCE(
    NULLIF(btrim(p_notas_cierre), ''),
    'Conciliación conforme y auditada para solicitud ' || v_req.codigo_correlativo || '.'
  );

  v_canonical := jsonb_build_object(
    'schema', 'codizulca.paz_y_salvo.v1',
    'codigo_certificado', v_cert_code,
    'requisicion_id', v_req.id,
    'conciliacion_id', v_conc.id,
    'codigo_correlativo', v_req.codigo_correlativo,
    'sucursal', v_req.sucursal::text,
    'unidades_entregadas', v_conc.unidades_entregadas,
    'unidades_degustadas', v_conc.unidades_degustadas,
    'unidades_devueltas', v_conc.unidades_devueltas,
    'acta_devolucion_almacen', v_conc.acta_devolucion_almacen,
    'fondo_asignado_usd', v_conc.fondo_asignado_usd,
    'total_gastos_reportados_usd', v_conc.total_gastos_reportados_usd,
    'saldo_favor_usd', v_conc.fondo_asignado_usd - v_conc.total_gastos_reportados_usd,
    'facturas_validadas', v_facturas_json,
    'emitido_por_uid', v_uid,
    'emitido_por_rol', v_rol,
    'emitido_en', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'notas_cierre', v_notes
  );

  v_sha256 := encode(digest(convert_to(v_canonical::text, 'UTF8'), 'sha256'), 'hex');

  INSERT INTO public.certificados_paz_y_salvo (
    codigo_certificado,
    requisicion_id,
    conciliacion_id,
    codigo_correlativo,
    payload_canonico,
    sha256_hash,
    emitido_por_uid,
    emitido_por_nombre,
    emitido_por_rol,
    emitido_en,
    notas_cierre,
    sucursal
  )
  VALUES (
    v_cert_code,
    v_req.id,
    v_conc.id,
    v_req.codigo_correlativo,
    v_canonical,
    v_sha256,
    v_uid,
    COALESCE(v_actor_name, v_rol),
    v_rol,
    v_now,
    v_notes,
    v_req.sucursal
  )
  RETURNING * INTO v_cert;

  PERFORM set_config('codizulca.workflow_rpc', '1', true);

  UPDATE public.contraloria_conciliaciones
  SET
    notas_auditoria = v_notes,
    cerrada = true,
    cerrada_en = v_now,
    cerrada_por_uid = v_uid,
    updated_at = v_now
  WHERE id = v_conc.id
  RETURNING * INTO v_conc_closed;

  UPDATE public.contraloria_requisiciones
  SET
    estado = 'CONCILIADO_CERRADO',
    paz_y_salvo_id = v_cert.id,
    aprobador_final = jsonb_build_object(
      'uid', v_uid,
      'name', COALESCE(v_actor_name, v_rol),
      'role', v_rol,
      'date', to_char(v_now AT TIME ZONE 'America/Caracas', 'DD/MM/YYYY HH24:MI:SS'),
      'comments', v_notes
    ),
    updated_at = v_now
  WHERE id = v_req.id
  RETURNING * INTO v_req_closed;

  RETURN jsonb_build_object(
    'ok', true,
    'certificado', to_jsonb(v_cert),
    'conciliacion', to_jsonb(v_conc_closed),
    'requisicion', to_jsonb(v_req_closed)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_emitir_paz_y_salvo(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_emitir_paz_y_salvo(UUID, TEXT) TO authenticated, service_role;

-- ==============================================================================
-- 6. ÍNDICES COMPUESTOS MULTISEDE PARA OPTIMIZACIÓN DE CONSULTAS POR MÓDULO
-- ==============================================================================
DO $$
BEGIN
  IF to_regclass('public.solicitudes_contraloria') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_solicitudes_contraloria_sucursal_estado_created
      ON public.solicitudes_contraloria (sucursal, estado, created_at DESC);
  END IF;

  IF to_regclass('public.contraloria_requisiciones') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_contraloria_req_sucursal_created
      ON public.contraloria_requisiciones (sucursal, created_at DESC);
  END IF;

  IF to_regclass('public.contraloria_conciliaciones') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_contraloria_conc_sucursal_updated
      ON public.contraloria_conciliaciones (sucursal, updated_at DESC);
  END IF;

  IF to_regclass('public.contraloria_facturas') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_contraloria_fact_sucursal_created
      ON public.contraloria_facturas (sucursal, created_at DESC);
  END IF;

  IF to_regclass('public.certificados_paz_y_salvo') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_certificados_pys_sucursal_emitido
      ON public.certificados_paz_y_salvo (sucursal, emitido_en DESC);
  END IF;

  IF to_regclass('public.surveys') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_surveys_sucursal_type_hist_created
      ON public.surveys (sucursal, type, en_historial, created_at DESC);
  END IF;

  IF to_regclass('public.cronograma_degustaciones') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_cronograma_sucursal_hist_fecha
      ON public.cronograma_degustaciones (sucursal, en_historial, fecha DESC);
  END IF;

  IF to_regclass('public.rutas_promotoras') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_rutas_promotoras_sucursal_estado_fecha
      ON public.rutas_promotoras (sucursal, estado_ruta, fecha);
  END IF;

  IF to_regclass('public.prices') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_prices_sucursal_date
      ON public.prices (sucursal, date DESC);
  END IF;

  IF to_regclass('public.inventory') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_inventory_sucursal_date
      ON public.inventory (sucursal, date DESC);
  END IF;

  IF to_regclass('public.material_pop_inventario') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_material_pop_inv_sucursal_nombre
      ON public.material_pop_inventario (sucursal, nombre);
  END IF;

  IF to_regclass('public.material_pop_entregas') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_material_pop_ent_sucursal_created
      ON public.material_pop_entregas (sucursal, created_at DESC);
  END IF;

  IF to_regclass('public.incidencias_pdv') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_incidencias_pdv_sucursal_created
      ON public.incidencias_pdv (sucursal, created_at DESC);
  END IF;

  IF to_regclass('public.audit_logs') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_audit_logs_region_created
      ON public.audit_logs (region_id, created_at DESC);
  END IF;

  IF to_regclass('public.discrepancy_alerts') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_discrepancy_alerts_region_status_created
      ON public.discrepancy_alerts (region_id, status, created_at DESC);
  END IF;
END
$$;

COMMIT;
