-- Endurecimiento de seguridad AppSec para SATRuta (Supabase PostgreSQL)
-- Ejecutar en Supabase Dashboard -> SQL Editor (idempotente)

REVOKE ALL ON FUNCTION public.get_satruta_storage_bytes() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_satruta_storage_stats()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_used BIGINT;
  v_limit BIGINT;
  v_warn_ratio NUMERIC;
  v_retention_days INT;
  v_max_audit_rows INT;
  v_customers_count INT;
  v_orders_count INT;
  v_active_orders_count INT;
  v_audit_count INT;
  v_profiles_count INT;
BEGIN
  IF NOT public.is_active_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN: Solo administradores pueden consultar estadísticas globales';
  END IF;

  v_used := public.get_satruta_storage_bytes();
  SELECT max_storage_bytes, warn_ratio, audit_retention_days, max_audit_rows
    INTO v_limit, v_warn_ratio, v_retention_days, v_max_audit_rows
  FROM public.app_quota_config WHERE id = 1;

  v_limit := COALESCE(v_limit, 52428800);
  v_warn_ratio := COALESCE(v_warn_ratio, 0.80);

  SELECT COUNT(*) INTO v_customers_count FROM public.customers;
  SELECT COUNT(*) INTO v_orders_count FROM public.service_orders;
  SELECT COUNT(*) INTO v_active_orders_count FROM public.service_orders WHERE status IN ('Pendiente', 'En Ruta');
  SELECT COUNT(*) INTO v_audit_count FROM public.audit_logs;
  SELECT COUNT(*) INTO v_profiles_count FROM public.profiles;

  RETURN jsonb_build_object(
    'used_bytes', v_used,
    'limit_bytes', v_limit,
    'warn_ratio', v_warn_ratio,
    'usage_ratio', ROUND(v_used::NUMERIC / GREATEST(v_limit, 1), 4),
    'is_warning', (v_used::NUMERIC / GREATEST(v_limit, 1)) >= v_warn_ratio,
    'is_blocked', v_used >= v_limit,
    'audit_retention_days', COALESCE(v_retention_days, 90),
    'max_audit_rows', COALESCE(v_max_audit_rows, 5000),
    'counts', jsonb_build_object(
      'customers', v_customers_count,
      'orders', v_orders_count,
      'active_orders', v_active_orders_count,
      'audit_logs', v_audit_count,
      'profiles', v_profiles_count
    )
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.complete_order_as_tech(
  p_order_id uuid,
  p_actual_minutes integer,
  p_collected_price_eur numeric,
  p_resolution_note_enc text,
  p_service_type text DEFAULT NULL::text
)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_order public.service_orders%ROWTYPE;
  v_is_admin BOOLEAN;
  v_safe_minutes INT;
  v_safe_price NUMERIC(10,2);
  v_final_service_type TEXT;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF NOT public.is_active_user() THEN
    RAISE EXCEPTION 'UNAUTHORIZED';
  END IF;

  IF COALESCE(p_resolution_note_enc, '') <> '' AND p_resolution_note_enc NOT LIKE 'v1:%' THEN
    RAISE EXCEPTION 'INVALID_ENCRYPTED_PAYLOAD';
  END IF;

  v_is_admin := public.is_active_admin();

  SELECT * INTO v_order
  FROM public.service_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_order.status NOT IN ('Pendiente', 'En Ruta') THEN
    RAISE EXCEPTION 'ORDER_NOT_ACTIVE: El aviso ya no está activo';
  END IF;

  IF NOT v_is_admin AND v_order.assigned_tech_id IS NOT NULL AND v_order.assigned_tech_id <> auth.uid() THEN
    RAISE EXCEPTION 'FORBIDDEN: Aviso asignado a otro técnico';
  END IF;

  v_safe_minutes := GREATEST(5, LEAST(480, COALESCE(p_actual_minutes, v_order.estimated_minutes, 45)));
  v_safe_price := GREATEST(0, COALESCE(p_collected_price_eur, 0));

  IF p_service_type IN ('Avería', 'Revisión', 'Instalación') THEN
    v_final_service_type := p_service_type;
  ELSE
    v_final_service_type := v_order.service_type;
  END IF;

  UPDATE public.service_orders
  SET
    service_type = v_final_service_type,
    actual_minutes = v_safe_minutes,
    collected_price_eur = v_safe_price,
    resolution_note_enc = CASE
      WHEN COALESCE(p_resolution_note_enc, '') <> '' THEN p_resolution_note_enc
      ELSE resolution_note_enc
    END,
    needs_parts = false,
    status = 'Completado',
    completed_at = v_now,
    completed_by = auth.uid(),
    updated_at = v_now
  WHERE id = p_order_id;

  UPDATE public.customers
  SET
    last_service_type = v_final_service_type,
    last_intervention_minutes = v_safe_minutes,
    last_service_date = v_now,
    total_billed_history_eur = COALESCE(total_billed_history_eur, 0) + v_safe_price,
    updated_at = v_now
  WHERE id = v_order.customer_id;

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.report_missing_parts_as_tech(
  p_order_id uuid,
  p_parts_note_enc text
)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_order public.service_orders%ROWTYPE;
  v_is_admin BOOLEAN;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF NOT public.is_active_user() THEN
    RAISE EXCEPTION 'UNAUTHORIZED';
  END IF;

  IF COALESCE(p_parts_note_enc, '') <> '' AND p_parts_note_enc NOT LIKE 'v1:%' THEN
    RAISE EXCEPTION 'INVALID_ENCRYPTED_PAYLOAD';
  END IF;

  v_is_admin := public.is_active_admin();

  SELECT * INTO v_order
  FROM public.service_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_order.status NOT IN ('Pendiente', 'En Ruta') THEN
    RAISE EXCEPTION 'ORDER_NOT_ACTIVE: El aviso ya no está activo';
  END IF;

  IF NOT v_is_admin AND v_order.assigned_tech_id IS NOT NULL AND v_order.assigned_tech_id <> auth.uid() THEN
    RAISE EXCEPTION 'FORBIDDEN: Aviso asignado a otro técnico';
  END IF;

  UPDATE public.service_orders
  SET
    needs_parts = true,
    parts_note_enc = COALESCE(p_parts_note_enc, ''),
    parts_reported_at = v_now,
    parts_reported_by = auth.uid(),
    status = 'Pendiente',
    updated_at = v_now
  WHERE id = p_order_id;

  RETURN true;
END;
$function$;

DROP POLICY IF EXISTS app_config_select_active_policy ON public.app_config;

CREATE OR REPLACE FUNCTION public.get_tech_warehouse_config()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_cfg public.app_config%ROWTYPE;
BEGIN
  IF NOT public.is_active_user() THEN
    RAISE EXCEPTION 'UNAUTHORIZED';
  END IF;

  SELECT * INTO v_cfg FROM public.app_config WHERE id = 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'maxWorkdayMinutes', v_cfg.max_workday_minutes,
    'maxStopsPerRoute', v_cfg.max_stops_per_route,
    'workdayStartTime', v_cfg.workday_start_time,
    'warehouseName', v_cfg.warehouse_name,
    'warehouseVillage', v_cfg.warehouse_village,
    'warehouseCoordinates', jsonb_build_object(
      'lat', v_cfg.warehouse_lat,
      'lng', v_cfg.warehouse_lng
    )
  );
END;
$function$;
