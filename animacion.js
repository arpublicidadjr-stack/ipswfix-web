/*
 * Animación de scroll para ipswfix.com: GSAP + ScrollTrigger, con Lenis
 * para el scroll suave en escritorio (en móvil, scroll nativo).
 * Si el visitante pide "reducir movimiento", no se ejecuta nada de esto
 * y el contenido ya se ve completo gracias a las clases .no-js/.reduce-motion en estilo.css.
 */
(function () {
  "use strict";

  var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduceMotion) return;

  var isTouch = window.matchMedia("(pointer: coarse)").matches;

  if (typeof gsap === "undefined" || typeof ScrollTrigger === "undefined") return;
  gsap.registerPlugin(ScrollTrigger);

  // Scroll suave solo en escritorio; en móvil se deja el scroll nativo.
  var lenis = null;
  if (!isTouch && typeof Lenis !== "undefined") {
    lenis = new Lenis({ smoothWheel: true, syncTouch: false });
    lenis.on("scroll", ScrollTrigger.update);
    gsap.ticker.add(function (time) { lenis.raf(time * 1000); });
    gsap.ticker.lagSmoothing(0);
  }

  // Revela cada bloque marcado al entrar en pantalla.
  gsap.utils.toArray(".reveal").forEach(function (el, i) {
    gsap.fromTo(
      el,
      { opacity: 0, y: 24 },
      {
        opacity: 1,
        y: 0,
        duration: 0.6,
        ease: "power2.out",
        delay: (i % 3) * 0.06,
        scrollTrigger: { trigger: el, start: "top 88%" },
      }
    );
  });

  // Los enlaces internos (p. ej. "Ver precios") usan el scroll suave de Lenis.
  document.querySelectorAll('a[href^="#"]').forEach(function (a) {
    a.addEventListener("click", function (e) {
      var id = a.getAttribute("href").slice(1);
      var target = document.getElementById(id);
      if (!target) return;
      e.preventDefault();
      if (lenis) lenis.scrollTo(target, { offset: -20 });
      else target.scrollIntoView({ behavior: "smooth" });
    });
  });

  // Atenúa el botón flotante de chat mientras se hace scroll (en móvil puede
  // tapar texto o el botón "Comprar" de un plan al pasar por encima). Vuelve
  // a su tamaño normal 220ms después de dejar de desplazar.
  var waBtn = document.getElementById("waFloatBtn");
  if (waBtn) {
    var waScrollTimer = null;
    var onWaScroll = function () {
      waBtn.classList.add("en-scroll");
      clearTimeout(waScrollTimer);
      waScrollTimer = setTimeout(function () { waBtn.classList.remove("en-scroll"); }, 220);
    };
    window.addEventListener("scroll", onWaScroll, { passive: true });
    if (lenis) lenis.on("scroll", onWaScroll);
  }
})();
