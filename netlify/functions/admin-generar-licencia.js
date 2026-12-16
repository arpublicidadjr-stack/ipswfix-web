// Función de Netlify para generar códigos de activación manualmente
// (sin pasar por Stripe), por ejemplo para un tester o una venta en mano.
//
// El código corto queda registrado en Supabase (solo su HMAC) y se devuelve
// UNA vez en la respuesta. Ya no se generan licencias largas.
//
// Variables de entorno en Netlify:
//   ADMIN_KEY                  contraseña larga solo para ti (cabecera x-admin-key)
//   LICENSE_CODE_PEPPER        secreto para el HMAC de los códigos
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY
//   RESEND_API_KEY             solo si se pide enviar:true
//
// Uso:
//   curl -X POST https://ipswfix.com/.netlify/functions/admin-generar-licencia \
//     -H "Content-Type: application/json" \
//     -H "x-admin-key: TU_ADMIN_KEY" \
//     -d '{"email":"amigo@correo.com","plan":"founder","enviar":true}'
//
// Planes válidos: founder, pro_annual, monthly, quarterly, semiannual.
// products opcional: "pro" (defecto) o "pack".

const L = require("./_licencias");

exports.handler = async (event) => {
  try {
    if (event.httpMethod !== "POST") {
      return L.errorJson(405, "metodo_no_permitido", "Método no permitido.");
    }

    const headers = event.headers || {};
    const adminKey = headers["x-admin-key"] || headers["X-Admin-Key"];
    // Comparación en tiempo constante; sin ADMIN_KEY configurada, cerrado.
    if (!process.env.ADMIN_KEY || !L.timingSafeStringEqual(adminKey, process.env.ADMIN_KEY)) {
      return L.errorJson(401, "no_autorizado", "No autorizado.");
    }

    const body = L.parseBody(event);
    const email = L.validEmail(body.email);
    const plan = L.PLANES_VENDIBLES.includes(body.plan) ? body.plan : null;
    const products = body.products === undefined ? "pro"
      : (L.PRODUCTOS.includes(body.products) ? body.products : null);
    if (!email) {
      return L.errorJson(400, "email_invalido", "Falta un email válido.");
    }
    if (!plan) {
      return L.errorJson(400, "plan_invalido",
        `Plan no válido. Usa uno de: ${L.PLANES_VENDIBLES.join(", ")}.`);
    }
    if (!products) {
      return L.errorJson(400, "products_invalido", 'products debe ser "pro" o "pack".');
    }

    const expiresAt = L.expiresForPlan(plan);
    const { licencia, code } = await L.crearLicenciaConCodigo({
      email,
      plan,
      products,
      estado: "sin_activar",
      expires_at: expiresAt ? expiresAt.toISOString() : null,
      es_prueba: false,
    });

    let correoEnviado = false;
    let aviso = null;
    if (body.enviar === true) {
      try {
        await L.sendCodeEmail(email, plan, code);
        correoEnviado = true;
      } catch (e) {
        // El código ya existe: lo devolvemos igualmente para no perderlo.
        console.error("admin-generar-licencia: correo falló:", e.message);
        aviso = "El código se creó pero el correo no se pudo enviar; pásaselo tú al cliente.";
      }
    }

    return L.json(200, {
      ok: true,
      code,
      license_id: licencia.id,
      email,
      plan,
      plan_nombre: L.PLAN_NAMES[plan],
      products,
      expires: expiresAt ? L.fmtFecha(expiresAt) : null,
      correo_enviado: correoEnviado,
      ...(aviso ? { aviso } : {}),
    });
  } catch (err) {
    console.error("admin-generar-licencia:", err);
    return L.errorJson(500, "error_interno", "Error interno del servidor.");
  }
};
