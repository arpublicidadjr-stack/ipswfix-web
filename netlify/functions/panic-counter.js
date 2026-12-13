// Funcion de Netlify: lleva la cuenta de cuantas veces ha usado un visitante el
// lector de panic logs gratuito de la web (panic-logs.html), para limitarlo a
// LIMITE usos cada RESET_DIAS dias. No guarda el contenido del panic log ni la
// IP real: solo un hash (HMAC-SHA256) de la IP, para poder contar sin poder
// identificar al visitante a partir de lo guardado.
//
// Variables de entorno (Site configuration > Environment variables):
//   BLOBS_SITE_ID -> el "Site ID" de este sitio en Netlify. Se ve en
//                     Site configuration > General > Site details.
//   BLOBS_TOKEN   -> un "Personal access token" de Netlify, con acceso a Blobs.
//                     Se crea en User settings > Applications > Personal access tokens > New access token.
//   Ambas son OBLIGATORIAS en un sitio subido a mano (drag & drop), porque ese
//   tipo de despliegue no activa Netlify Blobs en automatico. Sin ellas, la
//   funcion falla con "The environment has not been configured to use Netlify Blobs".
//
//   PANIC_COUNTER_SECRET (opcional) -> cualquier cadena larga y secreta, usada
//                           como "pimienta" para el hash de la IP. Si no esta
//                           puesta, se usa un valor por defecto (funciona igual,
//                           pero es mejor ponerla).

const crypto = require("crypto");
const { getStore } = require("@netlify/blobs");

const LIMITE = 3;
const RESET_DIAS = 30;
const RESET_MS = RESET_DIAS * 24 * 60 * 60 * 1000;

function obtenerIp(event) {
  const h = event.headers || {};
  return (
    h["x-nf-client-connection-ip"] ||
    h["client-ip"] ||
    (h["x-forwarded-for"] || "").split(",")[0].trim() ||
    "desconocida"
  );
}

function hashIp(ip) {
  const secreto = process.env.PANIC_COUNTER_SECRET || "ipswfix-panic-counter-default";
  return crypto.createHmac("sha256", secreto).update(ip).digest("hex").slice(0, 32);
}

exports.handler = async (event) => {
  const headersComunes = { "Content-Type": "application/json", "Cache-Control": "no-store" };

  try {
    const ip = obtenerIp(event);
    const clave = hashIp(ip);
    const siteID = process.env.BLOBS_SITE_ID;
    const token = process.env.BLOBS_TOKEN;
    const store = (siteID && token)
      ? getStore({ name: "panic-logs-contador", siteID, token })
      : getStore("panic-logs-contador");

    let registro = (await store.get(clave, { type: "json" })) || { usos: 0, desde: Date.now() };

    // Si ha pasado el periodo de reinicio, empezamos de cero.
    if (Date.now() - registro.desde > RESET_MS) {
      registro = { usos: 0, desde: Date.now() };
    }

    if (event.httpMethod === "GET") {
      return {
        statusCode: 200,
        headers: headersComunes,
        body: JSON.stringify({ restante: Math.max(0, LIMITE - registro.usos), limite: LIMITE }),
      };
    }

    if (event.httpMethod === "POST") {
      if (registro.usos >= LIMITE) {
        return {
          statusCode: 200,
          headers: headersComunes,
          body: JSON.stringify({ ok: false, restante: 0, limite: LIMITE }),
        };
      }
      registro.usos += 1;
      await store.setJSON(clave, registro);
      return {
        statusCode: 200,
        headers: headersComunes,
        body: JSON.stringify({ ok: true, restante: LIMITE - registro.usos, limite: LIMITE }),
      };
    }

    return { statusCode: 405, headers: headersComunes, body: JSON.stringify({ error: "Metodo no permitido" }) };
  } catch (err) {
    return {
      statusCode: 500,
      headers: headersComunes,
      body: JSON.stringify({ error: "Error interno", detalle: String((err && err.message) || err) }),
    };
  }
};
