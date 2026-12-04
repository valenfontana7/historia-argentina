import { NextResponse } from "next/server";
import { InvalidWebhookSignatureError, WebhookSignatureValidator } from "mercadopago";
import { procesarWebhook } from "@/lib/mp";
import { idSolicitud, registrarError, registrarEvento } from "@/lib/observabilidad";

export const runtime = "nodejs";

async function manejar(request: Request) {
  const solicitudId = idSolicitud(request);
  const url = new URL(request.url);
  const topic = url.searchParams.get("topic") ?? url.searchParams.get("type");
  const idFirmado = url.searchParams.get("data.id");

  let type: string | null = topic;
  let dataId = idFirmado ?? url.searchParams.get("id");

  if (request.method === "POST") {
    try {
      const body = (await request.json()) as {
        type?: string;
        action?: string;
        data?: { id?: string | number };
      };
      type = body.type ?? type ?? body.action ?? null;
      if (!idFirmado && body.data?.id != null) dataId = String(body.data.id);
    } catch {
      // IPN a veces manda form-urlencoded vacío; usamos query.
    }
  }

  const secretoWebhook = process.env.MP_WEBHOOK_SECRET;
  const esSuscripcion = /preapproval|subscription/.test((type ?? "").toLowerCase());
  const firma = request.headers.get("x-signature");
  if (secretoWebhook && (!esSuscripcion || firma)) {
    try {
      WebhookSignatureValidator.validate({
        xSignature: firma,
        xRequestId: request.headers.get("x-request-id"),
        dataId,
        secret: secretoWebhook,
      });
    } catch (error) {
      const motivo =
        error instanceof InvalidWebhookSignatureError ? error.reason : "firma_invalida";
      registrarEvento("warn", "mp_webhook_rechazado", { solicitudId, motivo });
      return NextResponse.json({ ok: false }, { status: 401 });
    }
    // El SDK 3.2 compara en milisegundos y Mercado Pago también envía ts en segundos.
    const ts = firma?.split(",").findLast((campo) => /^\s*ts\s*=/i.test(campo))?.split("=")[1]?.trim();
    const timestamp = Number(ts);
    const timestampMs = ts?.length === 10 ? timestamp * 1_000 : timestamp;
    if (!Number.isSafeInteger(timestampMs) || Math.abs(Date.now() - timestampMs) > 5 * 60_000) {
      registrarEvento("warn", "mp_webhook_rechazado", { solicitudId, motivo: "timestamp_fuera_de_ventana" });
      return NextResponse.json({ ok: false }, { status: 401 });
    }
  } else if (!secretoWebhook) {
    registrarEvento("warn", "mp_webhook_sin_secreto", { solicitudId });
  } else {
    // MercadoPago puede emitir notificaciones de suscripción sin firma.
    // El recurso se consulta de todas formas con MP_ACCESS_TOKEN antes de cambiar el acceso.
    registrarEvento("warn", "mp_webhook_suscripcion_sin_firma", { solicitudId });
  }

  try {
    const resultado = await procesarWebhook({
      type,
      dataId,
      requestId: request.headers.get("x-request-id"),
    });
    registrarEvento("info", "mp_webhook_procesado", {
      solicitudId,
      tipo: type ?? "desconocido",
      recursoId: dataId ?? "desconocido",
      omitido: "skipped" in resultado && Boolean(resultado.skipped),
    });
    if (!resultado.ok) {
      registrarEvento("warn", "mp_webhook_no_procesable", {
        solicitudId,
        tipo: type ?? "desconocido",
      });
    }
  } catch (error) {
    registrarError("mp_webhook_error", error, {
      solicitudId,
      tipo: type ?? "desconocido",
      recursoId: dataId ?? "desconocido",
    });
    return NextResponse.json({ ok: false }, { status: 503 });
  }

  return NextResponse.json({ ok: true });
}

export async function GET(request: Request) {
  return manejar(request);
}

export async function POST(request: Request) {
  return manejar(request);
}
