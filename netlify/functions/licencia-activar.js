// POST /.netlify/functions/licencia-activar
// Body: { code, device_hash, device_name?, app_version? }
// Activa un código corto de un solo uso atándolo a ese ordenador.
// Si ya estaba activo EN ESE MISMO ordenador, devuelve token igualmente
// (reinstalación). En otro ordenador: 409 ya_activada_otro_equipo.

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
    const code = L.normalizeCode(body.code);
    if (!deviceHash || !code) {
      await L.registrarIntento("activar", ip, deviceHash, false);
      return L.errorJson(400, "codigo_invalido",
        "El código no es válido. Revisa que lo has escrito tal cual aparece en tu correo (IPSW-XXXX-XXXX-XXXX).");
    }

    if (await L.demasiadosIntentos("activar", ip, deviceHash)) {
      return L.errorJson(429, "demasiados_intentos",
        "Demasiados intentos fallidos. Espera 15 minutos y vuelve a intentarlo.");
    }

    const licencia = await L.sbSelectOne("licencias", { codigo_hash: `eq.${L.hashCode(code)}` });
    if (!licencia) {
      await L.registrarIntento("activar", ip, deviceHash, false);
      return L.errorJson(400, "codigo_invalido",
        "Ese código no existe. Revisa el correo de compra o escríbenos a soporte@ipswfix.com.");
    }

    const errEstado = L.estadoError(licencia);
    if (errEstado) {
      await L.marcarCaducadaSiVencio(licencia);
      await L.registrarIntento("activar", ip, deviceHash, false);
      return L.errorJson(errEstado.status, errEstado.error, errEstado.message);
    }

    // Ya activa en este mismo ordenador: idempotente (reinstalación).
    if (licencia.estado === "activa" && licencia.device_hash === deviceHash) {
      await L.registrarIntento("activar", ip, deviceHash, true);
      return L.json(200, L.tokenResponse(licencia, deviceHash));
    }
    if (licencia.estado === "activa") {
      await L.registrarIntento("activar", ip, deviceHash, false);
      return L.errorJson(409, "ya_activada_otro_equipo",
        "Este código ya está activado en otro ordenador. Libera primero la licencia desde ese equipo (IPSWFix > sección de licencia > «Liberar este ordenador») y después actívalo aquí.");
    }

    // sin_activar o liberada: activación condicional (atómica) para que dos
    // equipos no puedan quedarse el código a la vez.
    const now = new Date().toISOString();
    const rows = await L.sbUpdate("licencias",
      { id: `eq.${licencia.id}`, estado: "in.(sin_activar,liberada)" },
      {
        estado: "activa",
        device_hash: deviceHash,
        device_name: L.cleanText(body.device_name, 120),
        activada_en: now,
        liberada_en: null,
      });
    if (!rows || !rows.length) {
      // Otro equipo ganó la carrera entre la lectura y la actualización.
      await L.registrarIntento("activar", ip, deviceHash, false);
      return L.errorJson(409, "ya_activada_otro_equipo",
        "Este código acaba de activarse en otro ordenador. Si no has sido tú, escríbenos a soporte@ipswfix.com.");
    }

    await L.registrarIntento("activar", ip, deviceHash, true);
    return L.json(200, L.tokenResponse(rows[0], deviceHash));
  } catch (err) {
    console.error("licencia-activar:", err);
    return L.errorJson(500, "error_interno",
      "Error interno del servidor. Inténtalo de nuevo en unos minutos.");
  }
};
