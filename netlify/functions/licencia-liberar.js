// POST /.netlify/functions/licencia-liberar
// Body: { token, device_hash }
// Verifica la firma del token y libera el ordenador: el código queda
// reactivable (una activación más, en el equipo que sea; al activarse
// vuelve a quedar atado). La prueba gratuita no se puede mover de equipo:
// se marca liberada pero conserva el device_hash para que no se pueda
// pedir otra prueba en ese ordenador con otro correo.

const L = require("./_licencias");

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return L.errorJson(405, "metodo_no_permitido", "Método no permitido.");
  }
  try {
    const body = L.parseBody(event);
    const deviceHash = L.validDeviceHash(body.device_hash);
    const payload = L.verifySigned(body.token);
    if (!deviceHash || !payload || payload.v !== "2" ||
        !L.UUID_RE.test(String(payload.license_id || ""))) {
      return L.errorJson(400, "codigo_invalido",
        "El token de licencia no es válido. Reinicia IPSWFix e inténtalo de nuevo.");
    }
    if (payload.device_hash !== deviceHash) {
      return L.errorJson(409, "equipo_no_coincide",
        "Este token pertenece a otro ordenador y no se puede liberar desde aquí.");
    }

    const licencia = await L.sbSelectOne("licencias", { id: `eq.${payload.license_id}` });
    if (!licencia) {
      return L.errorJson(404, "codigo_invalido", "No encontramos esa licencia.");
    }
    if (licencia.estado === "revocada") {
      return L.errorJson(403, "revocada",
        "Esta licencia ha sido revocada. Escríbenos a soporte@ipswfix.com si crees que es un error.");
    }
    if (licencia.estado === "liberada") {
      return L.json(200, { ok: true }); // idempotente: ya estaba liberada
    }
    if (licencia.estado === "activa" && licencia.device_hash !== deviceHash) {
      return L.errorJson(409, "equipo_no_coincide",
        "La licencia está activa en otro ordenador; libérala desde ese equipo.");
    }

    const patch = {
      estado: "liberada",
      liberada_en: new Date().toISOString(),
      device_name: null,
    };
    if (!licencia.es_prueba) {
      patch.device_hash = null; // el código puede activarse en otro equipo
    }
    const rows = await L.sbUpdate("licencias",
      { id: `eq.${licencia.id}`, estado: `eq.${licencia.estado}` }, patch);
    if (!rows || !rows.length) {
      // Cambió de estado entre la lectura y la actualización: releemos.
      const actual = await L.sbSelectOne("licencias", { id: `eq.${licencia.id}` });
      if (actual && actual.estado === "liberada") return L.json(200, { ok: true });
      return L.errorJson(409, "equipo_no_coincide",
        "La licencia cambió de estado; inténtalo de nuevo.");
    }
    return L.json(200, { ok: true });
  } catch (err) {
    console.error("licencia-liberar:", err);
    return L.errorJson(500, "error_interno",
      "Error interno del servidor. Inténtalo de nuevo en unos minutos.");
  }
};
