import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuthSession, logAuditEvent } from "@/lib/supabase/server";

const exportAuditSchema = z.object({
  customerCount: z.number().int().min(0).max(100_000),
  orderCount: z.number().int().min(0).max(500_000),
});

export async function POST(req: NextRequest) {
  const auth = await requireAuthSession(["admin"]);
  if (!auth.ok) return auth.response;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON inválido" }, { status: 400 });
  }

  const parsed = exportAuditSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Parámetros de auditoría inválidos" },
      { status: 400 }
    );
  }

  await logAuditEvent(
    auth.supabase,
    auth.profile,
    "backup.export_json",
    "system",
    "backup",
    {
      customerCount: parsed.data.customerCount,
      orderCount: parsed.data.orderCount,
    }
  );

  return NextResponse.json({ ok: true });
}
