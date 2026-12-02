import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  requireAuthSession,
  createSupabaseAdminClient,
  logAuditEvent,
  mapDbErrorToResponse,
} from "@/lib/supabase/server";
import {
  encryptField,
  hashPhoneForLookup,
} from "@/lib/security/fieldCrypto";
import { additionalPhoneSchema } from "@/lib/mappers/satMappers";
import { extractConcelloFromVillage } from "@/services/galiciaStorage";

const INSTALLER_RL_WINDOW_MS = 10 * 60_000;
const INSTALLER_RL_MAX = 20;
const installerRateMap = new Map<string, { count: number; resetAt: number }>();

function checkInstallerRateLimit(userId: string): boolean {
  const now = Date.now();
  const entry = installerRateMap.get(userId);
  if (!entry || now > entry.resetAt) {
    installerRateMap.set(userId, {
      count: 1,
      resetAt: now + INSTALLER_RL_WINDOW_MS,
    });
    return true;
  }
  if (entry.count >= INSTALLER_RL_MAX) return false;
  entry.count += 1;
  return true;
}

const saveLocationSchema = z.object({
  mode: z.enum(["update_stop", "new_customer"]),
  orderId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  confirmOverwrite: z.boolean().optional().default(false),
  customerName: z
    .string()
    .trim()
    .min(2, "Introduce el nombre del cliente")
    .max(160),
  phone: z.string().trim().max(40).optional().default(""),
  additionalPhones: z.array(additionalPhoneSchema).max(6).optional().default([]),
  equipmentInfo: z.string().trim().max(200).optional().default(""),
  serialNumber: z.string().trim().max(120).optional().default(""),
  village: z.string().trim().max(320).optional().default(""),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

async function bestEffortReverseGeocode(
  lat: number,
  lng: number
): Promise<string | null> {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&addressdetails=1`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": "SATRuta-FerreteriaGregorio/2.0",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const addr = data?.address || {};
    const place =
      addr.hamlet ||
      addr.village ||
      addr.isolated_dwelling ||
      addr.road ||
      addr.suburb ||
      "";
    const municipality =
      addr.municipality || addr.city || addr.town || addr.county || "";
    const province = addr.province || addr.state || "";

    const parts = [place, municipality, province]
      .map((p: string) => (p || "").trim())
      .filter(Boolean);
    const unique: string[] = [];
    for (const p of parts) {
      if (!unique.some((u) => u.toLowerCase() === p.toLowerCase())) {
        unique.push(p);
      }
    }
    return unique.length > 0 ? unique.join(", ") : null;
  } catch {
    return null;
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireAuthSession(["admin", "tecnico"]);
  if (!auth.ok) return auth.response;

  if (!checkInstallerRateLimit(auth.profile.id)) {
    return NextResponse.json(
      { error: "Demasiadas peticiones seguidas. Espera unos minutos." },
      { status: 429 }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON inválido" }, { status: 400 });
  }

  const parsed = saveLocationSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error:
          parsed.error.issues[0]?.message ||
          "Datos inválidos al guardar ubicación",
      },
      { status: 400 }
    );
  }

  const input = parsed.data;
  const lat = Number(input.lat.toFixed(6));
  const lng = Number(input.lng.toFixed(6));
  const now = new Date().toISOString();

  // Usar service_role cuando un instalador actualiza/inserta en customers desde campo
  const writer =
    auth.profile.role === "admin"
      ? auth.supabase
      : createSupabaseAdminClient();

  if (!writer) {
    return NextResponse.json(
      {
        error:
          "Falta configurar SUPABASE_SERVICE_ROLE_KEY en el servidor para guardar ubicaciones desde el instalador.",
        code: "MISSING_SERVICE_ROLE",
      },
      { status: 503 }
    );
  }

  let resolvedVillage = input.village.trim();
  if (!resolvedVillage) {
    resolvedVillage =
      (await bestEffortReverseGeocode(lat, lng)) ||
      `Ubicación GPS (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
  }
  const concello = extractConcelloFromVillage(resolvedVillage);

  const cleanPhone = input.phone.trim();
  const phoneHash = hashPhoneForLookup(cleanPhone);
  const cleanExtras = (input.additionalPhones || [])
    .filter((p) => p.number && p.number.trim().length > 0)
    .map((p) => ({
      number: p.number.trim(),
      ...(p.label?.trim() ? { label: p.label.trim() } : {}),
    }));
  const extraHashes = Array.from(
    new Set(
      cleanExtras
        .map((p) => hashPhoneForLookup(p.number))
        .filter((h) => h.length > 0)
    )
  );

  if (input.mode === "update_stop") {
    if (!input.orderId) {
      return NextResponse.json(
        { error: "Falta el ID de la instalación activa." },
        { status: 400 }
      );
    }

    const { data: orderRow, error: orderErr } = await writer
      .from("service_orders")
      .select(
        "id, customer_id, assigned_tech_id, status, service_type, equipment_info, serial_number"
      )
      .eq("id", input.orderId)
      .single();

    if (orderErr || !orderRow) {
      return NextResponse.json(
        { error: "Instalación no encontrada" },
        { status: 404 }
      );
    }

    if (
      auth.profile.role !== "admin" &&
      orderRow.service_type !== "Instalación"
    ) {
      return NextResponse.json(
        { error: "Solo se pueden actualizar partes de Instalación." },
        { status: 403 }
      );
    }

    if (
      auth.profile.role !== "admin" &&
      orderRow.assigned_tech_id !== null &&
      orderRow.assigned_tech_id !== auth.profile.id
    ) {
      return NextResponse.json(
        { error: "Esta instalación está asignada a otro instalador." },
        { status: 403 }
      );
    }

    if (orderRow.status !== "Pendiente" && orderRow.status !== "En Ruta") {
      return NextResponse.json(
        { error: "La instalación ya fue cerrada o cancelada." },
        { status: 409 }
      );
    }

    if (!input.confirmOverwrite) {
      return NextResponse.json(
        {
          error:
            "Se requiere confirmación explícita para actualizar una ficha existente.",
          code: "CONFIRMATION_REQUIRED",
        },
        { status: 409 }
      );
    }

    const custPatch: Record<string, unknown> = {
      name: input.customerName,
      lat,
      lng,
      gps_verified: true,
      concello,
      village_enc: encryptField(resolvedVillage),
      updated_at: now,
    };
    if (cleanPhone.length > 0) {
      custPatch.phone_enc = encryptField(cleanPhone);
      custPatch.phone_hash = phoneHash;
    }
    if (cleanExtras.length > 0) {
      custPatch.additional_phones_enc = encryptField(
        JSON.stringify(cleanExtras)
      );
      custPatch.additional_phone_hashes = extraHashes;
    }
    if (input.equipmentInfo) custPatch.equipment_info = input.equipmentInfo;
    if (input.serialNumber) custPatch.serial_number = input.serialNumber;

    const { error: custUpdErr } = await writer
      .from("customers")
      .update(custPatch)
      .eq("id", orderRow.customer_id);

    if (custUpdErr) {
      return mapDbErrorToResponse(
        custUpdErr,
        "Error actualizando ubicación del cliente"
      );
    }

    const orderPatch: Record<string, unknown> = {
      concello,
      updated_at: now,
    };
    if (input.equipmentInfo) orderPatch.equipment_info = input.equipmentInfo;
    if (input.serialNumber) orderPatch.serial_number = input.serialNumber;

    await writer
      .from("service_orders")
      .update(orderPatch)
      .eq("id", orderRow.id);

    await logAuditEvent(
      auth.supabase,
      auth.profile,
      "installer.update_location",
      "customer",
      orderRow.customer_id,
      {
        orderId: orderRow.id,
        concello,
      }
    );

    return NextResponse.json({
      ok: true,
      customerId: orderRow.customer_id,
      resolvedVillage,
      lat,
      lng,
    });
  }

  // Modo new_customer: actualizar si seleccionó cliente existente del autocompletado, o crear nuevo
  if (input.customerId) {
    if (!input.confirmOverwrite) {
      return NextResponse.json(
        {
          error:
            "Se requiere confirmación explícita para actualizar una ficha existente.",
          code: "CONFIRMATION_REQUIRED",
        },
        { status: 409 }
      );
    }

    const existingPatch: Record<string, unknown> = {
      name: input.customerName,
      lat,
      lng,
      gps_verified: true,
      concello,
      village_enc: encryptField(resolvedVillage),
      last_service_type: "Instalación",
      last_service_date: now,
      updated_at: now,
    };
    if (cleanPhone.length > 0) {
      existingPatch.phone_enc = encryptField(cleanPhone);
      existingPatch.phone_hash = phoneHash;
    }
    if (cleanExtras.length > 0) {
      existingPatch.additional_phones_enc = encryptField(
        JSON.stringify(cleanExtras)
      );
      existingPatch.additional_phone_hashes = extraHashes;
    }
    if (input.equipmentInfo) existingPatch.equipment_info = input.equipmentInfo;
    if (input.serialNumber) existingPatch.serial_number = input.serialNumber;

    const { data: updatedExisting, error: updExistingErr } = await writer
      .from("customers")
      .update(existingPatch)
      .eq("id", input.customerId)
      .select("id")
      .single();

    if (updExistingErr || !updatedExisting) {
      return mapDbErrorToResponse(
        updExistingErr,
        "Error actualizando cliente existente con la nueva ubicación y equipo"
      );
    }

    await logAuditEvent(
      auth.supabase,
      auth.profile,
      "installer.update_location",
      "customer",
      updatedExisting.id,
      { concello }
    );

    return NextResponse.json({
      ok: true,
      customerId: updatedExisting.id,
      resolvedVillage,
      lat,
      lng,
    });
  }

  const { data: insertedCust, error: insErr } = await writer
    .from("customers")
    .insert({
      name: input.customerName,
      concello,
      village_enc: encryptField(resolvedVillage),
      phone_enc: encryptField(cleanPhone),
      phone_hash: phoneHash,
      additional_phones_enc:
        cleanExtras.length > 0
          ? encryptField(JSON.stringify(cleanExtras))
          : "",
      additional_phone_hashes: extraHashes,
      lat,
      lng,
      gps_verified: true,
      equipment_info: input.equipmentInfo || "",
      serial_number: input.serialNumber || "",
      internal_notes_enc: encryptField("Alta de ubicación/equipo por instalador"),
      last_service_type: "Instalación",
      last_intervention_minutes: 60,
      last_service_date: now,
      total_services_history: 0,
      total_billed_history_eur: 0,
      created_by: auth.profile.id,
      updated_at: now,
    })
    .select("id")
    .single();

  if (insErr || !insertedCust) {
    return mapDbErrorToResponse(
      insErr,
      "Error guardando nuevo cliente y ubicación GPS"
    );
  }

  await logAuditEvent(
    auth.supabase,
    auth.profile,
    "installer.register_location",
    "customer",
    insertedCust.id,
    { concello }
  );

  return NextResponse.json(
    {
      ok: true,
      customerId: insertedCust.id,
      resolvedVillage,
      lat,
      lng,
    },
    { status: 201 }
  );
}
