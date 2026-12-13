/*
 * Chat con IA de IPSWFix. Sustituye al bocadillo flotante antiguo: al pulsar
 * el boton flotante se abre este panel de chat (no tawk.to directamente).
 * Dentro del panel hay siempre un boton para "Hablar con un tecnico", que
 * abre el chat en vivo de tawk.to (atencion humana real), igual que antes.
 *
 * No necesita el texto de las conversaciones en ningun servidor propio: cada
 * mensaje se manda junto con el historial de la conversacion actual a
 * /.netlify/functions/chatbot, que es quien habla con la IA.
 */
(function () {
  "use strict";

  var ENDPOINT = "/.netlify/functions/chatbot";
  var ALMACEN_KEY = "ipswfix_chat_v1";

  var elBoton = document.getElementById("waFloatBtn");
  if (!elBoton) return;

  var mensajes = []; // { role: "user" | "assistant", content: string }
  var panelAbierto = false;
  var enviando = false;

  // --------- Construir el panel (una sola vez) ---------
  var panel = document.createElement("div");
  panel.className = "chat-panel";
  panel.setAttribute("aria-hidden", "true");
  panel.innerHTML =
    '<div class="chat-head">' +
      '<span>Asistente de IPSWFix</span>' +
      '<button type="button" class="chat-close" aria-label="Cerrar chat">&times;</button>' +
    "</div>" +
    '<div class="chat-cuerpo" id="chatCuerpo"></div>' +
    '<div class="chat-humano">' +
      '<button type="button" class="chat-humano-btn" id="chatHumanoBtn">Hablar con un técnico</button>' +
    "</div>" +
    '<form class="chat-form" id="chatForm">' +
      '<input type="text" class="chat-input" id="chatInput" placeholder="Escribe tu pregunta…" autocomplete="off" maxlength="1500">' +
      '<button type="submit" class="chat-enviar" aria-label="Enviar">➤</button>' +
    "</form>";
  document.body.appendChild(panel);

  var elCuerpo = document.getElementById("chatCuerpo");
  var elForm = document.getElementById("chatForm");
  var elInput = document.getElementById("chatInput");
  var elHumanoBtn = document.getElementById("chatHumanoBtn");
  var elCerrar = panel.querySelector(".chat-close");

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function pintarMensaje(rol, texto) {
    var burbuja = document.createElement("div");
    burbuja.className = "chat-burbuja " + (rol === "user" ? "chat-burbuja-user" : "chat-burbuja-bot");
    burbuja.innerHTML = escapeHtml(texto).replace(/\n/g, "<br>");
    elCuerpo.appendChild(burbuja);
    elCuerpo.scrollTop = elCuerpo.scrollHeight;
    return burbuja;
  }

  function guardar() {
    try { sessionStorage.setItem(ALMACEN_KEY, JSON.stringify(mensajes)); } catch (e) { /* almacenamiento no disponible, seguimos sin guardar */ }
  }

  function cargar() {
    try {
      var guardado = sessionStorage.getItem(ALMACEN_KEY);
      if (guardado) {
        var lista = JSON.parse(guardado);
        if (Array.isArray(lista)) {
          mensajes = lista;
          mensajes.forEach(function (m) { pintarMensaje(m.role, m.content); });
        }
      }
    } catch (e) { /* ignoramos, empezamos de cero */ }

    if (!mensajes.length) {
      pintarMensaje("assistant", "¡Hola! Soy el asistente de IPSWFix. Pregúntame lo que quieras sobre el programa, precios o descargas.");
    }
  }

  function abrirPanel() {
    panelAbierto = true;
    panel.classList.add("show");
    panel.setAttribute("aria-hidden", "false");
    elInput.focus();
  }

  function cerrarPanel() {
    panelAbierto = false;
    panel.classList.remove("show");
    panel.setAttribute("aria-hidden", "true");
  }

  elBoton.addEventListener("click", function () {
    if (panelAbierto) { cerrarPanel(); } else { abrirPanel(); }
  });
  elCerrar.addEventListener("click", cerrarPanel);

  elHumanoBtn.addEventListener("click", function () {
    if (window.Tawk_API && typeof Tawk_API.toggle === "function") {
      cerrarPanel();
      Tawk_API.toggle();
    }
  });

  elForm.addEventListener("submit", function (e) {
    e.preventDefault();
    if (enviando) return;
    var texto = (elInput.value || "").trim();
    if (!texto) return;

    pintarMensaje("user", texto);
    mensajes.push({ role: "user", content: texto });
    guardar();
    elInput.value = "";
    enviando = true;

    var burbujaEspera = pintarMensaje("assistant", "Escribiendo…");
    burbujaEspera.classList.add("chat-burbuja-espera");

    fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mensajes: mensajes }),
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        burbujaEspera.remove();
        enviando = false;
        var respuesta = (d && d.respuesta) || "No he podido responder ahora mismo. Escribe a soporte@ipswfix.com.";
        pintarMensaje("assistant", respuesta);
        mensajes.push({ role: "assistant", content: respuesta });
        guardar();
        if (d && d.ofrecerHumano) {
          elHumanoBtn.classList.add("destacar");
        }
      })
      .catch(function () {
        burbujaEspera.remove();
        enviando = false;
        pintarMensaje("assistant", "No hay conexión con el chat ahora mismo. Inténtalo de nuevo en un momento.");
      });
  });

  cargar();
})();
