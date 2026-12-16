// POST /.netlify/functions/licencia-convertir
// Body: { legacy_key, device_hash, device_name?, app_version? }
// Convierte una licencia larga antigua (firmada Ed25519, la que se enviaba
// por correo antes) en una licencia registrada atada a este ordenador, sin
// perder plan ni caducidad. Idempotente por hash de la legacy + mismo equipo;
// en otro equipo devuelve ya_activada_otro_equipo (hay que liberar primero).

const L = require("./_licencias");

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return L.errorJson(405, "metodo_no_permitido", "Método no permitido.");
  }
  const ip = L.clientIp(event);
  let deviceHash = null;
  try {
    const body = L.parseBody(event);
    deviceHash = L.validDeviceHash(body.device_hash);
    const legacyKey = typeof body.legacy_key === "string" ? body.legacy_key.trim() : "";
    if (!deviceHash || !legacyKey || legacyKey.length > 4096) {
      await L.registrarIntento("convertir", ip, deviceHash, false);
      return L.errorJson(400, "codigo_invalido", "La licencia antigua no es válida.");
    }

    if (await L.demasiadosIntentos("convertir", ip, deviceHash)) {
      return L.errorJson(429, "demasiados_intentos",
        "Demasiados intentos fallidos. Espera 15 minutos y vuelve a intentarlo.");
    }

    // Verificación Ed25519 con la clave pública derivada de la privada.
    const payload = L.verifySigned(legacyKey);
    const email = payload ? L.validEmail(payload.email) : null;
    const plan = payload && L.PLANES_VENDIBLES.includes(payload.plan) ? payload.plan : null;
    if (!payload || !email || !plan) {
      await L.registrarIntento("convertir", ip, deviceHash, false);
      return L.errorJson(400, "codigo_invalido",
        "La licencia antigua no es válida. Pega la clave completa que recibiste por correo.");
    }

    // Caducidad de la legacy: founder sin caducidad; el resto trae expires
    // YYYY-MM-DD (válida hasta el final de ese día UTC).
    let expiresAt = null;
    if (plan !== "founder") {
      if (typeof payload.expires !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(payload.expires)) {
        await L.registrarIntento("convertir", ip, deviceHash, false);
        return L.errorJson(400, "codigo_invalido", "La licencia antigua no es válida.");
      }
      expiresAt = new Date(`${payload.expires}T23:59:59.999Z`);
      if (Number.isNaN(expiresAt.getTime())) {
        await L.registrarIntento("convertir", ip, deviceHash, false);
        return L.errorJson(400, "codigo_invalido", "La licencia antigua no es válida.");
      }
    }

    const legacyHash = L.hashLegacy(legacyKey);
    let licencia = await L.sbSelectOne("licencias", { legacy_hash: `eq.${legacyHash}` });

    if (!licencia) {
      if (expiresAt && expiresAt.getTime() <= Date.now()) {
        await L.registrarIntento("convertir", ip, deviceHash, false);
        return L.errorJson(410, "caducada",
          "Tu licencia antigua ya caducó. Renueva tu plan en ipswfix.com para seguir usando IPSWFix Pro.");
      }
      try {
        licencia = await L.sbInsert("licencias", {
          codigo_hash: null,
          legacy_hash: legacyHash,
          email,
          plan,
          products: L.PRODUCTOS.includes(payload.products) ? payload.products : "pro",
          estado: "activa",
          device_hash: deviceHash,
          device_name: L.cleanText(body.device_name, 120),
          activada_en: new Date().toISOString(),
          expires_at: expiresAt ? expiresAt.toISOString() : null,
          es_prueba: false,
        });
        await L.registrarIntento("convertir", ip, deviceHash, true);
        return L.json(200, L.tokenResponse(licencia, deviceHash));
      } catch (e) {
        if (e.status !== 409) throw e;
        // Carrera: otro proceso la creó; seguimos con la fila existente.
        licencia = await L.sbSelectOne("licencias", { legacy_hash: `eq.${legacyHash}` });
        if (!licencia) throw e;
      }
    }

    const errEstado = L.estadoError(licencia);
    if (errEstado) {
      await L.marcarCaducadaSiVencio(licencia);
      await L.registrarIntento("convertir", ip, deviceHash, false);
      return L.errorJson(errEstado.status, errEstado.error, errEstado.message);
    }

    if (licencia.estado === "activa" && licencia.device_hash === deviceHash) {
      await L.registrarIntento("convertir", ip, deviceHash, true);
      return L.json(200, L.tokenResponse(licencia, deviceHash));
    }
    if (licencia.estado === "activa") {
      await L.registrarIntento("convertir", ip, deviceHash, false);
      return L.errorJson(409, "ya_activada_otro_equipo",
        "Esta licencia ya está activada en otro ordenador. Libérala primero desde ese equipo y después actívala aquí.");
    }

    // Liberada (o sin activar): se reactiva en este equipo, atómicamente.
    const rows = await L.sbUpdate("licencias",
      { id: `eq.${licencia.id}`, estado: "in.(sin_activar,liberada)" },
      {
        estado: "activa",
        device_hash: deviceHash,
        device_name: L.cleanText(body.device_name, 120),
        activada_en: new Date().toISOString(),
        liberada_en: null,
      });
    if (!rows || !rows.length) {
      await L.registrarIntento("convertir", ip, deviceHash, false);
      return L.errorJson(409, "ya_activada_otro_equipo",
        "Esta licencia acaba de activarse en otro ordenador. Si no has sido tú, escríbenos a soporte@ipswfix.com.");
    }
    await L.registrarIntento("convertir", ip, deviceHash, true);
    return L.json(200, L.tokenResponse(rows[0], deviceHash));
  } catch (err) {
    console.error("licencia-convertir:", err);
    return L.errorJson(500, "error_interno",
      "Error interno del servidor. Inténtalo de nuevo en unos minutos.");
  }
};
