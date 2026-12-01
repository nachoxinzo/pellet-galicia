import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  requireAuthSession,
  logAuditEvent,
  mapDbErrorToResponse,
} from "@/lib/supabase/server";
import {
  encryptField,
  hashPhoneForLookup,
} from "@/lib/security/fieldCrypto";
import {
  additionalPhoneSchema,
  coordinatesSchema,
  CustomerDbRow,
  orderPrioritySchema,
  serviceTypeSchema,
} from "@/lib/mappers/satMappers";
import {
  extractConcelloFromVillage,
  normalizeGaliciaText,
} from "@/services/galiciaStorage";

const excelAutoOrderSchema = z.object({
  serviceType: serviceTypeSchema,
  priority: orderPrioritySchema,
  needsParts: z.boolean().default(false),
  partsNote: z.string().trim().max(300).optional(),
  technicalNotes: z.string().trim().max(500).optional().default(""),
});

const excelRowSchema = z.object({
  name: z.string().trim().min(1).max(160),
  village: z.string().trim().min(1).max(320),
  concello: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(40).optional().default(""),
  additionalPhones: z.array(additionalPhoneSchema).max(6).optional().default([]),
  coordinates: coordinatesSchema,
  gpsVerified: z.boolean().default(false),
  equipmentInfo: z.string().trim().max(200).optional().default(""),
  serialNumber: z.string().trim().max(120).optional().default(""),
  internalNotes: z.string().trim().max(800).optional().default(""),
  lastServiceDate: z.string().optional(),
  autoOrder: excelAutoOrderSchema.nullable().optional(),
});

const batchImportSchema = z.object({
  rows: z.array(excelRowSchema).min(1).max(150),
  createOrders: z.boolean().default(false),
});

const IMPORT_RL_WINDOW_MS = 5 * 60_000;
const IMPORT_RL_MAX = 30;
const importRateMap = new Map<string, { count: number; resetAt: number }>();

function checkImportRateLimit(adminId: string): boolean {
  const now = Date.now();
  const entry = importRateMap.get(adminId);
  if (!entry || now > entry.resetAt) {
    importRateMap.set(adminId, {
      count: 1,
      resetAt: now + IMPORT_RL_WINDOW_MS,
    });
    return true;
  }
  if (entry.count >= IMPORT_RL_MAX) return false;
  entry.count += 1;
  return true;
}

export async function POST(req: NextRequest) {
  const auth = await requireAuthSession(["admin"]);
  if (!auth.ok) return auth.response;

  if (!checkImportRateLimit(auth.profile.id)) {
    return NextResponse.json(
      { error: "Límite temporal de importación alcanzado. Espera unos minutos." },
      { status: 429 }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON inválido" }, { status: 400 });
  }

  const parsed = batchImportSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error:
          parsed.error.issues[0]?.message ||
          "Formato inválido en el lote de Excel",
      },
      { status: 400 }
    );
  }

  const { rows, createOrders } = parsed.data;
  const now = new Date().toISOString();

  let insertedCount = 0;
  let updatedCount = 0;
  let createdOrdersCount = 0;
  let verifiedGpsCount = 0;

  try {
    // Cargar índices mínimos en memoria para deduplicar rápido sin desencriptar todo
    const { data: existingCusts, error: fetchErr } = await auth.supabase
      .from("customers")
      .select(
        "id, name, concello, phone_hash, additional_phone_hashes, equipment_info, serial_number, gps_verified"
      );

    if (fetchErr) {
      return mapDbErrorToResponse(
        fetchErr,
        "Error consultando clientes existentes"
      );
    }

    const byPhoneHash = new Map<string, string>();
    const byNameConcello = new Map<string, string>();
    const existingMeta = new Map<
      string,
      {
        equipment_info: string;
        serial_number: string;
        gps_verified: boolean;
        additional_phone_hashes: string[];
      }
    >();

    for (const c of (existingCusts || []) as Array<{
      id: string;
      name: string;
      concello: string;
      phone_hash: string;
      additional_phone_hashes: string[] | null;
      equipment_info: string;
      serial_number: string | null;
      gps_verified: boolean | null;
    }>) {
      if (c.phone_hash) byPhoneHash.set(c.phone_hash, c.id);
      if (Array.isArray(c.additional_phone_hashes)) {
        for (const h of c.additional_phone_hashes) {
          if (h) byPhoneHash.set(h, c.id);
        }
      }
      const ncKey = `${normalizeGaliciaText(c.name)}|${normalizeGaliciaText(
        c.concello
      )}`;
      byNameConcello.set(ncKey, c.id);
      existingMeta.set(c.id, {
        equipment_info: c.equipment_info || "",
        serial_number: c.serial_number || "",
        gps_verified: c.gps_verified ?? true,
        additional_phone_hashes: c.additional_phone_hashes || [],
      });
    }

    // Cargar avisos activos actuales para no duplicar si se re-importa el Excel
    const activeOrdersByCustomer = new Set<string>();
    if (createOrders) {
      const { data: activeOrds } = await auth.supabase
        .from("service_orders")
        .select("customer_id")
        .in("status", ["Pendiente", "En Ruta"]);
      for (const o of activeOrds || []) {
        if (o.customer_id) activeOrdersByCustomer.add(o.customer_id);
      }
    }

    for (const row of rows) {
      const resolvedConcello =
        row.concello?.trim() || extractConcelloFromVillage(row.village);
      const primaryHash = hashPhoneForLookup(row.phone);
      const cleanExtras = row.additionalPhones
        .filter((p) => p.number.trim().length > 0)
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

      let matchedId: string | undefined =
        (primaryHash && byPhoneHash.get(primaryHash)) || undefined;

      if (!matchedId) {
        for (const eh of extraHashes) {
          const hit = byPhoneHash.get(eh);
          if (hit) {
            matchedId = hit;
            break;
          }
        }
      }

      if (!matchedId) {
        const ncKey = `${normalizeGaliciaText(row.name)}|${normalizeGaliciaText(
          resolvedConcello
        )}`;
        matchedId = byNameConcello.get(ncKey);
      }

      let customerUuid = matchedId;

      if (customerUuid) {
        // Enriquecer cliente existente sin pisar datos ya verificados manualmente
        const meta = existingMeta.get(customerUuid);
        const patch: Record<string, unknown> = { updated_at: now };
        let changed = false;

        if (row.serialNumber && (!meta || !meta.serial_number)) {
          patch.serial_number = row.serialNumber;
          changed = true;
        }
        if (row.equipmentInfo && (!meta || !meta.equipment_info)) {
          patch.equipment_info = row.equipmentInfo;
          changed = true;
        }
        if (row.gpsVerified && (!meta || !meta.gps_verified)) {
          patch.lat = row.coordinates.lat;
          patch.lng = row.coordinates.lng;
          patch.gps_verified = true;
          changed = true;
          verifiedGpsCount++;
        }
        if (cleanExtras.length > 0 && (!meta || meta.additional_phone_hashes.length === 0)) {
          patch.additional_phones_enc = encryptField(
            JSON.stringify(cleanExtras)
          );
          patch.additional_phone_hashes = extraHashes;
          changed = true;
        }

        if (changed) {
          const { error: updErr } = await auth.supabase
            .from("customers")
            .update(patch)
            .eq("id", customerUuid);
          if (updErr) {
            return mapDbErrorToResponse(
              updErr,
              "Error actualizando cliente desde Excel"
            );
          }
          updatedCount++;
        }
      } else {
        const { data: inserted, error: insErr } = await auth.supabase
          .from("customers")
          .insert({
            name: row.name,
            concello: resolvedConcello,
            village_enc: encryptField(row.village),
            phone_enc: encryptField(row.phone || ""),
            phone_hash: primaryHash,
            additional_phones_enc:
              cleanExtras.length > 0
                ? encryptField(JSON.stringify(cleanExtras))
                : "",
            additional_phone_hashes: extraHashes,
            lat: row.coordinates.lat,
            lng: row.coordinates.lng,
            gps_verified: row.gpsVerified,
            equipment_info: row.equipmentInfo || "",
            serial_number: row.serialNumber || "",
            internal_notes_enc: encryptField(row.internalNotes || ""),
            last_service_type: "Revisión",
            last_intervention_minutes: 45,
            last_service_date: row.lastServiceDate || now,
            total_services_history: 0,
            total_billed_history_eur: 0,
            created_by: auth.profile.id,
            updated_at: now,
          })
          .select("id")
          .single();

        if (insErr || !inserted) {
          return mapDbErrorToResponse(
            insErr,
            "Error insertando clientes desde Excel"
          );
        }

        customerUuid = (inserted as Pick<CustomerDbRow, "id">).id;
        insertedCount++;
        if (row.gpsVerified) verifiedGpsCount++;

        if (primaryHash) byPhoneHash.set(primaryHash, customerUuid);
        extraHashes.forEach((h) => byPhoneHash.set(h, customerUuid!));
        byNameConcello.set(
          `${normalizeGaliciaText(row.name)}|${normalizeGaliciaText(
            resolvedConcello
          )}`,
          customerUuid
        );
      }

      if (
        createOrders &&
        customerUuid &&
        row.autoOrder &&
        !activeOrdersByCustomer.has(customerUuid)
      ) {
        const { error: ordErr } = await auth.supabase
          .from("service_orders")
          .insert({
            customer_id: customerUuid,
            service_type: row.autoOrder.serviceType,
            priority: row.autoOrder.priority,
            equipment_info: row.equipmentInfo || "",
            serial_number: row.serialNumber || "",
            estimated_minutes: 45,
            estimated_price_eur: 0,
            technical_notes_enc: encryptField(
              row.autoOrder.technicalNotes || row.internalNotes || ""
            ),
            resolution_note_enc: "",
            needs_parts: row.autoOrder.needsParts,
            parts_note_enc: row.autoOrder.needsParts
              ? encryptField(row.autoOrder.partsNote || "Pendiente de pieza")
              : "",
            parts_reported_at: row.autoOrder.needsParts ? now : null,
            concello: resolvedConcello,
            status: "Pendiente",
            created_by: auth.profile.id,
            updated_at: now,
          });

        if (ordErr) {
          return mapDbErrorToResponse(
            ordErr,
            "Error creando avisos automáticos desde Excel"
          );
        }
        activeOrdersByCustomer.add(customerUuid);
        createdOrdersCount++;
      }
    }

    await logAuditEvent(
      auth.supabase,
      auth.profile,
      "migration.excel_batch_import",
      "system",
      "excel",
      {
        batchSize: rows.length,
        insertedCount,
        updatedCount,
        createdOrdersCount,
      }
    );

    return NextResponse.json({
      ok: true,
      insertedCount,
      updatedCount,
      createdOrdersCount,
      verifiedGpsCount,
    });
  } catch (err) {
    return mapDbErrorToResponse(err, "Error procesando lote de Excel");
  }
}
