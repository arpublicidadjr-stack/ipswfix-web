// POST /.netlify/functions/licencia-prueba
// Body: { email, device_hash, device_name?, app_version? }
// Prueba gratuita de 14 días (plan "trial"), una por correo y una por
// ordenador. Devuelve el token directamente, sin código.

const L = require("./_licencias");

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return L.errorJson(405, "metodo_no_permitido", "Método no permitido.");
  }
  const ip = L.clientIp(event);
  let deviceHash = null;
  try {
    const body = L.parseBody(event);
    const email = L.validEmail(body.email);
    deviceHash = L.validDeviceHash(body.device_hash);
    if (!email || !deviceHash) {
      return L.errorJson(400, "codigo_invalido",
        "Escribe un correo válido para activar tu prueba gratuita.");
    }

    if (await L.demasiadosIntentos("prueba", ip, deviceHash)) {
      return L.errorJson(429, "demasiados_intentos",
        "Demasiados intentos. Espera 15 minutos y vuelve a intentarlo.");
    }

    const existente = await L.sbSelectOne("licencias", {
      es_prueba: "eq.true",
      or: L.orFilter([["email", email], ["device_hash", deviceHash]]),
    });
    if (existente) {
      await L.registrarIntento("prueba", ip, deviceHash, false);
      return L.errorJson(409, "prueba_ya_usada",
        "La prueba gratuita ya se usó con este correo o en este ordenador. Puedes comprar IPSWFix Pro en ipswfix.com.");
    }

    const now = new Date();
    let licencia;
    try {
      licencia = await L.sbInsert("licencias", {
        codigo_hash: null,
        email,
        plan: "trial",
        products: "pro",
        estado: "activa",
        device_hash: deviceHash,
        device_name: L.cleanText(body.device_name, 120),
        activada_en: now.toISOString(),
        expires_at: L.expiresForPlan("trial", now).toISOString(),
        es_prueba: true,
      });
    } catch (e) {
      // Carrera: los índices únicos parciales de prueba saltan aquí.
      if (e.status === 409) {
        await L.registrarIntento("prueba", ip, deviceHash, false);
        return L.errorJson(409, "prueba_ya_usada",
          "La prueba gratuita ya se usó con este correo o en este ordenador. Puedes comprar IPSWFix Pro en ipswfix.com.");
      }
      throw e;
    }

    await L.registrarIntento("prueba", ip, deviceHash, true);
    return L.json(200, L.tokenResponse(licencia, deviceHash));
  } catch (err) {
    console.error("licencia-prueba:", err);
    return L.errorJson(500, "error_interno",
      "Error interno del servidor. Inténtalo de nuevo en unos minutos.");
  }
};
