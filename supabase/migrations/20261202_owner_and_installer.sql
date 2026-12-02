-- Migración: Propietario único (nachoxinzo1@gmail.com) y Modo Instalador (solo Instalación)
-- Ejecutar en Supabase Dashboard -> SQL Editor (idempotente)

-- 1. Columna is_owner en profiles y asignación al propietario principal
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT false;

UPDATE public.profiles
SET is_owner = (LOWER(email) = 'nachoxinzo1@gmail.com');

-- 2. Función auxiliar para validar propietario activo en políticas RLS
CREATE OR REPLACE FUNCTION public.is_active_owner()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = auth.uid()
      AND role = 'admin'
      AND is_active = true
      AND is_owner = true
  );
$function$;

REVOKE ALL ON FUNCTION public.is_active_owner() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_owner() TO authenticated;

-- 3. Restringir modificaciones y borrados en profiles únicamente al propietario principal
DROP POLICY IF EXISTS profiles_update_admin_policy ON public.profiles;
CREATE POLICY profiles_update_admin_policy
  ON public.profiles
  FOR UPDATE
  TO authenticated
  USING (is_active_owner())
  WITH CHECK (is_active_owner());

DROP POLICY IF EXISTS profiles_delete_admin_policy ON public.profiles;
CREATE POLICY profiles_delete_admin_policy
  ON public.profiles
  FOR DELETE
  TO authenticated
  USING (is_active_owner());

-- 4. Restringir la visibilidad en ruta del instalador únicamente a partes de tipo 'Instalación'
DROP POLICY IF EXISTS orders_tech_active_select_policy ON public.service_orders;
CREATE POLICY orders_tech_active_select_policy
  ON public.service_orders
  FOR SELECT
  TO authenticated
  USING (
    is_active_user()
    AND service_type = 'Instalación'
    AND status = ANY (ARRAY['Pendiente'::text, 'En Ruta'::text])
    AND (assigned_tech_id IS NULL OR assigned_tech_id = auth.uid())
  );

DROP POLICY IF EXISTS customers_tech_active_select_policy ON public.customers;
CREATE POLICY customers_tech_active_select_policy
  ON public.customers
  FOR SELECT
  TO authenticated
  USING (
    is_active_user()
    AND EXISTS (
      SELECT 1
      FROM public.service_orders o
      WHERE o.customer_id = customers.id
        AND o.service_type = 'Instalación'
        AND o.status = ANY (ARRAY['Pendiente'::text, 'En Ruta'::text])
        AND (o.assigned_tech_id IS NULL OR o.assigned_tech_id = auth.uid())
    )
  );

-- 5. Exigir en RPCs de campo que no-admins solo actúen sobre partes de 'Instalación'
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

  IF NOT v_is_admin AND v_order.service_type <> 'Instalación' THEN
    RAISE EXCEPTION 'FORBIDDEN: El terminal de instalador solo puede cerrar instalaciones';
  END IF;

  IF NOT v_is_admin AND v_order.assigned_tech_id IS NOT NULL AND v_order.assigned_tech_id <> auth.uid() THEN
    RAISE EXCEPTION 'FORBIDDEN: Aviso asignado a otro instalador';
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

  IF NOT v_is_admin AND v_order.service_type <> 'Instalación' THEN
    RAISE EXCEPTION 'FORBIDDEN: El terminal de instalador solo puede reportar piezas en instalaciones';
  END IF;

  IF NOT v_is_admin AND v_order.assigned_tech_id IS NOT NULL AND v_order.assigned_tech_id <> auth.uid() THEN
    RAISE EXCEPTION 'FORBIDDEN: Aviso asignado a otro instalador';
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
