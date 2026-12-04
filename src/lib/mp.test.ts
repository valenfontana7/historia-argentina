import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";

const casos = [
  { titulo: "vincula el checkout mensual por webhook y reintenta el mail", via: "webhook" },
  { titulo: "reconcilia al volver del checkout sin esperar al webhook", via: "retorno" },
] as const;

for (const caso of casos) test(caso.titulo, async (t) => {
  const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(databaseUrl.protocol, "postgresql:");
  assert.equal(databaseUrl.hostname, "127.0.0.1", "Usá una base de prueba local.");

  const suffix = randomUUID();
  const email = `mecenas-${suffix}@example.invalid`;
  const planId = `plan-${suffix}`;
  const subscriptionId = `suscripcion-${suffix}`;
  const invoiceId = "41";
  const anotherSubscriptionId = `otra-${suffix}`;
  const origin = "https://argent.example.invalid";
  const webhookSecret = "secreto-webhook-de-prueba";
  process.env.MP_ACCESS_TOKEN = "test-mercadopago";
  process.env.NEXT_PUBLIC_SITE_URL = origin;
  process.env.MECENAS_CREATOR_EMAILS = email;
  process.env.MECENAS_CREATOR_PRECIO = "1";
  process.env.RESEND_API_KEY = "test-resend";
  process.env.RESEND_FROM = "Argent <argent@example.invalid>";
  process.env.MP_WEBHOOK_SECRET = webhookSecret;
  delete process.env.MP_PREAPPROVAL_PLAN_ID;

  let returnUrl: URL | undefined;
  let subscriptionStatus = "pending";
  let emails = 0;
  const idempotencyKeys: string[] = [];
  const accessTokens: string[] = [];
  let failEmail = true;
  let paymentStatus = "pending";
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const path = url.pathname.replace(/\/$/, "");
    if (url.hostname === "api.resend.com" && path === "/emails") {
      emails++;
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.to, [email]);
      const token = String(body.html).match(/\/api\/auth\/verificar\?token=([\w.-]+)/)?.[1];
      assert.ok(token);
      accessTokens.push(token);
      const key = new Headers(init?.headers).get("Idempotency-Key");
      assert.ok(key);
      idempotencyKeys.push(key);
      return failEmail
        ? Response.json({ name: "validation_error", message: "Fallo simulado" }, { status: 422 })
        : Response.json({ id: "mail-de-prueba" });
    }
    assert.equal(url.hostname, "api.mercadopago.com");
    if (path === "/preapproval" && init?.method === "POST") {
      return Response.json({ message: "Request contains invalid or disallowed content" }, { status: 400 });
    }
    if (path === "/preapproval_plan" && init?.method === "POST") {
      returnUrl = new URL(JSON.parse(String(init.body)).back_url);
      return Response.json({ id: planId, init_point: "https://checkout.example.invalid" });
    }
    if (path === `/preapproval/${subscriptionId}` || path === `/preapproval/${anotherSubscriptionId}`) {
      const id = path.split("/").at(-1);
      return Response.json({ id, preapproval_plan_id: planId, status: subscriptionStatus });
    }
    if (path === "/preapproval/search") {
      assert.equal(url.searchParams.get("payer_email"), email);
      assert.equal(url.searchParams.get("preapproval_plan_id"), planId);
      return Response.json({ results: [{ id: subscriptionId, preapproval_plan_id: planId, status: subscriptionStatus }] });
    }
    if (path === `/authorized_payments/${invoiceId}`) {
      return Response.json({
        id: Number(invoiceId),
        preapproval_id: subscriptionId,
        payment: { id: 42, status: paymentStatus },
      });
    }
    assert.fail(`Solicitud externa inesperada: ${init?.method} ${url.origin}${url.pathname}`);
  });

  const { prisma } = await import("@/lib/db");
  const { POST: checkout } = await import("@/app/api/mp/crear-checkout/route");
  const { POST: webhook } = await import("@/app/api/mp/webhook/route");
  const { confirmarCheckoutMensual, sincronizarMecenasPorEmail } = await import("@/lib/mp");

  function notificar(tipo: string, id: string, event: string, ts = Math.floor(Date.now() / 1_000)) {
    const requestId = `${suffix}-${event}`;
    const hash = createHmac("sha256", webhookSecret).update(`id:${id};request-id:${requestId};ts:${ts};`).digest("hex");
    return webhook(new Request(`${origin}/api/mp/webhook?data.id=${id}&type=${tipo}`, {
      method: "POST",
      headers: { "x-request-id": requestId, "x-signature": `ts=${ts},v1=${hash}` },
      body: JSON.stringify({ type: tipo, data: { id } }),
    }));
  }

  const registro = () => prisma.mecenas.findUniqueOrThrow({ where: { email } });
  try {
    const checkoutResponse = await checkout(new Request(`${origin}/api/mp/crear-checkout`, {
      method: "POST",
      body: JSON.stringify({ plan: "mensual", email }),
    }));
    assert.equal(checkoutResponse.status, 200);
    assert.equal((await checkoutResponse.json()).initPoint, "https://checkout.example.invalid");
    assert.equal((await registro()).estado, "pendiente");
    assert.equal((await registro()).mpSubscriptionId, null);
    const checkoutId = returnUrl?.searchParams.get("checkout");
    assert.ok(checkoutId, "El retorno debe poder recuperar el checkout.");
    assert.equal(returnUrl?.searchParams.has("email"), false);

    if (caso.via === "retorno") {
      failEmail = false;
      await confirmarCheckoutMensual(checkoutId);
      assert.equal((await registro()).estado, "pendiente");
      assert.equal(emails, 0);
      subscriptionStatus = "authorized";
      await confirmarCheckoutMensual(checkoutId);
      assert.equal((await registro()).estado, "activo");
      assert.equal((await registro()).mpSubscriptionId, subscriptionId);
      assert.equal((await registro()).confirmacionPagoPendienteEn, null);
      await confirmarCheckoutMensual(checkoutId);
      assert.equal(emails, 1);
      return;
    }

    assert.equal((await notificar("subscription_preapproval_plan", planId, "plan", Date.now())).status, 200);
    assert.equal((await notificar("subscription_preapproval", subscriptionId, "pendiente")).status, 200);
    assert.equal((await notificar("subscription_authorized_payment", invoiceId, "cobro-pendiente")).status, 200);
    assert.equal((await registro()).estado, "pendiente");
    assert.equal(emails, 0);

    subscriptionStatus = "authorized";
    const haceSeisMinutos = Math.floor(Date.now() / 1_000) - 360;
    assert.equal((await notificar("subscription_preapproval", subscriptionId, "evento-vencido", haceSeisMinutos)).status, 401);
    assert.equal((await notificar("subscription_preapproval", anotherSubscriptionId, "otro-pagador")).status, 200);
    assert.equal((await registro()).estado, "pendiente");
    assert.equal(emails, 0);

    paymentStatus = "approved";
    const primeraNotificacion = await notificar("subscription_authorized_payment", invoiceId, "pago");
    assert.equal(primeraNotificacion.status, 503, "Mercado Pago debe poder reintentar si falla el mail.");
    assert.equal((await registro()).estado, "activo");
    assert.equal((await registro()).mpSubscriptionId, subscriptionId);
    assert.equal((await registro()).mpPaymentId, "42");
    assert.ok((await registro()).confirmacionPagoPendienteEn);
    assert.equal(emails, 1);

    failEmail = false;
    const siguienteIntento = Date.now() + 15 * 60_000;
    const reloj = t.mock.method(Date, "now", () => siguienteIntento);
    assert.equal((await notificar("subscription_authorized_payment", invoiceId, "pago")).status, 200);
    reloj.mock.restore();
    assert.equal(emails, 2);
    assert.equal(idempotencyKeys[0], idempotencyKeys[1]);
    assert.notEqual(accessTokens[0], accessTokens[1]);
    assert.equal((await registro()).confirmacionPagoPendienteEn, null);
    assert.equal((await notificar("subscription_preapproval", subscriptionId, "autorizada")).status, 200);
    assert.equal((await notificar("subscription_authorized_payment", invoiceId, "pago")).status, 200);
    assert.equal((await sincronizarMecenasPorEmail(email)).estado, "activo");
    assert.equal(emails, 2, "Las notificaciones repetidas no deben enviar otro mail.");
  } finally {
    await prisma.webhookMercadoPago.deleteMany({ where: { requestId: { startsWith: suffix } } });
    await prisma.mecenas.deleteMany({ where: { email } });
    await prisma.$disconnect();
  }
});
