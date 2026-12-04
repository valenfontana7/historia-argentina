import { randomUUID } from "node:crypto";
import {
  MercadoPagoConfig,
  Preference,
  PreApproval,
  PreApprovalPlan,
  Payment,
} from "mercadopago";
import { EstadoMecenas, PlanMecenas, type Mecenas } from "@prisma/client";
import { prisma } from "@/lib/db";
import { diasDePlan, planes, type PlanId } from "@/lib/membresia.config";
import {
  PlanNoDisponibleError,
  puedeCheckoutPlan,
  precioCheckout,
} from "@/lib/membresia-settings";
import { enviarConfirmacionMecenas } from "@/lib/email";
import { crearMagicToken } from "@/lib/auth";
import { sitio } from "@/lib/site.config";
import { registrarError, registrarEvento } from "@/lib/observabilidad";

function accessToken() {
  const token = process.env.MP_ACCESS_TOKEN;
  if (!token) throw new Error("Falta MP_ACCESS_TOKEN.");
  return token;
}

function clienteMp() {
  return new MercadoPagoConfig({ accessToken: accessToken() });
}

function baseUrl() {
  const raw = (process.env.NEXT_PUBLIC_SITE_URL ?? sitio.url).trim().replace(/\/$/, "");
  if (!/^https:\/\//i.test(raw)) {
    throw new Error(
      `NEXT_PUBLIC_SITE_URL inválida para MercadoPago (debe ser https). Valor actual no usable.`,
    );
  }
  return raw;
}

/** El SDK tira JSON plano; lo normalizamos a Error para logs y callers. */
function errorDesdeMp(error: unknown, contexto: string): Error {
  if (error instanceof Error) return error;
  if (error && typeof error === "object") {
    const e = error as {
      message?: unknown;
      error?: unknown;
      status?: unknown;
      cause?: unknown;
    };
    const partes = [contexto];
    if (e.status != null) partes.push(`status=${String(e.status)}`);
    if (typeof e.error === "string") partes.push(e.error);
    if (typeof e.message === "string") partes.push(e.message);
    if (Array.isArray(e.cause)) {
      const c0 = e.cause[0] as { description?: string; code?: string | number } | undefined;
      if (c0?.description) partes.push(String(c0.description));
      else if (c0?.code != null) partes.push(`code=${String(c0.code)}`);
    }
    return new Error(partes.filter(Boolean).join(" · ").slice(0, 400));
  }
  return new Error(`${contexto}: ${String(error)}`);
}

function emailValido(email: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

/**
 * Crea el checkout según el plan:
 * - mensual → PreApproval (suscripción recurrente)
 * - fundador → Preference (pago único anual)
 */
export async function crearCheckout(planId: PlanId, email: string) {
  if (!emailValido(email)) {
    throw new Error("Email inválido.");
  }
  const plan = planes[planId];
  if (!plan) throw new Error("Plan inexistente.");

  const emailNorm = email.toLowerCase().trim();
  const reference = `${planId}:${emailNorm}`;

  if (!(await puedeCheckoutPlan(planId, emailNorm))) {
    throw new PlanNoDisponibleError();
  }

  const precio = await precioCheckout(planId, emailNorm);

  const mecenas = await prisma.mecenas.upsert({
    where: { email: emailNorm },
    create: {
      email: emailNorm,
      plan: planId === "fundador" ? PlanMecenas.fundador : PlanMecenas.mensual,
      estado: EstadoMecenas.pendiente,
      esFundador: planId === "fundador",
    },
    update: {
      plan: planId === "fundador" ? PlanMecenas.fundador : PlanMecenas.mensual,
      esFundador: planId === "fundador",
    },
    select: { id: true },
  });

  if (planId === "mensual") {
    const suscripcion = await crearCheckoutMensual({
      reason: `${plan.nombre} a ${sitio.nombre}`,
      precio,
      moneda: plan.moneda,
      emailNorm,
      reference,
      mecenasId: mecenas.id,
    });
    if (suscripcion) return suscripcion;

    registrarEvento("warn", "checkout_mensual_fallback_preference", {
      plan: "mensual",
    });
  }

  return crearCheckoutPreference({
    planId,
    plan,
    precio,
    emailNorm,
    reference,
  });
}

async function crearCheckoutMensual(opts: {
  reason: string;
  precio: number;
  moneda: "ARS";
  emailNorm: string;
  reference: string;
  mecenasId: string;
}): Promise<{ initPoint: string; id?: string } | null> {
  const backUrl = `${baseUrl()}/membresia/gracias`;
  const planIdEnv = process.env.MP_PREAPPROVAL_PLAN_ID?.trim();

  const persistirSuscripcion = async (id: string, initPoint: string) => {
    await prisma.mecenas.update({
      where: { email: opts.emailNorm },
      data: { mpSubscriptionId: id },
    });
    return { initPoint, id };
  };

  // 1) Plan fijo en env (si lo cargaste desde el panel / preapproval_plan).
  if (planIdEnv) {
    try {
      const preapproval = new PreApproval(clienteMp());
      const result = await preapproval.create({
        body: {
          preapproval_plan_id: planIdEnv,
          reason: opts.reason,
          payer_email: opts.emailNorm,
          back_url: backUrl,
          status: "pending",
          external_reference: opts.reference,
        },
      });
      if (!result.id || !result.init_point) throw new Error("MercadoPago no devolvió el ID y el enlace de suscripción.");
      registrarEvento("info", "checkout_mensual_preapproval", { id: result.id, via: "plan_env" });
      return persistirSuscripcion(result.id, result.init_point);
    } catch (error) {
      registrarError("checkout_mensual_preapproval_fallo", error, {
        via: "plan_env",
        detalle: errorDesdeMp(error, "preapproval.create").message,
      });
    }
  }

  // 2) Suscripción sin plan asociado (docs MP: status pending obligatorio).
  try {
    const preapproval = new PreApproval(clienteMp());
    const result = await preapproval.create({
      body: {
        reason: opts.reason,
        auto_recurring: {
          frequency: 1,
          frequency_type: "months",
          transaction_amount: opts.precio,
          currency_id: opts.moneda,
        },
        payer_email: opts.emailNorm,
        back_url: backUrl,
        status: "pending",
        external_reference: opts.reference,
      },
    });
    if (!result.id || !result.init_point) throw new Error("MercadoPago no devolvió el ID y el enlace de suscripción.");
    registrarEvento("info", "checkout_mensual_preapproval", { id: result.id, via: "sin_plan" });
    return persistirSuscripcion(result.id, result.init_point);
  } catch (error) {
    registrarError("checkout_mensual_preapproval_fallo", error, {
      via: "sin_plan",
      detalle: errorDesdeMp(error, "preapproval.create").message,
    });
  }

  // 3) El enlace del plan crea la suscripción recién cuando el pagador la autoriza.
  const checkoutId = randomUUID();
  let plan;
  try {
    const planApi = new PreApprovalPlan(clienteMp());
    plan = await planApi.create({
      body: {
        reason: opts.reason,
        auto_recurring: {
          frequency: 1,
          frequency_type: "months",
          transaction_amount: opts.precio,
          currency_id: opts.moneda,
        },
        back_url: `${backUrl}?checkout=${checkoutId}`,
      },
    });
    if (!plan.id || !plan.init_point) throw new Error("MercadoPago no devolvió el ID y el enlace del plan.");
  } catch (error) {
    registrarError("checkout_mensual_preapproval_plan_fallo", error, {
      detalle: errorDesdeMp(error, "preapproval_plan.create").message,
    });
    return null;
  }
  await prisma.checkoutMensualMercadoPago.create({
    data: { id: checkoutId, mpPlanId: plan.id, mecenasId: opts.mecenasId },
  });
  registrarEvento("info", "checkout_mensual_preapproval_plan", { id: plan.id });
  return { initPoint: plan.init_point, id: plan.id };
}

async function crearCheckoutPreference(opts: {
  planId: PlanId;
  plan: (typeof planes)[PlanId];
  precio: number;
  emailNorm: string;
  reference: string;
}) {
  try {
    const preference = new Preference(clienteMp());
    const result = await preference.create({
      body: {
        items: [
          {
            id: opts.plan.id,
            title: `${opts.plan.nombre} a ${sitio.nombre}`,
            description: opts.plan.descripcion,
            quantity: 1,
            unit_price: opts.precio,
            currency_id: opts.plan.moneda,
          },
        ],
        payer: { email: opts.emailNorm },
        external_reference: opts.reference,
        metadata: { plan: opts.planId, email: opts.emailNorm },
        back_urls: {
          success: `${baseUrl()}/membresia/gracias?email=${encodeURIComponent(opts.emailNorm)}`,
          failure: `${baseUrl()}/membresia?error=pago`,
          pending: `${baseUrl()}/membresia/gracias?email=${encodeURIComponent(opts.emailNorm)}`,
        },
        auto_return: "approved",
        notification_url: `${baseUrl()}/api/mp/webhook`,
      },
    });

    const initPoint = result.init_point ?? result.sandbox_init_point;
    if (!initPoint) throw new Error("MercadoPago no devolvió init_point.");

    await prisma.mecenas.update({
      where: { email: opts.emailNorm },
      data: { mpPreferenceId: result.id ? String(result.id) : undefined },
    });

    return { initPoint, id: result.id };
  } catch (error) {
    throw errorDesdeMp(error, "preference.create");
  }
}

function parseReference(ref?: string | null): { plan: PlanId; email: string } | null {
  if (!ref || !ref.includes(":")) return null;
  const sep = ref.indexOf(":");
  const plan = ref.slice(0, sep);
  const email = ref.slice(sep + 1);
  if (plan !== "mensual" && plan !== "fundador") return null;
  if (!emailValido(email)) return null;
  return { plan, email: email.toLowerCase() };
}

function normalizarTipoWebhook(tipo: string) {
  const t = tipo.toLowerCase();
  if (t === "payment" || t.startsWith("payment.")) return "payment";
  if (t === "subscription_authorized_payment" || t.startsWith("subscription_authorized_payment.")) {
    return "authorized_payment";
  }
  if (
    t === "preapproval" ||
    t === "subscription" ||
    t === "subscription_preapproval" ||
    t.startsWith("subscription_preapproval.") ||
    t.startsWith("preapproval.") ||
    t.startsWith("subscription.")
  ) {
    return "preapproval";
  }
  return null;
}

function mecenasVigente(estado: EstadoMecenas, periodEnd: Date | null): boolean {
  if (estado !== EstadoMecenas.activo) return false;
  if (!periodEnd) return true;
  return periodEnd.getTime() > Date.now();
}

function suscripcionAutorizada(status?: string) {
  return status === "authorized" || status === "active";
}

async function enviarEmailsPostPago(
  email: string,
  planNombre: string,
  confirmacionPendiente?: { emitidoEn: number; clave: string },
) {
  try {
    if (process.env.NODE_ENV === "production" && !process.env.RESEND_API_KEY) {
      throw new Error("Falta RESEND_API_KEY.");
    }
    const token = await crearMagicToken(email, confirmacionPendiente?.emitidoEn);
    const confirmacion = await enviarConfirmacionMecenas(email, planNombre, token, confirmacionPendiente?.clave);
    if (!confirmacion.ok) {
      console.error("[mp] confirmación post-pago falló:", confirmacion.error);
      return { ok: false as const, error: confirmacion.error };
    }
    if (confirmacion.modo === "resend") {
      registrarEvento("info", "mp_confirmacion_email_aceptada", { envioId: confirmacion.id });
    }
    return { ok: true as const };
  } catch (error) {
    console.error("[mp] no se pudo enviar confirmación post-pago:", error);
    return { ok: false as const, error: String(error) };
  }
}

async function enviarConfirmacionPendiente(
  mecenas: Pick<Mecenas, "id" | "email" | "plan" | "confirmacionPagoPendienteEn">,
) {
  const pendienteDesde = mecenas.confirmacionPagoPendienteEn;
  if (!pendienteDesde) return null;

  // La clave de Resend identifica esta activación aunque un reintento tardío
  // necesite un enlace fresco. Los intentos cercanos también comparten el token.
  const inicio = Math.floor(pendienteDesde.getTime() / 1_000);
  const ventana = 10 * 60;
  const segundos = Math.max(0, Math.floor(Date.now() / 1_000) - inicio);
  const emitidoEn = inicio + Math.floor(segundos / ventana) * ventana;
  const envio = await enviarEmailsPostPago(mecenas.email, planes[mecenas.plan].nombre, {
    emitidoEn,
    clave: `confirmacion-pago/${mecenas.id}/${pendienteDesde.getTime()}`,
  });
  if (envio.ok) {
    await prisma.mecenas.updateMany({
      where: { id: mecenas.id, confirmacionPagoPendienteEn: pendienteDesde },
      data: { confirmacionPagoPendienteEn: null },
    });
  }
  return envio;
}

async function activarMecenas(opts: {
  email: string;
  plan: PlanId;
  paymentId?: string;
  subscriptionId?: string;
}) {
  const email = opts.email.toLowerCase().trim();
  const mecenas = await prisma.$transaction(async (tx) => {
    // El upsert con actualización toma el bloqueo de esta fila hasta guardar la activación.
    const existente = await tx.mecenas.upsert({
      where: { email },
      create: { email, plan: opts.plan },
      update: { email },
    });
    const yaVigente = mecenasVigente(existente.estado, existente.periodEnd);
    const ahora = new Date();
    const periodEnd = new Date(ahora);
    periodEnd.setDate(ahora.getDate() + diasDePlan(opts.plan));
    const mismoRecurso =
      (!opts.subscriptionId || opts.subscriptionId === existente.mpSubscriptionId) &&
      (!opts.paymentId || opts.paymentId === existente.mpPaymentId);

    return tx.mecenas.update({
      where: { id: existente.id },
      data: {
        plan: opts.plan,
        estado: EstadoMecenas.activo,
        esFundador: opts.plan === "fundador" ? true : undefined,
        mpPaymentId: opts.paymentId,
        mpSubscriptionId: opts.subscriptionId,
        periodEnd: yaVigente && mismoRecurso ? undefined : periodEnd,
        confirmacionPagoPendienteEn: yaVigente ? undefined : ahora,
      },
    });
  });
  return enviarConfirmacionPendiente(mecenas);
}

async function buscarPagoAprobado(reference: string): Promise<string | null> {
  const token = accessToken();
  const url = new URL("https://api.mercadopago.com/v1/payments/search");
  url.searchParams.set("external_reference", reference);
  url.searchParams.set("sort", "date_created");
  url.searchParams.set("criteria", "desc");

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    console.warn("[mp] búsqueda de pago falló:", res.status);
    return null;
  }

  const data = (await res.json()) as {
    results?: Array<{ id?: number | string; status?: string }>;
  };
  const aprobado = data.results?.find((p) => p.status === "approved");
  return aprobado?.id != null ? String(aprobado.id) : null;
}

/**
 * Fallback cuando el webhook tarda o no llega: consulta MP y activa + manda email.
 */
export async function sincronizarMecenasPorEmail(
  email: string,
  opts?: { reenviarEmail?: boolean },
) {
  if (!emailValido(email)) {
    throw new Error("Email inválido.");
  }
  if (!process.env.MP_ACCESS_TOKEN) {
    throw new Error("MercadoPago no configurado.");
  }

  const emailNorm = email.toLowerCase().trim();
  const mecenas = await prisma.mecenas.findUnique({ where: { email: emailNorm } });
  if (!mecenas) {
    return { ok: true as const, estado: "sin_registro" as const, emailEnviado: false as const };
  }

  const plan: PlanId = mecenas.plan === PlanMecenas.fundador ? "fundador" : "mensual";
  const resultadoActivacion = (envio: Awaited<ReturnType<typeof activarMecenas>>) => ({
    ok: true as const,
    estado: "activado" as const,
    emailEnviado: envio?.ok === true,
    errorEmail: envio?.ok === false ? envio.error : undefined,
  });

  if (mecenasVigente(mecenas.estado, mecenas.periodEnd)) {
    const pendiente = await enviarConfirmacionPendiente(mecenas);
    const envio = pendiente ?? (opts?.reenviarEmail ? await enviarEmailsPostPago(emailNorm, planes[plan].nombre) : null);
    if (envio) {
      return {
        ok: true as const,
        estado: "activo" as const,
        emailEnviado: envio.ok,
        errorEmail: envio.ok ? undefined : envio.error,
      };
    }
    return { ok: true as const, estado: "activo" as const, emailEnviado: false as const };
  }

  if (mecenas.mpSubscriptionId) {
    const preapproval = new PreApproval(clienteMp());
    const sub = await preapproval.get({ id: mecenas.mpSubscriptionId });
    if (suscripcionAutorizada(sub.status)) {
      const envio = await activarMecenas({
        email: emailNorm,
        plan,
        subscriptionId: mecenas.mpSubscriptionId,
      });
      return resultadoActivacion(envio);
    }

    // Suscripción: a veces el primer cobro aparece como payment antes que preapproval authorized
    const paymentId = await buscarPagoAprobado(`${plan}:${emailNorm}`);
    if (paymentId) {
      const envio = await activarMecenas({
        email: emailNorm,
        plan,
        paymentId,
        subscriptionId: mecenas.mpSubscriptionId,
      });
      return resultadoActivacion(envio);
    }

    return { ok: true as const, estado: "pendiente" as const, emailEnviado: false as const };
  }

  const reference = `${plan}:${emailNorm}`;
  const paymentId = mecenas.mpPaymentId ?? (await buscarPagoAprobado(reference));
  if (paymentId) {
    const envio = await activarMecenas({
      email: emailNorm,
      plan,
      paymentId,
    });
    return resultadoActivacion(envio);
  }

  return { ok: true as const, estado: "pendiente" as const, emailEnviado: false as const };
}

async function procesarPago(paymentId: string) {
  const pagoYaProcesado = await prisma.mecenas.findFirst({
    where: { mpPaymentId: String(paymentId) },
  });
  if (pagoYaProcesado) {
    const envio = await enviarConfirmacionPendiente(pagoYaProcesado);
    if (envio?.ok === false) throw new Error("Falló el envío del acceso de mecenas.");
    registrarEvento("info", "mp_pago_duplicado", { paymentId });
    return { ok: true, skipped: true as const };
  }

  const paymentApi = new Payment(clienteMp());
  const pago = await paymentApi.get({ id: paymentId });
  if (pago.status !== "approved") {
    return { ok: true, skipped: true as const };
  }

  const meta = pago.metadata as { plan?: string; email?: string } | undefined;
  const desdeMeta =
    meta?.plan && meta?.email && (meta.plan === "mensual" || meta.plan === "fundador")
      ? { plan: meta.plan as PlanId, email: meta.email.toLowerCase() }
      : null;
  const ref = parseReference(pago.external_reference) ?? desdeMeta;
  if (!ref) {
    console.warn("[mp] pago sin referencia usable:", paymentId);
    return { ok: false, error: "sin referencia" };
  }

  const envio = await activarMecenas({
    email: ref.email,
    plan: ref.plan,
    paymentId: String(paymentId),
  });
  if (envio?.ok === false) throw new Error("Falló el envío del acceso de mecenas.");
  return { ok: true };
}

async function buscarSuscripcionesDelCheckout(checkout: { mpPlanId: string; mecenas: { email: string } }) {
  const preapproval = new PreApproval(clienteMp());
  const { results } = await preapproval.search({
    options: { preapproval_plan_id: checkout.mpPlanId, payer_email: checkout.mecenas.email },
  });
  return results?.filter((sub) => sub.preapproval_plan_id === checkout.mpPlanId) ?? [];
}

/** Reconciliación al volver del enlace del plan si todavía no llegó el webhook. */
export async function confirmarCheckoutMensual(checkoutId: string) {
  const checkout = await prisma.checkoutMensualMercadoPago.findUnique({
    where: { id: checkoutId },
    include: { mecenas: { select: { email: true } } },
  });
  if (!checkout) return;
  const suscripciones = await buscarSuscripcionesDelCheckout(checkout);
  const autorizada = suscripciones.find((sub) => sub.id && suscripcionAutorizada(sub.status));
  if (!autorizada?.id) return;

  const envio = await activarMecenas({
    email: checkout.mecenas.email,
    plan: "mensual",
    subscriptionId: autorizada.id,
  });
  if (envio?.ok === false) throw new Error("Falló el envío del acceso de mecenas.");
}

async function procesarPreapproval(preapprovalId: string, paymentId?: string) {
  const preapproval = new PreApproval(clienteMp());
  const sub = (await preapproval.get({ id: preapprovalId })) as
    Awaited<ReturnType<PreApproval["get"]>> & { preapproval_plan_id?: string };
  if (sub.status === "cancelled" || sub.status === "paused") {
    await prisma.mecenas.updateMany({
      where: { mpSubscriptionId: preapprovalId },
      data: { estado: EstadoMecenas.cancelado, confirmacionPagoPendienteEn: null },
    });
  }
  if (paymentId && sub.status === "pending") {
    throw new Error("El cobro está aprobado y MercadoPago todavía informa la suscripción como pendiente.");
  }
  if (!suscripcionAutorizada(sub.status)) return { ok: true, skipped: true as const };

  const checkout = sub.preapproval_plan_id
    ? await prisma.checkoutMensualMercadoPago.findUnique({
        where: { mpPlanId: sub.preapproval_plan_id },
        include: { mecenas: { select: { email: true, mpSubscriptionId: true } } },
      })
    : null;
  const ref = parseReference(sub.external_reference);
  let email = ref?.email ?? sub.payer_email;
  let plan: PlanId = ref?.plan ?? "mensual";
  if (checkout) {
    if (checkout.mecenas.mpSubscriptionId !== preapprovalId) {
      const suscripciones = await buscarSuscripcionesDelCheckout(checkout);
      if (!suscripciones.some((candidata) => candidata.id === preapprovalId)) {
        registrarEvento("warn", "mp_suscripcion_sin_vinculo", { recursoId: preapprovalId });
        return { ok: true, skipped: true as const };
      }
    }
    email = checkout.mecenas.email;
    plan = "mensual";
  }
  if (!email || !emailValido(email)) {
    registrarEvento("warn", "mp_suscripcion_sin_email", { recursoId: preapprovalId });
    return { ok: false, error: "sin email" };
  }

  const envio = await activarMecenas({ email, plan, subscriptionId: preapprovalId, paymentId });
  if (envio?.ok === false) throw new Error("Falló el envío del acceso de mecenas.");
  return { ok: true };
}

async function procesarPagoRecurrente(invoiceId: string) {
  const respuesta = await fetch(`https://api.mercadopago.com/authorized_payments/${encodeURIComponent(invoiceId)}`, {
    cache: "no-store",
    headers: { Authorization: `Bearer ${accessToken()}` },
  });
  if (!respuesta.ok) {
    throw new Error(`MercadoPago no devolvió la factura de suscripción (HTTP ${respuesta.status}).`);
  }
  const factura = (await respuesta.json()) as {
    preapproval_id?: string;
    payment?: { id?: number | string; status?: string };
  };
  if (factura.payment?.status !== "approved" || !factura.preapproval_id || factura.payment.id == null) {
    return { ok: true, skipped: true as const };
  }
  return procesarPreapproval(factura.preapproval_id, String(factura.payment.id));
}

/**
 * Procesa notificaciones IPN / webhooks de MercadoPago.
 * Acepta query (?topic=&id=) o body JSON ({ type, data: { id } }).
 */
export async function procesarWebhook(input: {
  type?: string | null;
  dataId?: string | null;
  requestId?: string | null;
}) {
  const tipoRaw = input.type;
  const id = input.dataId;
  if (!tipoRaw || !id) return { ok: true, skipped: true as const };

  const tipo = normalizarTipoWebhook(tipoRaw);
  if (!tipo) {
    console.log("[mp/webhook] topic ignorado:", tipoRaw);
    return { ok: true, skipped: true as const };
  }

  const manejadores = {
    payment: procesarPago,
    preapproval: procesarPreapproval,
    authorized_payment: procesarPagoRecurrente,
  };
  const procesar = () => manejadores[tipo](id);
  const requestId = input.requestId;
  if (!requestId) return procesar();

  const previo = await prisma.webhookMercadoPago.findUnique({
    where: { requestId },
    select: { procesadoEn: true },
  });
  if (previo?.procesadoEn) {
    registrarEvento("info", "mp_webhook_duplicado", { requestId, tipo, recursoId: id });
    return { ok: true, skipped: true as const };
  }
  const resultado = await procesar();
  const procesadoEn = new Date();
  await prisma.webhookMercadoPago.upsert({
    where: { requestId },
    create: { requestId, tipo, recursoId: id, procesadoEn },
    update: { procesadoEn },
  });
  return resultado;
}
