/*
 * Lector de panic logs en el navegador (panic-logs.html).
 * Analiza el texto en el propio dispositivo del visitante: nada del contenido
 * del panic log se envia al servidor. Solo se consulta al servidor cuantas
 * lecturas gratis le quedan (sin mandar el contenido, solo "¿puedo?").
 */
(function () {
  "use strict";

  var LIMITE = 3;
  var ENDPOINT = "/.netlify/functions/panic-counter";

  var elTextarea = document.getElementById("panicTexto");
  var elArchivoInput = document.getElementById("panicArchivo");
  var elArchivoNombre = document.getElementById("panicArchivoNombre");
  var elBoton = document.getElementById("panicBoton");
  var elRestante = document.getElementById("panicRestante");
  var elResultado = document.getElementById("panicResultado");
  var elPaywall = document.getElementById("panicPaywall");
  var elHerramienta = document.getElementById("panicHerramienta");

  // --------- Diccionario de subsistemas conocidos (pistas orientativas) ---------
  var SUBSISTEMAS = [
    { re: /\bi2c\b/i, etiqueta: "Bus I2C", pista: "Suele apuntar a un componente conectado por I2C (sensor, táctil, NFC, controlador de carga…). Revisa esos conectores y componentes antes de pensar en la placa entera." },
    { re: /backlight|\bdcp\b|displayport|display pipe/i, etiqueta: "Pantalla / backlight", pista: "Relacionado con la pantalla o su controlador. Prueba con otra pantalla antes de seguir buscando." },
    { re: /batter|charg|\bsmc\b|\bpmu\b|power management/i, etiqueta: "Batería / carga", pista: "Apunta a la batería, la carga o la gestión de energía. Revisa la batería, el conector de carga y, si aplica, el IC de carga." },
    { re: /baseband|modem|cellular|\bqmi\b/i, etiqueta: "Banda base / módem", pista: "Relacionado con el módem celular. Revisa la antena, el módem y sus conexiones." },
    { re: /wifi|wlan|bluetooth|bcm|broadcom/i, etiqueta: "Wi-Fi / Bluetooth", pista: "Apunta al chip de conectividad. Revisa esa zona; si hubo contacto con líquido, inspecciónala con cuidado." },
    { re: /\bnand\b|flash storage|storage controller/i, etiqueta: "Almacenamiento (NAND)", pista: "Puede estar relacionado con el chip de almacenamiento. Si el panic se repite siempre igual, no descartes un problema de NAND." },
    { re: /secure enclave|\bsep\b/i, etiqueta: "Secure Enclave (SEP)", pista: "Relacionado con el Secure Enclave. Si Face ID o Touch ID también fallan, puede estar conectado." },
    { re: /thermal|temperature/i, etiqueta: "Térmico", pista: "Relacionado con la temperatura. Revisa los sensores térmicos y si el equipo se calienta de forma anómala." },
    { re: /watchdog/i, etiqueta: "Watchdog (bloqueo del sistema)", pista: "El sistema se quedó colgado y se reinició solo por seguridad. No siempre es hardware: a veces es software o firmware." },
    { re: /double\s*fault|machine\s*check|kernel\s*trap/i, etiqueta: "Fallo de CPU / trampa del kernel", pista: "Fallo de bajo nivel del procesador. Si se repite siempre de la misma forma, conviene mirar la placa." },
    { re: /\busb\b|lightning|type-?c/i, etiqueta: "Puerto de carga / datos", pista: "Relacionado con el puerto de carga. Revisa el conector y, si aplica, el IC de carga/datos." },
    { re: /audio|speaker|codec/i, etiqueta: "Audio", pista: "Relacionado con el subsistema de audio. Revisa altavoz, micrófono y su controlador." },
    { re: /camera|\bisp\b/i, etiqueta: "Cámara", pista: "Relacionado con la cámara o su procesador de imagen. Revisa el módulo de cámara y su conector." }
  ];

  // --------- Nombres comerciales de iPhone (identificador -> modelo) ---------
  var MODELOS_IPHONE = {
    "iPhone1,1": "iPhone (original)",
    "iPhone1,2": "iPhone 3G",
    "iPhone2,1": "iPhone 3GS",
    "iPhone3,1": "iPhone 4 (GSM)",
    "iPhone3,2": "iPhone 4 (GSM, 2012)",
    "iPhone3,3": "iPhone 4 (CDMA)",
    "iPhone4,1": "iPhone 4S",
    "iPhone5,1": "iPhone 5 (GSM)",
    "iPhone5,2": "iPhone 5 (Global)",
    "iPhone5,3": "iPhone 5C (GSM)",
    "iPhone5,4": "iPhone 5C (Global)",
    "iPhone6,1": "iPhone 5S (GSM)",
    "iPhone6,2": "iPhone 5S (Global)",
    "iPhone7,1": "iPhone 6 Plus",
    "iPhone7,2": "iPhone 6",
    "iPhone8,1": "iPhone 6S",
    "iPhone8,2": "iPhone 6S Plus",
    "iPhone8,4": "iPhone SE (1.ª generación)",
    "iPhone9,1": "iPhone 7",
    "iPhone9,2": "iPhone 7 Plus",
    "iPhone9,3": "iPhone 7",
    "iPhone9,4": "iPhone 7 Plus",
    "iPhone10,1": "iPhone 8",
    "iPhone10,2": "iPhone 8 Plus",
    "iPhone10,3": "iPhone X",
    "iPhone10,4": "iPhone 8",
    "iPhone10,5": "iPhone 8 Plus",
    "iPhone10,6": "iPhone X",
    "iPhone11,2": "iPhone XS",
    "iPhone11,4": "iPhone XS Max",
    "iPhone11,6": "iPhone XS Max",
    "iPhone11,8": "iPhone XR",
    "iPhone12,1": "iPhone 11",
    "iPhone12,3": "iPhone 11 Pro",
    "iPhone12,5": "iPhone 11 Pro Max",
    "iPhone12,8": "iPhone SE (2.ª generación)",
    "iPhone13,1": "iPhone 12 mini",
    "iPhone13,2": "iPhone 12",
    "iPhone13,3": "iPhone 12 Pro",
    "iPhone13,4": "iPhone 12 Pro Max",
    "iPhone14,2": "iPhone 13 Pro",
    "iPhone14,3": "iPhone 13 Pro Max",
    "iPhone14,4": "iPhone 13 mini",
    "iPhone14,5": "iPhone 13",
    "iPhone14,6": "iPhone SE (3.ª generación)",
    "iPhone14,7": "iPhone 14",
    "iPhone14,8": "iPhone 14 Plus",
    "iPhone15,2": "iPhone 14 Pro",
    "iPhone15,3": "iPhone 14 Pro Max",
    "iPhone15,4": "iPhone 15",
    "iPhone15,5": "iPhone 15 Plus",
    "iPhone16,1": "iPhone 15 Pro",
    "iPhone16,2": "iPhone 15 Pro Max",
    "iPhone17,1": "iPhone 16 Pro",
    "iPhone17,2": "iPhone 16 Pro Max",
    "iPhone17,3": "iPhone 16",
    "iPhone17,4": "iPhone 16 Plus",
    "iPhone17,5": "iPhone 16e",
    "iPhone18,1": "iPhone 17 Pro",
    "iPhone18,2": "iPhone 17 Pro Max",
    "iPhone18,3": "iPhone 17",
    "iPhone18,4": "iPhone Air",
    "iPhone18,5": "iPhone 17e"
  };

  function nombreDispositivo(identificador) {
    if (!identificador) return identificador;
    var nombre = MODELOS_IPHONE[identificador];
    return nombre ? (nombre + " (" + identificador + ")") : identificador;
  }

  function formatearVersion(v) {
    if (!v) return v;
    return v.replace(/^iPhone\s*OS\b/i, "iOS").replace(/^Mac\s*OS\s*X\b/i, "macOS");
  }

  // --------- Utilidades de analisis ---------

  function extraerObjetosJSON(texto) {
    var objetos = [];
    var resto = texto;
    var guard = 0;
    while (resto.length && guard < 10) {
      guard++;
      var inicio = resto.indexOf("{");
      if (inicio === -1) break;
      var profundidad = 0, fin = -1, dentroString = false, escape = false;
      for (var i = inicio; i < resto.length; i++) {
        var c = resto[i];
        if (dentroString) {
          if (escape) { escape = false; }
          else if (c === "\\") { escape = true; }
          else if (c === '"') { dentroString = false; }
          continue;
        }
        if (c === '"') { dentroString = true; continue; }
        if (c === "{") { profundidad++; }
        else if (c === "}") { profundidad--; if (profundidad === 0) { fin = i; break; } }
      }
      if (fin === -1) break;
      var candidato = resto.slice(inicio, fin + 1);
      try { objetos.push(JSON.parse(candidato)); } catch (e) { /* no era JSON valido, seguimos */ }
      resto = resto.slice(fin + 1);
    }
    return objetos;
  }

  function buscar(regex, texto) {
    var m = texto.match(regex);
    return m ? m[1].trim() : null;
  }

  function analizarPanic(textoOriginal) {
    var texto = textoOriginal.trim();
    var objetos = extraerObjetosJSON(texto);
    var datos = {};
    objetos.forEach(function (o) { Object.assign(datos, o); });

    var panicTexto = datos.panicString || datos.macOSPanicString || datos.exception || "";
    if (!panicTexto && objetos.length === 0) panicTexto = texto; // formato de texto plano, sin JSON

    if (!panicTexto || panicTexto.replace(/\s/g, "").length < 15) {
      return { ok: false, aviso: "No hemos reconocido esto como un panic log. Pega el texto completo o sube el archivo .ips/.panic tal cual, sin recortarlo." };
    }

    var razon =
      buscar(/panic\(cpu\s*\d+\s*caller\s*0x[0-9a-f]+\)\s*:\s*([^\n\r]+)/i, panicTexto) ||
      buscar(/^panic\s*:\s*(.+)$/im, panicTexto) ||
      panicTexto.split(/\r?\n/).find(function (l) { return l.trim().length > 0; });
    if (razon) razon = razon.replace(/\s+/g, " ").trim();
    if (razon && razon.length > 220) razon = razon.slice(0, 217) + "…";

    var identificadorDispositivo =
      datos.product || datos.ProductType ||
      buscar(/Product\s*:\s*([^\n\r]+)/i, panicTexto) ||
      buscar(/Hardware Model\s*:\s*([^\n\r]+)/i, panicTexto);
    var dispositivo = nombreDispositivo(identificadorDispositivo);

    var version =
      datos.os_version || datos.build_version ||
      buscar(/OS Version\s*:\s*([^\n\r]+)/i, panicTexto) ||
      datos.kernel_version ||
      buscar(/Kernel Version\s*:\s*([^\n\r]+)/i, panicTexto);
    version = formatearVersion(version);
    if (version && version.length > 90) version = version.slice(0, 87) + "…";

    var fecha = datos.date || datos.timestamp ||
      buscar(/Date\/Time\s*:\s*([^\n\r]+)/i, panicTexto);

    var causa = null;
    for (var i = 0; i < SUBSISTEMAS.length; i++) {
      if (SUBSISTEMAS[i].re.test(panicTexto)) { causa = SUBSISTEMAS[i]; break; }
    }

    return {
      ok: true,
      resumen: razon || "Panic detectado, sin una línea de motivo clara",
      dispositivo: dispositivo,
      version: version,
      fecha: fecha,
      causa: causa,
      textoCompleto: panicTexto
    };
  }

  // --------- Interfaz ---------

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function actualizarRestante(restante) {
    if (!elRestante || !elBoton) return;
    if (restante <= 0) {
      elRestante.textContent = "Has usado tus " + LIMITE + " lecturas gratis en la web.";
      elRestante.classList.add("agotado");
      elBoton.disabled = true;
      if (elPaywall) elPaywall.style.display = "block";
    } else {
      elRestante.innerHTML = "Te quedan <b>" + restante + "</b> de " + LIMITE + " lecturas gratis en la web.";
      elRestante.classList.remove("agotado");
      elBoton.disabled = false;
      if (elPaywall) elPaywall.style.display = "none";
    }
  }

  function consultarEstado() {
    fetch(ENDPOINT, { method: "GET" })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        // Si el servidor dio un error de verdad, no lo confundimos con "ya agotaste tus lecturas":
        // dejamos el boton activo y lo intentamos contar de nuevo al pulsar Analizar.
        if (!d || d.error) { actualizarRestante(LIMITE); return; }
        actualizarRestante(typeof d.restante === "number" ? d.restante : LIMITE);
      })
      .catch(function () { actualizarRestante(LIMITE); });
  }

  function renderizarResultado(r) {
    if (!elResultado) return;
    elResultado.classList.add("show");
    if (!r.ok) {
      elResultado.innerHTML = '<div class="panic-aviso">' + escapeHtml(r.aviso) + "</div>";
      return;
    }

    var tags = [];
    if (r.dispositivo) tags.push('<span class="panic-tag">Dispositivo: <b>' + escapeHtml(r.dispositivo) + "</b></span>");
    if (r.version) tags.push('<span class="panic-tag">Versión: <b>' + escapeHtml(r.version) + "</b></span>");
    if (r.fecha) tags.push('<span class="panic-tag">Fecha: <b>' + escapeHtml(r.fecha) + "</b></span>");

    var causaHtml;
    if (r.causa) {
      causaHtml =
        '<div class="panic-causa"><span class="etiqueta">Posible área implicada: ' +
        escapeHtml(r.causa.etiqueta) +
        "</span><p>" + escapeHtml(r.causa.pista) + "</p></div>";
    } else {
      causaHtml =
        '<div class="panic-causa"><span class="etiqueta">Sin pista clara</span><p>No hemos reconocido ninguna palabra clave de hardware en este panic. Puede ser un panic de software/kernel sin relación directa con un componente. Revisa el texto completo abajo.</p></div>';
    }

    elResultado.innerHTML =
      '<p class="panic-resumen">' + escapeHtml(r.resumen) + "</p>" +
      (tags.length ? '<div class="panic-tags">' + tags.join("") + "</div>" : "") +
      causaHtml +
      '<details class="panic-raw"><summary>Ver texto completo del panic</summary><pre>' +
      escapeHtml(r.textoCompleto) +
      "</pre></details>";
  }

  function leerArchivo(file) {
    var lector = new FileReader();
    lector.onload = function () {
      elTextarea.value = String(lector.result || "");
      if (elArchivoNombre) elArchivoNombre.textContent = file.name;
    };
    lector.readAsText(file);
  }

  if (elArchivoInput) {
    elArchivoInput.addEventListener("change", function (e) {
      var file = e.target.files && e.target.files[0];
      if (file) leerArchivo(file);
    });
  }

  if (elBoton) {
    elBoton.addEventListener("click", function () {
      var texto = (elTextarea.value || "").trim();
      if (!texto) {
        elTextarea.focus();
        return;
      }
      elBoton.disabled = true;
      elBoton.textContent = "Analizando…";

      fetch(ENDPOINT, { method: "POST" })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          elBoton.textContent = "Analizar panic log";
          // Un error real del servidor (por ejemplo, si algo falla al contar los usos)
          // NO debe mostrarse como "ya agotaste tus 3 lecturas": son dos cosas distintas.
          if (!d || d.error) {
            elBoton.disabled = false;
            if (elResultado) {
              elResultado.classList.add("show");
              elResultado.innerHTML = '<div class="panic-aviso">No hemos podido comprobar tus lecturas gratis ahora mismo. Vuelve a intentarlo en un momento; esto no ha gastado ninguna de tus 3 lecturas.</div>';
            }
            return;
          }
          if (!d.ok) {
            actualizarRestante(0);
            return;
          }
          actualizarRestante(d.restante);
          var resultado = analizarPanic(texto);
          renderizarResultado(resultado);
          if (elResultado && elResultado.scrollIntoView) {
            elResultado.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        })
        .catch(function () {
          elBoton.disabled = false;
          elBoton.textContent = "Analizar panic log";
          if (elResultado) {
            elResultado.classList.add("show");
            elResultado.innerHTML = '<div class="panic-aviso">No hemos podido conectar para comprobar tus lecturas gratis. Inténtalo de nuevo en unos segundos.</div>';
          }
        });
    });
  }

  if (elHerramienta) consultarEstado();
})();
