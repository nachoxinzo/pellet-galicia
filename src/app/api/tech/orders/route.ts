import { NextResponse } from "next/server";
import {
  requireAuthSession,
  createSupabaseAdminClient,
  mapDbErrorToResponse,
} from "@/lib/supabase/server";
import {
  ServiceOrderDbRow,
  mapOrderRow,
} from "@/lib/mappers/satMappers";
import { TechnicianConfig } from "@/types/pelletGalicia";

export async function GET() {
  const auth = await requireAuthSession(["admin", "tecnico"]);
  if (!auth.ok) return auth.response;

  const [ordersRes, techCfgRpc] = await Promise.all([
    auth.supabase
      .from("service_orders")
      .select(
        "*, customer:customers(*), assigned_tech:profiles!service_orders_assigned_tech_id_fkey(id, full_name, email)"
      )
      .eq("service_type", "Instalación")
      .in("status", ["Pendiente", "En Ruta"])
      .eq("needs_parts", false)
      .order("priority", { ascending: false })
      .order("created_at", { ascending: true }),
    auth.supabase.rpc("get_tech_warehouse_config"),
  ]);

  if (ordersRes.error) {
    return mapDbErrorToResponse(
      ordersRes.error,
      "Error cargando avisos activos del técnico"
    );
  }

  const orders = ((ordersRes.data || []) as ServiceOrderDbRow[])
    .map(mapOrderRow)
    .filter((o): o is NonNullable<typeof o> => o !== null)
    .map((o) => ({
      ...o,
      // Minimizar datos expuestos al terminal de campo (sin historial económico ni métricas globales)
      customer: {
        id: o.customer.id,
        name: o.customer.name,
        village: o.customer.village,
        phone: o.customer.phone,
        additionalPhones: o.customer.additionalPhones,
        coordinates: o.customer.coordinates,
        gpsVerified: o.customer.gpsVerified,
        equipmentInfo: o.customer.equipmentInfo,
        serialNumber: o.customer.serialNumber,
        internalNotes: "",
        totalServicesHistory: 0,
        totalBilledHistoryEur: 0,
        createdAt: "",
        updatedAt: "",
      },
    }));

  // Priorizar: 1) Urgentes, 2) Fecha programada (atrasados/hoy/sin fecha primero), 3) Franja horaria (Mañana -> Indiferente -> Tarde)
  const slotWeight = (slot?: string) =>
    slot === "Mañana" ? 0 : slot === "Indiferente" || !slot ? 1 : 2;

  orders.sort((a, b) => {
    if (a.priority === "Urgente" && b.priority !== "Urgente") return -1;
    if (a.priority !== "Urgente" && b.priority === "Urgente") return 1;

    const dateA = a.scheduledDate || "9999-12-31";
    const dateB = b.scheduledDate || "9999-12-31";
    if (dateA !== dateB) return dateA.localeCompare(dateB);

    const slotDiff = slotWeight(a.timeSlot) - slotWeight(b.timeSlot);
    if (slotDiff !== 0) return slotDiff;

    return a.createdAt.localeCompare(b.createdAt);
  });

  // Construir configuración mínima para el técnico (sin costes internos ni flags de API keys)
  let config: TechnicianConfig | null = null;
  if (!techCfgRpc.error && techCfgRpc.data) {
    const d = techCfgRpc.data as Partial<TechnicianConfig>;
    config = {
      maxWorkdayMinutes: Number(d.maxWorkdayMinutes || 480),
      maxStopsPerRoute: Number(d.maxStopsPerRoute || 10),
      workdayStartTime: String(d.workdayStartTime || "08:30"),
      warehouseName: String(d.warehouseName || "Base / Taller Central"),
      warehouseVillage: String(d.warehouseVillage || ""),
      warehouseCoordinates: d.warehouseCoordinates || { lat: 42.2982, lng: -7.8185 },
      consumoL100: 0,
      precioCombustible: 0,
      hourlyCostEur: 0,
      hasGoogleMapsApiKey: false,
    };
  } else {
    // Fallback compatible mientras no se ejecute get_tech_warehouse_config() en Supabase
    const reader = createSupabaseAdminClient() || auth.supabase;
    const { data: cfgRow } = await reader
      .from("app_config")
      .select(
        "max_workday_minutes, max_stops_per_route, workday_start_time, warehouse_name, warehouse_village, warehouse_lat, warehouse_lng"
      )
      .eq("id", 1)
      .maybeSingle();

    if (cfgRow) {
      config = {
        maxWorkdayMinutes: Number(cfgRow.max_workday_minutes || 480),
        maxStopsPerRoute: Number(cfgRow.max_stops_per_route || 10),
        workdayStartTime: String(cfgRow.workday_start_time || "08:30"),
        warehouseName: String(cfgRow.warehouse_name || "Base / Taller Central"),
        warehouseVillage: String(cfgRow.warehouse_village || ""),
        warehouseCoordinates: {
          lat: Number(cfgRow.warehouse_lat ?? 42.2982),
          lng: Number(cfgRow.warehouse_lng ?? -7.8185),
        },
        consumoL100: 0,
        precioCombustible: 0,
        hourlyCostEur: 0,
        hasGoogleMapsApiKey: false,
      };
    }
  }

  return NextResponse.json({
    orders,
    config,
    profile: auth.profile,
  });
}
