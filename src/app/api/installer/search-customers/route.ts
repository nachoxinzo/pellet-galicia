import { NextRequest, NextResponse } from "next/server";
import {
  requireAuthSession,
  createSupabaseAdminClient,
  logAuditEvent,
  mapDbErrorToResponse,
} from "@/lib/supabase/server";
import { decryptField } from "@/lib/security/fieldCrypto";
import { AdditionalPhone } from "@/types/pelletGalicia";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SEARCH_RL_WINDOW_MS = 5 * 60_000;
const SEARCH_RL_MAX = 25;
const DETAIL_RL_WINDOW_MS = 10 * 60_000;
const DETAIL_RL_MAX = 15;

const searchRateMap = new Map<string, { count: number; resetAt: number }>();
const detailRateMap = new Map<string, { count: number; resetAt: number }>();

function checkBucket(
  store: Map<string, { count: number; resetAt: number }>,
  userId: string,
  windowMs: number,
  max: number
): boolean {
  const now = Date.now();
  const entry = store.get(userId);
  if (!entry || now > entry.resetAt) {
    store.set(userId, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count += 1;
  return true;
}

function parseAdditionalPhones(
  enc: string | null | undefined
): AdditionalPhone[] {
  if (!enc) return [];
  const raw = decryptField(enc);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (p) => p && typeof p.number === "string" && p.number.trim().length > 0
      )
      .map((p) => ({
        number: String(p.number).trim(),
        ...(p.label ? { label: String(p.label).trim() } : {}),
      }));
  } catch {
    return [];
  }
}

export async function GET(req: NextRequest) {
  const auth = await requireAuthSession(["admin", "tecnico"]);
  if (!auth.ok) return auth.response;

  const reader =
    auth.profile.role === "admin"
      ? auth.supabase
      : createSupabaseAdminClient();

  if (!reader) {
    return NextResponse.json({ customers: [] });
  }

  // Modo detalle (?id=<uuid>): solo cuando el instalador pulsa explícitamente sobre un cliente
  const customerId = req.nextUrl.searchParams.get("id")?.trim();
  if (customerId) {
    if (!UUID_REGEX.test(customerId)) {
      return NextResponse.json({ error: "ID inválido" }, { status: 400 });
    }

    if (
      !checkBucket(
        detailRateMap,
        auth.profile.id,
        DETAIL_RL_WINDOW_MS,
        DETAIL_RL_MAX
      )
    ) {
      return NextResponse.json(
        {
          error:
            "Límite temporal de consultas de ficha alcanzado. Espera unos minutos.",
        },
        { status: 429 }
      );
    }

    const { data: row, error } = await reader
      .from("customers")
      .select("id, name, concello, village_enc, phone_enc, additional_phones_enc")
      .eq("id", customerId)
      .maybeSingle();

    if (error) {
      return mapDbErrorToResponse(error, "Error cargando ficha de cliente");
    }
    if (!row) {
      return NextResponse.json(
        { error: "Cliente no encontrado" },
        { status: 404 }
      );
    }

    const concello = (row.concello as string) || "";
    await logAuditEvent(
      auth.supabase,
      auth.profile,
      "installer.lookup_customer",
      "customer",
      customerId,
      { concello }
    );

    return NextResponse.json({
      customer: {
        id: row.id as string,
        name: row.name as string,
        village: decryptField(row.village_enc as string) || concello,
        phone: decryptField(row.phone_enc as string) || "",
        additionalPhones: parseAdditionalPhones(
          row.additional_phones_enc as string
        ),
      },
    });
  }

  // Modo autocompletado (?q=...): devuelve solo id, nombre y concello (sin teléfonos ni direcciones en claro)
  if (
    !checkBucket(
      searchRateMap,
      auth.profile.id,
      SEARCH_RL_WINDOW_MS,
      SEARCH_RL_MAX
    )
  ) {
    return NextResponse.json(
      { error: "Demasiadas búsquedas seguidas. Espera unos minutos." },
      { status: 429 }
    );
  }

  const rawQ = req.nextUrl.searchParams.get("q") || "";
  const cleanQ = rawQ.replace(/[%_\\]/g, "").trim().slice(0, 80);
  if (cleanQ.length < 3) {
    return NextResponse.json({ customers: [] });
  }

  const { data, error } = await reader
    .from("customers")
    .select("id, name, concello")
    .ilike("name", `%${cleanQ}%`)
    .order("updated_at", { ascending: false })
    .limit(5);

  if (error) {
    return mapDbErrorToResponse(error, "Error buscando clientes");
  }

  const customers = (data || []).map((row) => ({
    id: row.id as string,
    name: row.name as string,
    concello: (row.concello as string) || "",
  }));

  return NextResponse.json({ customers });
}
