// Funcion de Netlify: recibe el webhook de Stripe cuando alguien paga, genera la clave
// de licencia (firmada con Ed25519, sin dependencias externas) y la manda por correo con Resend.
//
// Variables de entorno que hay que configurar en Netlify (Site configuration > Environment variables):
//   STRIPE_WEBHOOK_SECRET      -> la "Signing secret" que da Stripe al crear el webhook (empieza por whsec_)
//   LICENSE_PRIVATE_KEY_PEM    -> la clave privada Ed25519 (PEM) que genera IPSWFix; NUNCA se comparte
//   RESEND_API_KEY             -> la API key de Resend (empieza por re_)
//
// En Stripe, cada Payment Link debe llevar en "Metadata": plan = pro_annual   o   plan = founder

const crypto = require("crypto");

function verifyStripeSignature(rawBody, sigHeader, secret) {
  if (!sigHeader) return false;
  const parts = Object.fromEntries(
    sigHeader.split(",").map((p) => {
      const idx = p.indexOf("=");
      return [p.slice(0, idx), p.slice(idx + 1)];
    })
  );
  if (!parts.t || !parts.v1) return false;
  const signedPayload = `${parts.t}.${rawBody}`;
  const expected = crypto.createHmac("sha256", secret).update(signedPayload, "utf8").digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(parts.v1);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function base64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Reconstruye una clave PEM aunque haya llegado mal formada (por ejemplo si al
// pegarla desde el movil los saltos de linea se convirtieron en espacios).
function normalizePem(raw) {
  if (!raw) return raw;
  let pem = raw.trim().replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n");
  try {
    crypto.createPrivateKey(pem);
    return pem; // ya viene bien formada, no hace falta tocar nada
  } catch (e) {
    // sigue abajo e intenta reconstruirla
  }
  const match = pem.match(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/);
  if (!match) {
    throw new Error("LICENSE_PRIVATE_KEY_PEM: no se encontraron las cabeceras BEGIN/END");
  }
  const label = match[1];
  const body = match[2].replace(/\s+/g, "");
  const lines = body.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function signLicense(payloadObj) {
  const privateKey = crypto.createPrivateKey(normalizePem(process.env.LICENSE_PRIVATE_KEY_PEM));
  const payload = Buffer.from(JSON.stringify(payloadObj), "utf8");
  const signature = crypto.sign(null, payload, privateKey); // Ed25519
  return `${base64url(payload)}.${base64url(signature)}`;
}

const PLAN_NAMES = {
  founder: "Fundador (de por vida)",
  pro_annual: "Pro Anual",
  monthly: "Mensual",
  quarterly: "Trimestral",
  semiannual: "Semestral",
};

const PLAN_MONTHS = {
  pro_annual: 12,
  monthly: 1,
  quarterly: 3,
  semiannual: 6,
};

async function sendLicenseEmail(toEmail, plan, licenseKey) {
  const planName = PLAN_NAMES[plan] || plan;
  const text =
    `Hola,\n\n` +
    `Gracias por tu compra de IPSWFix ${planName}.\n\n` +
    `Tu clave de licencia es:\n\n${licenseKey}\n\n` +
    `Pegala dentro de IPSWFix, en "Actualizar a Pro" > "Ya tienes una licencia?".\n\n` +
    `Guardala en un lugar seguro: la necesitaras si reinstalas el programa.\n\n` +
    `Un saludo,\nIPSWFix`;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "IPSWFix <licencias@ipswfix.com>",
      to: [toEmail],
      subject: `Tu licencia de IPSWFix ${planName}`,
      text,
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend respondio ${res.status}: ${body}`);
  }
}

exports.handler = async (event) => {
  try {
    const sig = event.headers["stripe-signature"] || event.headers["Stripe-Signature"];
    const secret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!verifyStripeSignature(event.body, sig, secret)) {
      return { statusCode: 400, body: "Firma invalida" };
    }

    const stripeEvent = JSON.parse(event.body);

    if (stripeEvent.type === "checkout.session.completed") {
      const session = stripeEvent.data.object;
      const email = session.customer_details?.email || session.customer_email;
      const rawPlan = session.metadata?.plan;
      const plan = Object.prototype.hasOwnProperty.call(PLAN_NAMES, rawPlan) ? rawPlan : "pro_annual";

      if (!email) {
        console.error("checkout.session.completed sin email, session id:", session.id);
        return { statusCode: 200, body: "sin email, ignorado" };
      }

      const payload = { email, plan, issued: new Date().toISOString().slice(0, 10) };
      if (plan !== "founder") {
        const expires = new Date();
        expires.setMonth(expires.getMonth() + PLAN_MONTHS[plan]);
        payload.expires = expires.toISOString().slice(0, 10);
      }

      const licenseKey = signLicense(payload);
      await sendLicenseEmail(email, plan, licenseKey);
    }

    return { statusCode: 200, body: "ok" };
  } catch (err) {
    console.error(err);
    return { statusCode: 500, body: "error interno" };
  }
};
