// Librería común de licencias IPSWFix (un solo uso, atadas a un ordenador).
//
// Este archivo NO es una función pública: el guion bajo inicial hace que Netlify
// no lo despliegue como endpoint. Lo usan stripe-webhook.js,
// admin-generar-licencia.js y las funciones licencia-*.js.
//
// Variables de entorno (solo en Netlify, nunca en la app ni en el repo):
//   LICENSE_PRIVATE_KEY_PEM     clave privada Ed25519 que firma los tokens
//   LICENSE_CODE_PEPPER         secreto largo para guardar los códigos como HMAC
//   SUPABASE_URL                URL del proyecto Supabase (ipswfix-tpv)
//   SUPABASE_SERVICE_ROLE_KEY   clave service_role (salta RLS; solo servidor)
//   RESEND_API_KEY              envío de correos
//
// Sin dependencias externas: solo crypto + fetch (Node 18+ en Netlify).

const crypto = require("crypto");

// ---------------------------------------------------------------------------
// Planes
// ---------------------------------------------------------------------------

const PLAN_NAMES = {
  founder: "Fundador (de por vida)",
  pro_annual: "Pro Anual",
  monthly: "Mensual",
  quarterly: "Trimestral",
  semiannual: "Semestral",
  trial: "Prueba gratuita (14 días)",
};

// Planes que se pueden comprar / generar a mano (trial solo vía licencia-prueba).
const PLANES_VENDIBLES = ["founder", "pro_annual", "monthly", "quarterly", "semiannual"];

const PLAN_MONTHS = {
  pro_annual: 12,
  monthly: 1,
  quarterly: 3,
  semiannual: 6,
};

const PRODUCTOS = ["pro", "pack"];

// ---------------------------------------------------------------------------
// Fechas (siempre UTC, formato YYYY-MM-DD en el token)
// ---------------------------------------------------------------------------

function fmtFecha(date) {
  return date.toISOString().slice(0, 10);
}

function addDays(date, days) {
  const d = new Date(date.getTime());
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

// Suma meses recortando el día si el mes destino es más corto (31 ene + 1 mes = 28 feb).
function addMonths(date, months) {
  const d = new Date(date.getTime());
  const dia = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const ultimoDia = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(dia, ultimoDia));
  return d;
}

// Fecha de caducidad para un plan recién comprado/generado. Founder: null.
function expiresForPlan(plan, from = new Date()) {
  if (plan === "founder") return null;
  if (plan === "trial") return addDays(from, 14);
  const meses = PLAN_MONTHS[plan];
  if (!meses) throw new Error(`Plan sin duración conocida: ${plan}`);
  return addMonths(from, meses);
}

// ---------------------------------------------------------------------------
// Código corto IPSW-XXXX-XXXX-XXXX
// Alfabeto de 31 símbolos sin ambiguos (sin 0, 1, I, L, O): 12 caracteres
// ≈ 59,5 bits de entropía. En la BD solo se guarda su HMAC-SHA256 con pepper.
// ---------------------------------------------------------------------------

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 31 símbolos

function generateCode() {
  const chars = [];
  while (chars.length < 12) {
    const bytes = crypto.randomBytes(24);
    for (const b of bytes) {
      if (b >= 248) continue; // 248 = 31*8, evita sesgo de módulo
      chars.push(CODE_ALPHABET[b % CODE_ALPHABET.length]);
      if (chars.length === 12) break;
    }
  }
  const s = chars.join("");
  return `IPSW-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

// Acepta el código con o sin guiones y en minúsculas. Devuelve la forma
// canónica IPSW-XXXX-XXXX-XXXX o null si no es válido.
function normalizeCode(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim().toUpperCase().replace(/[\s-]/g, "");
  if (s.startsWith("IPSW")) s = s.slice(4);
  if (s.length !== 12) return null;
  for (const c of s) {
    if (!CODE_ALPHABET.includes(c)) return null;
  }
  return `IPSW-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

function hashCode(code) {
  const pepper = process.env.LICENSE_CODE_PEPPER;
  if (!pepper) throw new Error("Falta LICENSE_CODE_PEPPER en Netlify");
  return crypto.createHmac("sha256", pepper).update(code, "utf8").digest("hex");
}

// Hash de la licencia larga antigua (alta entropía: SHA-256 basta).
function hashLegacy(legacyKey) {
  return crypto.createHash("sha256").update(String(legacyKey).trim(), "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Firma Ed25519: token = base64url(payloadJSON) + "." + base64url(firma)
// ---------------------------------------------------------------------------

function base64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(s) {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

// Reconstruye la clave PEM aunque haya llegado mal formada (saltos de línea
// convertidos en espacios al pegarla, etc.). Igual que el código anterior.
function normalizePem(raw) {
  if (!raw) throw new Error("Falta LICENSE_PRIVATE_KEY_PEM en Netlify");
  const pem = raw.trim().replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n");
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

function privateKey() {
  return crypto.createPrivateKey(normalizePem(process.env.LICENSE_PRIVATE_KEY_PEM));
}

function signPayload(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj), "utf8");
  const signature = crypto.sign(null, payload, privateKey()); // Ed25519
  return `${base64url(payload)}.${base64url(signature)}`;
}

// Verifica la firma con la clave pública derivada de la privada del entorno.
// Devuelve el payload (objeto) o null si la firma/formato no cuadran.
function verifySigned(token) {
  if (typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const payloadBytes = fromBase64url(parts[0]);
    const signature = fromBase64url(parts[1]);
    const publicKey = crypto.createPublicKey(privateKey());
    if (!crypto.verify(null, payloadBytes, publicKey, signature)) return null;
    const obj = JSON.parse(payloadBytes.toString("utf8"));
    return obj && typeof obj === "object" ? obj : null;
  } catch (e) {
    return null;
  }
}

// Payload del token v2. TODOS los valores son string.
// grace_until: trial = expires; founder = hoy+45; resto = min(expires, hoy+30).
function buildPayload(licencia, deviceHash, now = new Date()) {
  const expires = licencia.expires_at ? fmtFecha(new Date(licencia.expires_at)) : null;
  let graceUntil;
  if (licencia.plan === "trial" && expires) {
    graceUntil = expires;
  } else if (!expires) {
    graceUntil = fmtFecha(addDays(now, 45)); // founder
  } else {
    const mas30 = fmtFecha(addDays(now, 30));
    graceUntil = expires < mas30 ? expires : mas30;
  }
  const payload = {
    v: "2",
    license_id: String(licencia.id),
    email: String(licencia.email),
    plan: String(licencia.plan),
    products: PRODUCTOS.includes(licencia.products) ? licencia.products : "pro",
    issued: fmtFecha(now),
    device_hash: String(deviceHash),
    revalidate_after: fmtFecha(addDays(now, 7)),
    grace_until: graceUntil,
  };
  if (expires) payload.expires = expires; // founder: se omite
  // Orden estable según contrato (no afecta a la verificación, que firma bytes).
  const orden = ["v", "license_id", "email", "plan", "products", "issued", "expires",
    "device_hash", "revalidate_after", "grace_until"];
  const ordenado = {};
  for (const k of orden) {
    if (k in payload) ordenado[k] = payload[k];
  }
  return ordenado;
}

function issueToken(licencia, deviceHash, now = new Date()) {
  return signPayload(buildPayload(licencia, deviceHash, now));
}

// Respuesta estándar con token para activar/revalidar/prueba/convertir.
function tokenResponse(licencia, deviceHash) {
  return {
    ok: true,
    token: issueToken(licencia, deviceHash),
    license_id: licencia.id,
    plan: licencia.plan,
    products: PRODUCTOS.includes(licencia.products) ? licencia.products : "pro",
    email: licencia.email,
    expires: licencia.expires_at ? fmtFecha(new Date(licencia.expires_at)) : null,
  };
}

// ---------------------------------------------------------------------------
// Validaciones de entrada
// ---------------------------------------------------------------------------

function validEmail(raw) {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length > 254) return null;
  if (!/^[^\s@"]+@[^\s@"]+\.[^\s@"]{2,}$/.test(email)) return null;
  return email;
}

// Huella del ordenador que manda el cliente (hash; nunca datos personales).
function validDeviceHash(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (s.length < 16 || s.length > 256) return null;
  if (!/^[A-Za-z0-9._\-+/=:]+$/.test(s)) return null;
  return s;
}

function cleanText(raw, max) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().slice(0, max);
  return s || null;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// ---------------------------------------------------------------------------
// Supabase REST (PostgREST) con service_role. Sin dependencias.
// ---------------------------------------------------------------------------

function supabaseConfig() {
  const url = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Faltan SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY en Netlify");
  }
  return { url, key };
}

async function sbRequest(method, table, params, body, extraHeaders) {
  const { url, key } = supabaseConfig();
  const qs = params ? `?${new URLSearchParams(params).toString()}` : "";
  const res = await fetch(`${url}/rest/v1/${table}${qs}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(extraHeaders || {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (e) { data = text; }
  }
  if (!res.ok) {
    const err = new Error(`Supabase ${method} ${table} -> ${res.status}: ${String(text).slice(0, 500)}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }
  return data;
}

function sbSelect(table, params) {
  return sbRequest("GET", table, { select: "*", ...(params || {}) });
}

async function sbSelectOne(table, params) {
  const rows = await sbSelect(table, { ...(params || {}), limit: "1" });
  return rows && rows.length ? rows[0] : null;
}

async function sbInsert(table, row) {
  const rows = await sbRequest("POST", table, null, row);
  return Array.isArray(rows) ? rows[0] : rows;
}

// PATCH condicional: devuelve las filas realmente actualizadas (puede ser []).
function sbUpdate(table, params, patch) {
  return sbRequest("PATCH", table, params, patch);
}

function sbDelete(table, params) {
  return sbRequest("DELETE", table, params);
}

// Cuenta filas sin traerlas (cabecera Content-Range de PostgREST: */N).
// Para estadísticas: nunca trae columnas, solo el número.
async function sbCount(table, params) {
  const { url, key } = supabaseConfig();
  const qs = `?${new URLSearchParams({ select: "id", limit: "0", ...(params || {}) }).toString()}`;
  const res = await fetch(`${url}/rest/v1/${table}${qs}`, {
    method: "GET",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      Prefer: "count=exact",
    },
  });
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`Supabase COUNT ${table} -> ${res.status}: ${String(text).slice(0, 500)}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }
  const range = res.headers.get("content-range") || "";
  const m = range.match(/\/(\d+)$/);
  return m ? Number(m[1]) : 0;
}

// Filtro OR de PostgREST con valores entrecomillados (email/device/ip).
function orFilter(pairs) {
  const esc = (v) => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return `(${pairs.map(([col, val]) => `${col}.eq.${esc(val)}`).join(",")})`;
}

// ---------------------------------------------------------------------------
// Estado de una licencia: errores comunes del contrato
// ---------------------------------------------------------------------------

function isExpired(licencia, now = new Date()) {
  return Boolean(licencia.expires_at) && new Date(licencia.expires_at).getTime() <= now.getTime();
}

// Devuelve {status, error, message} si la licencia no puede usarse, o null.
function estadoError(licencia, now = new Date()) {
  if (licencia.estado === "revocada") {
    return {
      status: 403,
      error: "revocada",
      message: "Esta licencia ha sido revocada. Escríbenos a soporte@ipswfix.com si crees que es un error.",
    };
  }
  if (licencia.estado === "caducada" || isExpired(licencia, now)) {
    return {
      status: 410,
      error: "caducada",
      message: "Esta licencia ha caducado. Renueva tu plan en ipswfix.com para seguir usando IPSWFix Pro.",
    };
  }
  return null;
}

// Marca caducada en BD (best effort) cuando detectamos que ya venció.
async function marcarCaducadaSiVencio(licencia) {
  if (isExpired(licencia) && ["activa", "sin_activar", "liberada"].includes(licencia.estado)) {
    try {
      await sbUpdate("licencias",
        { id: `eq.${licencia.id}`, estado: `eq.${licencia.estado}` },
        { estado: "caducada" });
    } catch (e) {
      console.error("No se pudo marcar caducada:", e.message);
    }
  }
}

// Crea una licencia con código corto nuevo (reintenta si el hash colisiona,
// algo prácticamente imposible). Devuelve { licencia, code } — el código en
// claro solo existe aquí y en el correo/respuesta admin; en BD va el HMAC.
async function crearLicenciaConCodigo(baseRow) {
  for (let intento = 0; intento < 5; intento++) {
    const code = generateCode();
    try {
      const licencia = await sbInsert("licencias", { ...baseRow, codigo_hash: hashCode(code) });
      return { licencia, code };
    } catch (e) {
      if (e.status === 409 && String(e.body || "").includes("codigo_hash")) continue;
      throw e;
    }
  }
  throw new Error("No se pudo generar un código único");
}

// Rota el código de una licencia aún sin activar (p. ej. el correo falló y
// Stripe reintenta el webhook: el código anterior queda invalidado).
async function rotarCodigo(licenciaId) {
  for (let intento = 0; intento < 5; intento++) {
    const code = generateCode();
    try {
      const rows = await sbUpdate("licencias",
        { id: `eq.${licenciaId}`, estado: "eq.sin_activar" },
        { codigo_hash: hashCode(code) });
      if (!rows || !rows.length) return null;
      return { licencia: rows[0], code };
    } catch (e) {
      if (e.status === 409 && String(e.body || "").includes("codigo_hash")) continue;
      throw e;
    }
  }
  throw new Error("No se pudo rotar el código");
}

// ---------------------------------------------------------------------------
// Rate-limit básico de intentos (tabla intentos_activacion)
// 10 fallos en 15 minutos por IP o por equipo -> 429.
// ---------------------------------------------------------------------------

const RATE_LIMIT_FALLOS = 10;
const RATE_LIMIT_MINUTOS = 15;

function clientIp(event) {
  const h = event.headers || {};
  const direct = h["x-nf-client-connection-ip"] || h["X-Nf-Client-Connection-Ip"];
  if (direct) return String(direct).trim();
  const fwd = h["x-forwarded-for"] || h["X-Forwarded-For"];
  if (fwd) return String(fwd).split(",")[0].trim();
  return null;
}

async function demasiadosIntentos(accion, ip, deviceHash) {
  const desde = new Date(Date.now() - RATE_LIMIT_MINUTOS * 60 * 1000).toISOString();
  const pairs = [];
  if (ip) pairs.push(["ip", ip]);
  if (deviceHash) pairs.push(["device_hash", deviceHash]);
  if (!pairs.length) return false;
  try {
    const rows = await sbSelect("intentos_activacion", {
      select: "id",
      accion: `eq.${accion}`,
      exito: "eq.false",
      created_at: `gte.${desde}`,
      or: orFilter(pairs),
      limit: String(RATE_LIMIT_FALLOS),
    });
    return Array.isArray(rows) && rows.length >= RATE_LIMIT_FALLOS;
  } catch (e) {
    // Si el rate-limit falla, no bloqueamos al cliente legítimo.
    console.error("Rate-limit no disponible:", e.message);
    return false;
  }
}

async function registrarIntento(accion, ip, deviceHash, exito) {
  try {
    await sbInsert("intentos_activacion", {
      ip: ip || null,
      device_hash: deviceHash || null,
      accion,
      exito: Boolean(exito),
    });
  } catch (e) {
    console.error("No se pudo registrar el intento:", e.message);
  }
}

// ---------------------------------------------------------------------------
// Correo con el código corto (Resend)
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function sendCodeEmail(toEmail, plan, code) {
  if (!process.env.RESEND_API_KEY) throw new Error("Falta RESEND_API_KEY en Netlify");
  const planName = PLAN_NAMES[plan] || plan;
  const subject = `Tu código de activación de IPSWFix ${planName}`;

  const text =
    `Hola,\n\n` +
    `Gracias por tu compra de IPSWFix ${planName}.\n\n` +
    `Tu código de activación es:\n\n${code}\n\n` +
    `Cómo activarlo:\n` +
    `1. Abre IPSWFix en tu ordenador.\n` +
    `2. Ve a "Actualizar a Pro" > "Ya tienes una licencia?".\n` +
    `3. Escribe el código y pulsa "Activar".\n\n` +
    `Importante: el código es de un solo uso y queda atado a ese ordenador. ` +
    `No lo compartas: en otro equipo no funcionará.\n\n` +
    `Si cambias de ordenador, primero libera la licencia desde el equipo ` +
    `actual (en IPSWFix, sección de licencia, "Liberar este ordenador") y ` +
    `después activa el mismo código en el equipo nuevo.\n\n` +
    `Guarda este correo: necesitarás el código si reinstalas el programa.\n\n` +
    `¿Problemas? Escríbenos a soporte@ipswfix.com\n\n` +
    `Un saludo,\nEl equipo de IPSWFix`;

  const html =
    `<!DOCTYPE html><html lang="es"><body style="margin:0;padding:24px;background:#f4f6fb;font-family:Arial,Helvetica,sans-serif;color:#17233b">` +
    `<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;padding:32px;border:1px solid #dbe4f5">` +
    `<div style="font-size:22px;font-weight:bold;color:#1457d9">IPSWFix</div>` +
    `<h1 style="font-size:20px;margin:18px 0 8px">Tu código de activación</h1>` +
    `<p style="margin:0 0 16px;line-height:1.55">Gracias por tu compra de IPSWFix <strong>${escapeHtml(planName)}</strong>. ` +
    `Este es tu código de activación:</p>` +
    `<div style="background:#eef4ff;border:1px solid #bcd2fb;border-radius:12px;padding:18px;text-align:center;` +
    `font-family:Consolas,Menlo,monospace;font-size:26px;font-weight:bold;letter-spacing:2px;color:#0d3f9e">${escapeHtml(code)}</div>` +
    `<h2 style="font-size:16px;margin:24px 0 8px">Cómo activarlo</h2>` +
    `<ol style="margin:0;padding-left:20px;line-height:1.6">` +
    `<li>Abre IPSWFix en tu ordenador.</li>` +
    `<li>Ve a «Actualizar a Pro» &gt; «¿Ya tienes una licencia?».</li>` +
    `<li>Escribe el código y pulsa «Activar».</li></ol>` +
    `<p style="line-height:1.55"><strong>Importante:</strong> el código es de <strong>un solo uso</strong> y queda atado a ` +
    `<strong>un único ordenador</strong>. No lo compartas: en otro equipo no funcionará.</p>` +
    `<p style="line-height:1.55">Si cambias de ordenador, primero libera la licencia desde el equipo actual ` +
    `(en IPSWFix, sección de licencia, «Liberar este ordenador») y después activa el mismo código en el equipo nuevo.</p>` +
    `<p style="line-height:1.55">Guarda este correo: necesitarás el código si reinstalas el programa.</p>` +
    `<p style="line-height:1.55">¿Problemas? Escríbenos a ` +
    `<a href="mailto:soporte@ipswfix.com" style="color:#1457d9">soporte@ipswfix.com</a>.</p>` +
    `<p style="margin-top:24px">Un saludo,<br>El equipo de IPSWFix</p>` +
    `</div></body></html>`;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "IPSWFix <licencias@ipswfix.com>",
      to: [toEmail],
      reply_to: "soporte@ipswfix.com",
      subject,
      text,
      html,
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend respondió ${res.status}: ${String(body).slice(0, 300)}`);
  }
}

// ---------------------------------------------------------------------------
// Utilidades HTTP para las funciones
// ---------------------------------------------------------------------------

function json(statusCode, obj) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(obj),
  };
}

function errorJson(statusCode, error, message) {
  return json(statusCode, { ok: false, error, message });
}

function parseBody(event) {
  if (!event.body) return {};
  if (event.body.length > 32768) throw new Error("Cuerpo demasiado grande");
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, "base64").toString("utf8")
    : event.body;
  const obj = JSON.parse(raw);
  if (!obj || typeof obj !== "object") throw new Error("JSON no válido");
  return obj;
}

// Comparación en tiempo constante (con hash previo para igualar longitudes).
function timingSafeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

module.exports = {
  PLAN_NAMES,
  PLANES_VENDIBLES,
  PLAN_MONTHS,
  PRODUCTOS,
  fmtFecha,
  addDays,
  addMonths,
  expiresForPlan,
  generateCode,
  normalizeCode,
  hashCode,
  hashLegacy,
  signPayload,
  verifySigned,
  buildPayload,
  issueToken,
  tokenResponse,
  validEmail,
  validDeviceHash,
  cleanText,
  UUID_RE,
  sbSelect,
  sbSelectOne,
  sbInsert,
  sbUpdate,
  sbDelete,
  sbCount,
  orFilter,
  isExpired,
  estadoError,
  marcarCaducadaSiVencio,
  crearLicenciaConCodigo,
  rotarCodigo,
  clientIp,
  demasiadosIntentos,
  registrarIntento,
  sendCodeEmail,
  json,
  errorJson,
  parseBody,
  timingSafeStringEqual,
};
