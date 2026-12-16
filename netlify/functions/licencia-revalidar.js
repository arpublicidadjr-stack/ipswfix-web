// POST /.netlify/functions/licencia-revalidar
// Body: { license_id, device_hash }
// La app llama aquí cuando llega revalidate_after del token (cada ~7 días)
// y recibe un token fresco si la licencia sigue activa en ese ordenador.

const L = require("./_licencias");

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return L.errorJson(405, "metodo_no_permitido", "Método no permitido.");
  }
  try {
    const body = L.parseBody(event);
    const deviceHash = L.validDeviceHash(body.device_hash);
    const licenseId = typeof body.license_id === "string" ? body.license_id.trim() : "";
    if (!deviceHash || !L.UUID_RE.test(licenseId)) {
      return L.errorJson(400, "codigo_invalido", "Datos de licencia no válidos.");
    }

    const licencia = await L.sbSelectOne("licencias", { id: `eq.${licenseId}` });
    if (!licencia) {
      return L.errorJson(404, "codigo_invalido",
        "No encontramos esa licencia. Vuelve a activar tu código o escríbenos a soporte@ipswfix.com.");
    }

    const errEstado = L.estadoError(licencia);
    if (errEstado) {
      await L.marcarCaducadaSiVencio(licencia);
      return L.errorJson(errEstado.status, errEstado.error, errEstado.message);
    }

    if (licencia.estado !== "activa" || licencia.device_hash !== deviceHash) {
      return L.errorJson(409, "equipo_no_coincide",
        "Esta licencia ya no está activa en este ordenador. Activa tu código de nuevo o libera la licencia desde el otro equipo.");
    }

    return L.json(200, L.tokenResponse(licencia, deviceHash));
  } catch (err) {
    console.error("licencia-revalidar:", err);
    return L.errorJson(500, "error_interno",
      "Error interno del servidor. Inténtalo de nuevo en unos minutos.");
  }
};
