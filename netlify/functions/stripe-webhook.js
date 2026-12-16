// Función de Netlify: webhook de Stripe para licencias de un solo uso.
//
// Al completarse un pago crea la licencia en Supabase, genera un código corto
// IPSW-XXXX-XXXX-XXXX (en BD solo va su HMAC) y lo envía por correo con
// Resend. También gestiona renovaciones, cancelaciones, reembolsos y
// disputas. Ya NO se envían licencias largas.
//
// Variables de entorno en Netlify:
//   STRIPE_WEBHOOK_SECRET      Signing secret del webhook (whsec_...)
//   STRIPE_SECRET_KEY          opcional pero recomendada: leer suscripción/
//                              factura/cargo en Stripe para enlazar eventos
//   LICENSE_PRIVATE_KEY_PEM    clave privada Ed25519 (firma tokens)
//   LICENSE_CODE_PEPPER        secreto para el HMAC de los códigos
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY
//   RESEND_API_KEY
//
// Cada Payment Link debe llevar en Metadata: plan = founder | pro_annual |
// monthly | quarterly | semiannual   (y opcionalmente products = pro | pack)
// Si falta el plan o no es válido NO se concede licencia (log + 200).
//
// Eventos a activar en Stripe:
//   checkout.session.completed, invoice.paid,
//   customer.subscription.updated, customer.subscription.deleted,
//   charge.refunded, charge.dispute.created
//   (opcional: checkout.session.async_payment_succeeded, mismo trato)

const crypto = require("crypto");
const L = require("./_licencias");

// ---------------------------------------------------------------------------
// Firma de Stripe (con tolerancia de timestamp anti-replay)
// ---------------------------------------------------------------------------

function verifyStripeSignature(rawBody, sigHeader, secret, toleranceSec = 300) {
  if (!sigHeader || !secret) return false;
  let timestamp = null;
  const signatures = [];
  for (const part of String(sigHeader).split(",")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "t") timestamp = v;
    if (k === "v1") signatures.push(v);
  }
  if (!timestamp || !signatures.length) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > toleranceSec) return false;
  const expected = crypto.createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
  const a = Buffer.from(expected);
  return signatures.some((sig) => {
    const b = Buffer.from(sig);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

// ---------------------------------------------------------------------------
// Ayudas Stripe
// ---------------------------------------------------------------------------

function idOf(x) {
  if (!x) return null;
  return typeof x === "string" ? x : (x.id || null);
}

async function stripeGet(path) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  try {
    const res = await fetch(`https://api.stripe.com/v1/${path}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!res.ok) {
      console.error(`Stripe GET ${path} -> ${res.status}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    console.error(`Stripe GET ${path} falló:`, e.message);
    return null;
  }
}

// Fin del periodo actual de una suscripción (API clásica y API 2025+, donde
// el periodo vive en los items). Devuelve Date o null.
function subscriptionPeriodEnd(sub) {
  if (!sub) return null;
  let ts = sub.current_period_end || null;
  if (!ts && sub.items && Array.isArray(sub.items.data)) {
    for (const item of sub.items.data) {
      if (item.current_period_end) ts = Math.max(ts || 0, item.current_period_end);
    }
  }
  return ts ? new Date(ts * 1000) : null;
}

function invoiceSubscriptionId(invoice) {
  return idOf(invoice.subscription) ||
    (invoice.parent && invoice.parent.subscription_details
      ? idOf(invoice.parent.subscription_details.subscription)
      : null);
}

function invoicePeriodEnd(invoice) {
  let ts = invoice.period_end || null;
  const lines = invoice.lines && Array.isArray(invoice.lines.data) ? invoice.lines.data : [];
  for (const line of lines) {
    if (line.period && line.period.end) ts = Math.max(ts || 0, line.period.end);
  }
  return ts ? new Date(ts * 1000) : null;
}

function invoicePaymentIntentId(invoice) {
  if (invoice.payment_intent) return idOf(invoice.payment_intent);
  const payments = invoice.payments && Array.isArray(invoice.payments.data)
    ? invoice.payments.data : [];
  for (const p of payments) {
    const pi = p.payment && p.payment.payment_intent;
    if (pi) return idOf(pi);
  }
  return null;
}

async function buscarPorSuscripcion(subscriptionId) {
  if (!subscriptionId) return null;
  return L.sbSelectOne("licencias", {
    stripe_subscription_id: `eq.${subscriptionId}`,
    order: "created_at.desc",
  });
}

// Localiza la licencia de un cargo (reembolso/disputa): por payment_intent,
// por la suscripción de su factura, o por cliente si solo tiene una licencia.
async function buscarPorCargo(charge) {
  const pi = idOf(charge.payment_intent);
  if (pi) {
    const lic = await L.sbSelectOne("licencias", { stripe_payment_intent_id: `eq.${pi}` });
    if (lic) return lic;
  }
  const invoiceId = idOf(charge.invoice);
  if (invoiceId) {
    const invoice = await stripeGet(`invoices/${invoiceId}`);
    const lic = await buscarPorSuscripcion(invoice ? invoiceSubscriptionId(invoice) : null);
    if (lic) return lic;
  }
  const customerId = idOf(charge.customer);
  if (customerId) {
    const rows = await L.sbSelect("licencias", {
      stripe_customer_id: `eq.${customerId}`,
      order: "created_at.desc",
      limit: "2",
    });
    if (rows && rows.length === 1) return rows[0];
    if (rows && rows.length > 1) {
      console.error("Cargo ambiguo: el cliente tiene varias licencias, no se revoca ninguna. charge:", charge.id);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Manejadores por evento
// ---------------------------------------------------------------------------

async function onCheckoutCompleted(session) {
  if (session.payment_status !== "paid") {
    console.log("checkout sin pago confirmado, ignorado. session:", session.id,
      "payment_status:", session.payment_status);
    return;
  }
  const email = L.validEmail(
    (session.customer_details && session.customer_details.email) || session.customer_email);
  const plan = session.metadata && L.PLANES_VENDIBLES.includes(session.metadata.plan)
    ? session.metadata.plan : null;
  if (!plan) {
    // Sin plan válido NO se concede nada (nada de plan por defecto).
    console.error("checkout.session.completed sin plan válido en metadata, NO se concede licencia. session:",
      session.id, "metadata:", JSON.stringify(session.metadata || {}));
    return;
  }
  if (!email) {
    console.error("checkout.session.completed sin email, NO se concede licencia. session:", session.id);
    return;
  }
  const products = session.metadata && L.PRODUCTOS.includes(session.metadata.products)
    ? session.metadata.products : "pro";
  const customerId = idOf(session.customer);
  const subscriptionId = idOf(session.subscription);
  const paymentIntentId = idOf(session.payment_intent);

  // ¿Ya existe? (reintento del webhook o invoice.paid llegó antes)
  let existente = await L.sbSelectOne("licencias", { stripe_session_id: `eq.${session.id}` });
  const porSesion = Boolean(existente);
  if (!existente && subscriptionId) existente = await buscarPorSuscripcion(subscriptionId);
  if (existente) {
    if (porSesion && existente.estado === "sin_activar") {
      // Reintento tras un fallo (p. ej. el correo): rotamos el código y
      // reenviamos; el código anterior queda invalidado.
      const rotada = await L.rotarCodigo(existente.id);
      if (rotada) await L.sendCodeEmail(existente.email, existente.plan, rotada.code);
    } else if (!existente.stripe_session_id) {
      // La creó invoice.paid y ya envió el correo: solo enlazamos la sesión.
      await L.sbUpdate("licencias", { id: `eq.${existente.id}` }, {
        stripe_session_id: session.id,
        stripe_customer_id: existente.stripe_customer_id || customerId,
        stripe_payment_intent_id: existente.stripe_payment_intent_id || paymentIntentId,
      });
    }
    return;
  }

  // Caducidad: founder sin caducidad; suscripción según su periodo actual;
  // pago único según los meses del plan.
  let expiresAt = L.expiresForPlan(plan);
  let stripeEstado = session.payment_status;
  if (subscriptionId && plan !== "founder") {
    const sub = await stripeGet(`subscriptions/${subscriptionId}`);
    const finPeriodo = subscriptionPeriodEnd(sub);
    if (finPeriodo) expiresAt = finPeriodo;
    if (sub && sub.status) stripeEstado = sub.status;
  }

  const { licencia, code } = await L.crearLicenciaConCodigo({
    email,
    plan,
    products,
    estado: "sin_activar",
    expires_at: expiresAt ? expiresAt.toISOString() : null,
    es_prueba: false,
    stripe_customer_id: customerId,
    stripe_subscription_id: subscriptionId,
    stripe_session_id: session.id,
    stripe_payment_intent_id: paymentIntentId,
    stripe_estado: stripeEstado,
  });
  // Si el correo falla, lanzamos: Stripe reintentará y rotaremos el código.
  await L.sendCodeEmail(email, plan, code);
  console.log("Licencia creada y código enviado. licencia:", licencia.id, "plan:", plan);
}

async function onInvoicePaid(invoice) {
  const subscriptionId = invoiceSubscriptionId(invoice);
  const customerId = idOf(invoice.customer);
  const finPeriodo = invoicePeriodEnd(invoice);
  const paymentIntentId = invoicePaymentIntentId(invoice);

  let licencia = await buscarPorSuscripcion(subscriptionId);

  if (!licencia) {
    // Puede ser la primera factura y que checkout aún no haya llegado (o se
    // haya perdido). Solo creamos si la suscripción declara un plan válido.
    let plan = invoice.metadata && L.PLANES_VENDIBLES.includes(invoice.metadata.plan)
      ? invoice.metadata.plan : null;
    let products = "pro";
    if (subscriptionId) {
      const sub = await stripeGet(`subscriptions/${subscriptionId}`);
      if (sub && sub.metadata) {
        if (!plan && L.PLANES_VENDIBLES.includes(sub.metadata.plan)) plan = sub.metadata.plan;
        if (L.PRODUCTOS.includes(sub.metadata.products)) products = sub.metadata.products;
      }
    }
    const email = L.validEmail(invoice.customer_email);
    if (!plan || !email || !subscriptionId) {
      console.error("invoice.paid sin licencia previa y sin plan/email para crearla, ignorada. invoice:",
        invoice.id, "plan:", plan);
      return;
    }
    const expiresAt = finPeriodo || L.expiresForPlan(plan);
    const creada = await L.crearLicenciaConCodigo({
      email,
      plan,
      products,
      estado: "sin_activar",
      expires_at: expiresAt ? expiresAt.toISOString() : null,
      es_prueba: false,
      stripe_customer_id: customerId,
      stripe_subscription_id: subscriptionId,
      stripe_payment_intent_id: paymentIntentId,
      stripe_estado: "active",
    });
    await L.sendCodeEmail(email, plan, creada.code);
    console.log("Licencia creada desde invoice.paid. licencia:", creada.licencia.id, "plan:", plan);
    return;
  }

  // Renovación: extendemos hasta el fin del periodo facturado (valor
  // absoluto, idempotente si Stripe reintenta el evento).
  const patch = { stripe_estado: "active" };
  if (customerId && !licencia.stripe_customer_id) patch.stripe_customer_id = customerId;
  if (paymentIntentId) patch.stripe_payment_intent_id = paymentIntentId;
  if (licencia.plan !== "founder") {
    let nuevoFin = finPeriodo;
    if (!nuevoFin && subscriptionId) {
      nuevoFin = subscriptionPeriodEnd(await stripeGet(`subscriptions/${subscriptionId}`));
    }
    if (!nuevoFin) {
      // Sin datos de periodo: sumamos la duración del plan desde el mayor
      // entre ahora y la caducidad actual.
      const base = licencia.expires_at && new Date(licencia.expires_at) > new Date()
        ? new Date(licencia.expires_at) : new Date();
      nuevoFin = L.expiresForPlan(licencia.plan, base);
    }
    if (!licencia.expires_at || nuevoFin > new Date(licencia.expires_at)) {
      patch.expires_at = nuevoFin.toISOString();
    }
  }
  // Si estaba caducada por impago y vuelve a pagar, se reactiva.
  if (licencia.estado === "caducada") {
    patch.estado = licencia.device_hash ? "activa" : "sin_activar";
  }
  // Una licencia revocada (reembolso/disputa) no resucita con un invoice.paid.
  await L.sbUpdate("licencias", { id: `eq.${licencia.id}` }, patch);
  console.log("Renovación aplicada. licencia:", licencia.id);
}

async function onSubscriptionUpdated(sub) {
  const licencia = await buscarPorSuscripcion(sub.id);
  if (!licencia) {
    console.log("subscription.updated sin licencia enlazada, ignorado. sub:", sub.id);
    return;
  }
  const finPeriodo = subscriptionPeriodEnd(sub);
  const patch = { stripe_estado: sub.status || licencia.stripe_estado };

  if (sub.status === "active" || sub.status === "trialing") {
    if (finPeriodo && licencia.plan !== "founder" &&
        (!licencia.expires_at || finPeriodo > new Date(licencia.expires_at))) {
      patch.expires_at = finPeriodo.toISOString();
    }
    if (licencia.estado === "caducada" && finPeriodo && finPeriodo > new Date()) {
      patch.estado = licencia.device_hash ? "activa" : "sin_activar";
    }
    if (sub.cancel_at_period_end) {
      // Cancelará al final del periodo: acceso hasta entonces, sin renovar.
      patch.stripe_estado = "cancel_at_period_end";
      if (finPeriodo && licencia.plan !== "founder") {
        patch.expires_at = finPeriodo.toISOString();
      }
    }
  } else if (sub.status === "past_due" || sub.status === "unpaid") {
    // Impago: no cortamos de golpe; el acceso dura hasta expires_at
    // (la gracia del token cubre el reintento de cobro de Stripe).
    if (finPeriodo && licencia.plan !== "founder" && !licencia.expires_at) {
      patch.expires_at = finPeriodo.toISOString();
    }
  } else if (sub.status === "canceled" || sub.status === "incomplete_expired") {
    // Cancelación efectiva: acceso hasta fin de periodo si aún queda.
    if (finPeriodo && finPeriodo > new Date() && licencia.plan !== "founder") {
      patch.expires_at = finPeriodo.toISOString();
    } else if (licencia.estado !== "revocada") {
      patch.estado = "caducada";
      if (licencia.plan !== "founder") patch.expires_at = new Date().toISOString();
    }
  }
  await L.sbUpdate("licencias", { id: `eq.${licencia.id}` }, patch);
  console.log("Suscripción actualizada. licencia:", licencia.id, "status:", sub.status);
}

async function onSubscriptionDeleted(sub) {
  const licencia = await buscarPorSuscripcion(sub.id);
  if (!licencia) {
    console.log("subscription.deleted sin licencia enlazada, ignorado. sub:", sub.id);
    return;
  }
  if (licencia.estado === "revocada") return;
  const finPeriodo = subscriptionPeriodEnd(sub);
  const ahora = new Date();
  // Si la suscripción terminó al llegar al fin del periodo (cancelación
  // programada), el acceso ya venció con el periodo. Si se borró antes de
  // tiempo (cancelación inmediata), el acceso termina ahora.
  const patch = { stripe_estado: sub.status || "canceled", estado: "caducada" };
  if (licencia.plan !== "founder") {
    patch.expires_at = finPeriodo && finPeriodo < ahora
      ? finPeriodo.toISOString()
      : ahora.toISOString();
  }
  await L.sbUpdate("licencias", { id: `eq.${licencia.id}` }, patch);
  console.log("Suscripción eliminada, licencia caducada. licencia:", licencia.id);
}

async function revocar(licencia, motivo) {
  await L.sbUpdate("licencias", { id: `eq.${licencia.id}` }, {
    estado: "revocada",
    stripe_estado: motivo,
  });
  console.log(`Licencia revocada (${motivo}). licencia:`, licencia.id);
}

async function onChargeRefunded(charge) {
  if (charge.amount_refunded < charge.amount) {
    console.log("Reembolso parcial, no se revoca. charge:", charge.id);
    return;
  }
  const licencia = await buscarPorCargo(charge);
  if (!licencia) {
    console.error("charge.refunded sin licencia localizada, revisar a mano. charge:", charge.id);
    return;
  }
  await revocar(licencia, "refunded");
}

async function onDisputeCreated(dispute) {
  let charge = null;
  const chargeId = idOf(dispute.charge);
  if (chargeId) charge = await stripeGet(`charges/${chargeId}`);
  if (!charge) {
    // Sin STRIPE_SECRET_KEY intentamos con lo que trae la disputa.
    charge = { id: chargeId, payment_intent: dispute.payment_intent, customer: null, invoice: null };
  }
  const licencia = await buscarPorCargo(charge);
  if (!licencia) {
    console.error("charge.dispute.created sin licencia localizada, revisar a mano. dispute:", dispute.id);
    return;
  }
  await revocar(licencia, "disputed");
}

// ---------------------------------------------------------------------------
// Handler con idempotencia por event id (tabla stripe_eventos)
// ---------------------------------------------------------------------------

exports.handler = async (event) => {
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : (event.body || "");
  const headers = event.headers || {};
  const sig = headers["stripe-signature"] || headers["Stripe-Signature"];

  if (!verifyStripeSignature(rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET)) {
    return { statusCode: 400, body: "Firma inválida" };
  }

  let stripeEvent;
  try {
    stripeEvent = JSON.parse(rawBody);
  } catch (e) {
    return { statusCode: 400, body: "JSON inválido" };
  }

  // Reclamar el evento: si ya se procesó, 200 sin repetir efectos. Si está
  // en curso (otra entrega simultánea), 500 para que Stripe reintente luego.
  try {
    await L.sbInsert("stripe_eventos", {
      event_id: stripeEvent.id,
      tipo: stripeEvent.type,
      procesado_en: null,
    });
  } catch (e) {
    if (e.status === 409) {
      const previo = await L.sbSelectOne("stripe_eventos", { event_id: `eq.${stripeEvent.id}` });
      if (previo && previo.procesado_en) {
        return { statusCode: 200, body: "duplicado, ya procesado" };
      }
      const reclamadoHace = previo && previo.created_at
        ? Date.now() - new Date(previo.created_at).getTime() : 0;
      if (reclamadoHace < 10 * 60 * 1000) {
        return { statusCode: 500, body: "evento en curso, reintentar" };
      }
      // Reclamo viejo sin terminar (la función murió): reprocesamos.
      await L.sbUpdate("stripe_eventos", { event_id: `eq.${stripeEvent.id}` },
        { created_at: new Date().toISOString() });
    } else {
      console.error("stripe-webhook: no se pudo registrar el evento:", e.message);
      return { statusCode: 500, body: "error interno" };
    }
  }

  try {
    const obj = stripeEvent.data && stripeEvent.data.object;
    switch (stripeEvent.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        await onCheckoutCompleted(obj);
        break;
      case "invoice.paid":
        await onInvoicePaid(obj);
        break;
      case "customer.subscription.updated":
        await onSubscriptionUpdated(obj);
        break;
      case "customer.subscription.deleted":
        await onSubscriptionDeleted(obj);
        break;
      case "charge.refunded":
        await onChargeRefunded(obj);
        break;
      case "charge.dispute.created":
        await onDisputeCreated(obj);
        break;
      default:
        console.log("Evento no gestionado, ignorado:", stripeEvent.type);
    }
    await L.sbUpdate("stripe_eventos", { event_id: `eq.${stripeEvent.id}` },
      { procesado_en: new Date().toISOString() });
    return { statusCode: 200, body: "ok" };
  } catch (err) {
    console.error("stripe-webhook:", stripeEvent.type, err);
    // Liberamos el reclamo para que el reintento de Stripe reprocese.
    try {
      await L.sbDelete("stripe_eventos", {
        event_id: `eq.${stripeEvent.id}`,
        procesado_en: "is.null",
      });
    } catch (e) {
      console.error("No se pudo liberar el reclamo del evento:", e.message);
    }
    return { statusCode: 500, body: "error interno" };
  }
};
