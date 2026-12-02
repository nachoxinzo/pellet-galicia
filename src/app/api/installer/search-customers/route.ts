import { NextRequest, NextResponse } from "next/server";
import {
  requireAuthSession,
  createSupabaseAdminClient,
  mapDbErrorToResponse,
} from "@/lib/supabase/server";
import { decryptField } from "@/lib/security/fieldCrypto";
import { AdditionalPhone } from "@/types/pelletGalicia";

const SEARCH_RL_WINDOW_MS = 60_000;
const SEARCH_RL_MAX = 50;
const searchRateMap = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(userId: string): boolean {
  const now = Date.now();
  const entry = searchRateMap.get(userId);
  if (!entry || now > entry.resetAt) {
    searchRateMap.set(userId, {
      count: 1,
      resetAt: now + SEARCH_RL_WINDOW_MS,
    });
    return true;
  }
  if (entry.count >= SEARCH_RL_MAX) return false;
  entry.count += 1;
  return true;
}

function parseAdditionalPhones(enc: string | null | undefined): AdditionalPhone[] {
  if (!enc) return [];
  const raw = decryptField(enc);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p) => p && typeof p.number === "string" && p.number.trim().length > 0)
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

  if (!checkRateLimit(auth.profile.id)) {
    return NextResponse.json(
      { error: "Demasiadas búsquedas seguidas. Espera unos segundos." },
      { status: 429 }
    );
  }

  const rawQ = req.nextUrl.searchParams.get("q") || "";
  const cleanQ = rawQ.replace(/[%_\\]/g, "").trim().slice(0, 80);
  if (cleanQ.length < 3) {
    return NextResponse.json({ customers: [] });
  }

  const reader =
    auth.profile.role === "admin"
      ? auth.supabase
      : createSupabaseAdminClient();

  if (!reader) {
    return NextResponse.json({ customers: [] });
  }

  const { data, error } = await reader
    .from("customers")
    .select("id, name, concello, village_enc, phone_enc, additional_phones_enc")
    .ilike("name", `%${cleanQ}%`)
    .order("updated_at", { ascending: false })
    .limit(6);

  if (error) {
    return mapDbErrorToResponse(error, "Error buscando clientes");
  }

  const customers = (data || []).map((row) => ({
    id: row.id as string,
    name: row.name as string,
    village:
      decryptField(row.village_enc as string) || (row.concello as string) || "",
    phone: decryptField(row.phone_enc as string) || "",
    additionalPhones: parseAdditionalPhones(
      row.additional_phones_enc as string
    ),
  }));

  return NextResponse.json({ customers });
}
