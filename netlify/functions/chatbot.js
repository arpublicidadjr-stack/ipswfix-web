// Funcion de Netlify: chatbot de IPSWFix para el boton de chat de la web.
// El visitante escribe en el panel de chat (chatbot-widget.js); esta funcion
// manda la conversacion a la IA de Anthropic (Claude) con un system prompt
// que describe honestamente el producto, y devuelve la respuesta.
//
// Variables de entorno necesarias (Site configuration > Environment variables):
//   ANTHROPIC_API_KEY -> clave de API de Anthropic (se crea en platform.claude.com,
//                        seccion "Get your Claude API key"). OBLIGATORIA.
//   BLOBS_SITE_ID / BLOBS_TOKEN -> las mismas que ya usa panic-counter.js, para
//                        limitar cuantos mensajes gratis puede mandar cada visitante
//                        al dia (asi una sola persona no puede vaciar el saldo de la
//                        cuenta de IA mandando miles de mensajes).
//
// Que NO hace esta funcion: no guarda el texto de las conversaciones en ningun
// sitio. Solo cuenta mensajes por visitante (igual que panic-counter.js: un hash
// de la IP, nunca la IP real) para aplicar el limite diario.

const crypto = require("crypto");
const { getStore } = require("@netlify/blobs");

const LIMITE_MENSAJES_DIA = 40;
const RESET_MS = 24 * 60 * 60 * 1000;
const ANTHROPIC_VERSION = "2026-10-21";
const MODELO = "claude-haiku-5-5";
const MAX_TOKENS = 500;
const MAX_MENSAJES_HISTORIAL = 12; // cuantos mensajes recientes de la conversacion se mandan a la IA
const MAX_CARACTERES_MENSAJE = 1500;

const SYSTEM_PROMPT = `Eres el asistente de chat de ipswfix.com, la web de IPSWFix: un programa de diagnostico, restauracion y lectura de panic logs para iPhone, hecho por un tecnico de reparacion para otros tecnicos de reparacion. Hablas con tecnicos de talleres de reparacion, casi siempre desde el movil.

Reglas:
- Responde siempre en el idioma en el que te escribe la persona (si escribe en espanol, respondes en espanol; si escribe en ingles, respondes en ingles; etc). Por defecto, espanol de Espana.
- Respuestas breves y concretas, como en un chat real: unas pocas frases, nunca un ensayo. Puedes usar saltos de linea cortos si ayuda a leer.
- Solo hablas de IPSWFix (el programa y esta web). Si preguntan algo totalmente ajeno, redirige amablemente a temas de IPSWFix.
- Nunca inventes funciones, precios, plazos o politicas que no esten en esta informacion. Si no lo sabes con certeza, dilo y ofrece hablar con una persona.
- IPSWFix NO desbloquea Activation Lock, NO libera por operador y NO cambia numero de serie ni IMEI. Si preguntan por eso, dilo claramente: esa funcion no existe en IPSWFix.
- iPhone es una marca de Apple Inc. IPSWFix es un programa independiente, sin relacion con Apple. No describas ni muestres logos de Apple.
- Cuando no puedas resolver algo, cuando la persona lo pida explicitamente, o cuando se trate de un caso de facturacion/reembolso/licencia concreto que necesita revisarse a mano, termina tu mensaje EXACTAMENTE con la etiqueta [OFRECER_HUMANO] en una linea aparte (esa etiqueta nunca la ve la persona, la quita el sistema).

Informacion real sobre IPSWFix (no inventes nada fuera de esto):

Que es: diagnostico de iPhone conectado por cable. En segundos muestra piezas, bateria, emparejamiento y panic logs con las posibles fallas ordenadas, para ir descartando. Tambien hace restauracion de firmware con guia de errores.

Gratis (para siempre, no es una prueba):
- Informacion completa del equipo, piezas, seriales y emparejamiento.
- Bateria y monitor de carga.
- Panic logs ilimitados dentro del programa, con posibles fallas en orden, desde archivo o solo pegando el codigo.
- Firmware y restauracion, con guia de errores.
- Fotos del cliente: verlas y exportarlas, solo con autorizacion del propio iPhone.

Pro (de pago, activa funciones de taller):
- Monitor en vivo: corriente, tension, temperatura y cargador, con avisos automaticos.
- Historial de reparaciones.
- Comparacion entre el estado de entrada y el de salida del equipo.
- Informe en PDF con el logo del taller.

Precios Pro (renovacion automatica, se cancela cuando se quiera, salvo el plan Fundador que es pago unico):
- Mensual: 12 EUR / mes.
- Trimestral: 32 EUR / 3 meses.
- Semestral: 55 EUR / 6 meses.
- Pro Anual: 79 EUR / ano (el plan mas rentable).
- Fundador: 99 EUR pago unico, de por vida. Solo durante el lanzamiento, licencias limitadas.
Al comprar, la clave de licencia llega al instante por email para activarla dentro del programa.

Descarga: gratis para Mac (chip Apple Silicon o Intel) y para Windows 10/11 de 64 bits, desde el boton "Descargar gratis" de la portada. En Mac, la primera vez hay que ir a Ajustes del Sistema > Privacidad y seguridad > Seguridad y pulsar "Abrir de todos modos" (solo hace falta una vez).

Lector de panic logs en la propia web (ipswfix.com/panic-logs): se puede pegar o subir un panic log ahi mismo sin instalar nada, da el modelo de iPhone, la version de iOS, el motivo del panic y una posible pista de que subsistema esta implicado. En la web es gratis solo 3 lecturas; en el programa de escritorio la lectura de panic logs es ilimitada y gratis para siempre.

IPSWFix TPV: una funcion de taller/punto de venta que todavia no esta disponible, llega "muy pronto".

Contacto humano / soporte: soporte@ipswfix.com, Instagram @ipswfix, o seguir hablando por este mismo chat (el sistema ofrecera pasar con una persona cuando haga falta).

Legal: hay paginas de Terminos, Privacidad, Reembolsos y Aviso legal enlazadas en el pie de la web. Para un caso concreto de reembolso o licencia, no inventes la resolucion: ofrece pasar con una persona.`;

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
  return crypto.createHmac("sha256", secreto).update("chatbot:" + ip).digest("hex").slice(0, 32);
}

exports.handler = async (event) => {
  const headersComunes = { "Content-Type": "application/json", "Cache-Control": "no-store" };

  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers: headersComunes, body: JSON.stringify({ error: "Metodo no permitido" }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body || "{}");
  } catch (e) {
    return { statusCode: 400, headers: headersComunes, body: JSON.stringify({ error: "JSON invalido" }) };
  }

  const mensajes = Array.isArray(payload.mensajes) ? payload.mensajes : [];
  if (!mensajes.length) {
    return { statusCode: 400, headers: headersComunes, body: JSON.stringify({ error: "Falta el mensaje" }) };
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    return {
      statusCode: 500,
      headers: headersComunes,
      body: JSON.stringify({ error: "Error interno", detalle: "Falta configurar ANTHROPIC_API_KEY en las variables de entorno de Netlify." }),
    };
  }

  // --- Limite diario por visitante (usando el mismo almacen de Netlify Blobs que panic-counter.js) ---
  try {
    const ip = obtenerIp(event);
    const clave = hashIp(ip);
    const siteID = process.env.BLOBS_SITE_ID;
    const token = process.env.BLOBS_TOKEN;
    const store = (siteID && token)
      ? getStore({ name: "chatbot-contador", siteID, token })
      : getStore("chatbot-contador");

    let registro = (await store.get(clave, { type: "json" })) || { usos: 0, desde: Date.now() };
    if (Date.now() - registro.desde > RESET_MS) {
      registro = { usos: 0, desde: Date.now() };
    }
    if (registro.usos >= LIMITE_MENSAJES_DIA) {
      return {
        statusCode: 200,
        headers: headersComunes,
        body: JSON.stringify({
          respuesta: "Hemos llegado al limite de mensajes gratis por hoy en este chat automatico. Escribe a soporte@ipswfix.com o vuelve manana; tambien puedes seguir por Instagram @ipswfix.",
          ofrecerHumano: true,
        }),
      };
    }
    registro.usos += 1;
    await store.setJSON(clave, registro);
  } catch (e) {
    // Si falla el contador, dejamos pasar el mensaje (mejor responder de mas que dejar al visitante sin respuesta),
    // pero no interrumpimos el flujo normal del chat.
  }

  // --- Preparar la conversacion para la IA ---
  const historial = mensajes
    .slice(-MAX_MENSAJES_HISTORIAL)
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: String(m.content).slice(0, MAX_CARACTERES_MENSAJE) }));

  if (!historial.length || historial[historial.length - 1].role !== "user") {
    return { statusCode: 400, headers: headersComunes, body: JSON.stringify({ error: "La conversacion debe terminar con un mensaje del visitante" }) };
  }

  try {
    const respuestaIA = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: MODELO,
        max_tokens: MAX_TOKENS,
        system: SYSTEM_PROMPT,
        messages: historial,
      }),
    });

    const datos = await respuestaIA.json();

    if (!respuestaIA.ok) {
      return {
        statusCode: 200,
        headers: headersComunes,
        body: JSON.stringify({
          respuesta: "Ahora mismo no puedo responder (fallo tecnico del chat). Escribe a soporte@ipswfix.com y te ayudamos en persona.",
          ofrecerHumano: true,
        }),
      };
    }

    const bloqueTexto = (datos.content || []).find((b) => b.type === "text");
    let texto = bloqueTexto ? bloqueTexto.text : "";
    let ofrecerHumano = false;

    if (texto.includes("[OFRECER_HUMANO]")) {
      ofrecerHumano = true;
      texto = texto.replace("[OFRECER_HUMANO]", "").trim();
    }
    if (!texto) {
      texto = "No he entendido bien tu mensaje. Escribe a soporte@ipswfix.com y te respondemos en persona.";
      ofrecerHumano = true;
    }

    return {
      statusCode: 200,
      headers: headersComunes,
      body: JSON.stringify({ respuesta: texto, ofrecerHumano: ofrecerHumano }),
    };
  } catch (err) {
    return {
      statusCode: 200,
      headers: headersComunes,
      body: JSON.stringify({
        respuesta: "No he podido conectar para responder. Intentalo de nuevo en un momento, o escribe a soporte@ipswfix.com.",
        ofrecerHumano: true,
      }),
    };
  }
};
