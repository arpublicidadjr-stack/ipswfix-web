// Función de Netlify para generar licencias manualmente (sin pasar por Stripe),
// por ejemplo para dar una licencia a un amigo que va a testear la app.
//
// Reutiliza la MISMA variable de entorno LICENSE_PRIVATE_KEY_PEM que ya usa
// stripe-webhook.js, así que la clave privada nunca sale de Netlify.
//
// Variable de entorno NUEVA que hay que añadir en Netlify (Site configuration > Environment variables):
//   ADMIN_KEY   -> una contraseña que te inventes tú, solo para ti (ej: una cadena larga aleatoria)
//
// Uso, desde tu terminal, una vez desplegado:
//   curl -X POST https://ipswfix.com/.netlify/functions/admin-generar-licencia \
//     -H "Content-Type: application/json" \
//     -H "x-admin-key: TU_ADMIN_KEY" \
//     -d '{"email":"amigo@correo.com","plan":"founder"}'
//
// Planes válidos: founder (de por vida), pro_annual, monthly, quarterly, semiannual.

const crypto = require("crypto");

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

function base64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function normalizePem(raw) {
  if (!raw) return raw;
  let pem = raw.trim().replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n");
  try {
    crypto.createPrivateKey(pem);
    return pem;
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

exports.handler = async (event) => {
  try {
    if (event.httpMethod !== "POST") {
      return { statusCode: 405, body: "Method not allowed" };
    }

    const adminKey = event.headers["x-admin-key"] || event.headers["X-Admin-Key"];
    if (!process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
      return { statusCode: 401, body: "No autorizado" };
    }

    const body = JSON.parse(event.body || "{}");
    const email = body.email;
    const plan = Object.prototype.hasOwnProperty.call(PLAN_NAMES, body.plan) ? body.plan : "founder";

    if (!email) {
      return { statusCode: 400, body: "Falta email" };
    }

    const payload = { email, plan, issued: new Date().toISOString().slice(0, 10) };
    if (plan !== "founder") {
      const expires = new Date();
      expires.setMonth(expires.getMonth() + PLAN_MONTHS[plan]);
      payload.expires = expires.toISOString().slice(0, 10);
    }

    const licenseKey = signLicense(payload);

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, plan: PLAN_NAMES[plan], expires: payload.expires || null, licenseKey }),
    };
  } catch (err) {
    console.error(err);
    return { statusCode: 500, body: "Error interno: " + err.message };
  }
};
