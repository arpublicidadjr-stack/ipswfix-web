// Función de Netlify para ver estadísticas internas del sistema de licencias.
// Protegida con la misma x-admin-key que admin-generar-licencia. Devuelve
// SOLO conteos: nunca correos, códigos ni ninguna otra columna de la tabla.
//
// Variables de entorno en Netlify (ya existentes, no se tocan):
//   ADMIN_KEY
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY
//
// Uso:
//   curl -X POST https://ipswfix.com/.netlify/functions/admin-estadisticas \
//     -H "x-admin-key: TU_ADMIN_KEY"

const L = require("./_licencias");

exports.handler = async (event) => {
  try {
    if (event.httpMethod !== "POST") {
      return L.errorJson(405, "metodo_no_permitido", "Método no permitido.");
    }

    const headers = event.headers || {};
    const adminKey = headers["x-admin-key"] || headers["X-Admin-Key"];
    // Misma comprobación en tiempo constante que admin-generar-licencia.
    if (!process.env.ADMIN_KEY || !L.timingSafeStringEqual(adminKey, process.env.ADMIN_KEY)) {
      return L.errorJson(401, "no_autorizado", "No autorizado.");
    }

    const ahora = new Date();
    const nowIso = ahora.toISOString();
    const hoyInicioIso = new Date(Date.UTC(
      ahora.getUTCFullYear(), ahora.getUTCMonth(), ahora.getUTCDate()
    )).toISOString();
    const hace7diasIso = new Date(ahora.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

    // "No vencida": no revocada/caducada en BD, y si tiene expires_at (las
    // pruebas siempre lo tienen) que aún no haya pasado.
    const sinVencer = `(expires_at.is.null,expires_at.gt.${nowIso})`;

    const [
      pruebasTotales,
      pruebasActivas,
      pruebasHoy,
      pruebasUltimos7Dias,
      planMonthly,
      planProAnnual,
      planFounder,
      activaciones,
    ] = await Promise.all([
      L.sbCount("licencias", { es_prueba: "eq.true" }),
      L.sbCount("licencias", {
        es_prueba: "eq.true",
        estado: "not.in.(revocada,caducada)",
        or: sinVencer,
      }),
      L.sbCount("licencias", { es_prueba: "eq.true", created_at: `gte.${hoyInicioIso}` }),
      L.sbCount("licencias", { es_prueba: "eq.true", created_at: `gte.${hace7diasIso}` }),
      L.sbCount("licencias", { plan: "eq.monthly" }),
      L.sbCount("licencias", { plan: "eq.pro_annual" }),
      L.sbCount("licencias", { plan: "eq.founder" }),
      L.sbCount("licencias", { activada_en: "not.is.null" }),
    ]);

    return L.json(200, {
      ok: true,
      generado_en: nowIso,
      pruebas: {
        totales: pruebasTotales,
        activas: pruebasActivas,
        hoy: pruebasHoy,
        ultimos_7_dias: pruebasUltimos7Dias,
      },
      licencias_por_plan: {
        monthly: planMonthly,
        pro_annual: planProAnnual,
        founder: planFounder,
      },
      activaciones,
    });
  } catch (err) {
    console.error("admin-estadisticas:", err);
    return L.errorJson(500, "error_interno", "Error interno del servidor.");
  }
};
