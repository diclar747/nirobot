// Ventana remota de Facebook: en el servidor Chrome no tiene pantalla, así que acá se muestra una
// captura de la pestaña que se refresca sola, y los clics/teclas se mandan a /api/browser/input.
// Sirve para iniciar sesión (código de verificación y captcha incluidos) y para vincular Instagram.
//
// Para que se vea bien en cualquier pantalla, la pestaña del servidor toma el tamaño del recuadro donde se muestra:
// la captura queda 1 a 1 (nítida) en vez de achicarse. Además hay zoom, un botón que amplía el captcha y el campo
// de texto se oculta solo cuando el cursor está en una contraseña.
export function createRemoteView({ base, toast, refresh, onSessionImport = null }) {
  let box = null;
  let fullPage = false;
  let timer = null;
  let sending = Promise.resolve();
  let info = {};
  let zoom = "fit"; // "fit" = entra entero; un número = tamaño real × zoom, con desplazamiento
  let reveal = false; // la persona pidió ver lo que escribe aunque sea una contraseña
  let lastViewport = null;
  let resizeTimer = null;
  let loading = false;
  let objectUrl = null;
  let captchaNoticed = false;

  let inFlight = 0;
  function setBusy(delta) {
    inFlight += delta;
    box?.querySelector(".rv-screen")?.classList.toggle("rv-busy", inFlight > 0);
  }

  async function send(payload) {
    setBusy(1);
    sending = sending.then(async () => {
      const response = await fetch(`${base}/api/browser/input`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.ok === false) throw new Error(result.error || `HTTP ${response.status}`);
      reload();
    }).catch((error) => toast(error.message, { error: true })).finally(() => setBusy(-1));
    return sending;
  }

  // Una captura por vez: si la anterior todavía no llegó, no se pide otra (antes se apilaban en conexiones lentas).
  async function reload() {
    const image = box?.querySelector("img");
    if (!image || loading) return;
    loading = true;
    try {
      const response = await fetch(`${base}/api/browser/screen?q=${typeof zoom === "number" && zoom > 1 ? 90 : 80}&t=${Date.now()}`, { cache: "no-store" });
      if (!response.ok) return;
      try { info = JSON.parse(decodeURIComponent(response.headers.get("x-remote-info") || "%7B%7D")) || {}; } catch { info = {}; }
      const blob = await response.blob();
      if (!box) return;
      const next = URL.createObjectURL(blob);
      image.onload = () => { image.classList.remove("rv-loading"); applyZoom(); };
      image.src = next;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = next;
      updateHints();
    } catch { /* se reintenta en el próximo ciclo */ } finally {
      loading = false;
    }
  }

  // Campo de texto: se oculta solo si el cursor está en una contraseña de Facebook (o si la persona lo pidió).
  function updateHints() {
    if (!box) return;
    const input = box.querySelector("[data-rv-text] input");
    const eye = box.querySelector("[data-rv='reveal']");
    const secret = Boolean(info.password);
    const hidden = secret && !reveal;
    if (input && input.type !== (hidden ? "password" : "text")) input.type = hidden ? "password" : "text";
    if (input) input.placeholder = secret ? "Contraseña (se escribe oculta)" : "Pegar texto (usuario, código…)";
    if (eye) {
      eye.hidden = !secret;
      eye.textContent = reveal ? "Ocultar" : "Mostrar";
      eye.setAttribute("aria-pressed", String(reveal));
    }
    box.querySelector(".rv-text")?.classList.toggle("rv-secret", hidden);
    const captchaButton = box.querySelector("[data-rv='captcha']");
    if (captchaButton) captchaButton.hidden = !info.captcha;
    if (info.captcha && !captchaNoticed) {
      captchaNoticed = true;
      toast("Facebook pide un captcha. Usá «Ampliar captcha» para verlo grande; los clics funcionan igual.");
    }
    if (!info.captcha) captchaNoticed = false;
  }

  // Lugar disponible para la pantalla, en píxeles de la página del panel.
  function available() {
    const screen = box?.querySelector(".rv-screen");
    if (!screen) return null;
    const width = Math.floor(screen.clientWidth - 2);
    const height = fullPage ? Math.floor(screen.clientHeight - 2) : Math.floor(window.innerHeight - screen.getBoundingClientRect().top - 48);
    return { width, height: Math.max(420, height) };
  }

  // La pestaña del servidor toma ese tamaño: así la captura se ve a tamaño real, nítida.
  function fitViewport() {
    const size = available();
    if (!size || size.width < 200) return;
    // Alto mínimo 560: con menos, el inicio de sesión y el captcha de Facebook no entran y hay que desplazarse.
    const target = { width: Math.max(480, Math.min(1600, size.width)), height: Math.max(560, Math.min(1200, size.height)) };
    if (lastViewport && Math.abs(lastViewport.width - target.width) < 24 && Math.abs(lastViewport.height - target.height) < 24) return;
    lastViewport = target;
    send({ action: "viewport", ...target });
  }

  function applyZoom() {
    const image = box?.querySelector("img");
    const screen = box?.querySelector(".rv-screen");
    if (!image || !screen) return;
    const zoomed = typeof zoom === "number";
    screen.classList.toggle("rv-zoomed", zoomed);
    if (zoomed && image.naturalWidth) {
      image.style.maxWidth = "none";
      image.style.maxHeight = "none";
      image.style.width = `${Math.round(image.naturalWidth * zoom)}px`;
    } else {
      image.style.maxWidth = "";
      image.style.maxHeight = "";
      image.style.width = "";
    }
    const label = box.querySelector("[data-rv-zoom-label]");
    if (label) label.textContent = zoomed ? `${Math.round(zoom * 100)}%` : "Ajustado";
    box.querySelector("[data-rv='fit']")?.classList.toggle("primary", !zoomed);
  }

  function setZoom(next) {
    zoom = next === "fit" ? "fit" : Math.max(0.5, Math.min(3, Math.round(next * 100) / 100));
    applyZoom();
  }

  function currentScale() {
    const image = box?.querySelector("img");
    if (!image?.naturalWidth) return 1;
    return image.getBoundingClientRect().width / image.naturalWidth;
  }

  // Agranda el captcha hasta llenar el recuadro (máx. 3×) y lo centra.
  function zoomToCaptcha() {
    const image = box?.querySelector("img");
    const screen = box?.querySelector(".rv-screen");
    const area = info.captcha;
    if (!image?.naturalWidth || !screen || !area) return;
    const boxWidth = area.w * image.naturalWidth;
    const boxHeight = area.h * image.naturalHeight;
    const room = { width: screen.clientWidth - 16, height: (fullPage ? screen.clientHeight : Math.min(window.innerHeight * 0.7, 900)) - 16 };
    setZoom(Math.max(1, Math.min(3, room.width / boxWidth, room.height / boxHeight)));
    const scale = zoom;
    screen.scrollLeft = Math.max(0, area.x * image.naturalWidth * scale - (screen.clientWidth - boxWidth * scale) / 2);
    screen.scrollTop = Math.max(0, area.y * image.naturalHeight * scale - (screen.clientHeight - boxHeight * scale) / 2);
  }

  function close() {
    clearInterval(timer);
    timer = null;
    window.removeEventListener("resize", onResize);
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    // Pestaña propia (remote.html): "Listo" la cierra; si el navegador no deja, se avisa.
    if (fullPage) {
      window.close();
      box?.querySelector(".rv-card")?.replaceChildren(Object.assign(document.createElement("p"), { className: "rv-closed", textContent: "Listo. Ya podés cerrar esta pestaña y volver a Niro." }));
      return;
    }
    box?.remove();
    box = null;
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("paste", onPaste, true);
    refresh({ soft: false }).catch(() => {});
  }

  // Las letras se juntan y se mandan de a tandas: una petición por tecla hacía una cola lenta.
  let pending = "";
  let flushTimer = null;
  function flushText() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!pending) return sending;
    const text = pending;
    pending = "";
    return send({ action: "type", text });
  }

  function onKey(event) {
    if (!box || event.target.closest("[data-rv-text]")) return;
    if (event.key === "Escape" && event.shiftKey) return close();
    // AltGr (@, #, [ en teclado español) llega como Ctrl+Alt: es un carácter, no un atajo.
    const altGr = event.getModifierState?.("AltGraph") || (event.ctrlKey && event.altKey);
    if (!altGr && (event.ctrlKey || event.metaKey)) {
      if (event.key.toLowerCase() === "a") { event.preventDefault(); flushText(); send({ action: "selectAll" }); }
      return; // Ctrl+V lo maneja el evento paste
    }
    if (event.key.length === 1) {
      event.preventDefault();
      pending += event.key;
      clearTimeout(flushTimer);
      flushTimer = setTimeout(flushText, 250);
      return;
    }
    if (["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock"].includes(event.key)) return;
    event.preventDefault();
    flushText();
    send({ action: "key", key: event.key });
  }

  function onPaste(event) {
    if (!box || event.target.closest("[data-rv-text]")) return;
    const text = event.clipboardData?.getData("text") || "";
    if (!text) return;
    event.preventDefault();
    flushText();
    send({ action: "type", text });
  }

  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(fitViewport, 400);
  }

  // fullPage: ocupa toda la pestaña (remote.html) en vez del recuadro dentro del panel.
  function open({ title = "Facebook en el servidor", hint = "", fullPage: page = false } = {}) {
    if (box) return;
    fullPage = page;
    zoom = "fit";
    reveal = false;
    lastViewport = null;
    box = document.createElement("div");
    box.className = fullPage ? "rv-page" : "modal rv-modal";
    box.innerHTML = `<div class="modal-card rv-card" role="dialog" aria-modal="true" aria-label="${title}">
        <div class="rv-head">
          <div><strong>${title}</strong><small>${hint || "Hacé clic sobre la imagen y escribí como en una ventana normal. Las teclas van directo a Facebook."}</small></div>
          <button class="btn gray sm" data-rv="close">${fullPage ? "Listo (cerrar pestaña)" : "Listo"}</button>
        </div>
        <div class="rv-tools">
          <button class="btn gray sm" data-rv="back">← Atrás</button>
          <button class="btn gray sm" data-rv="home">Inicio de Facebook</button>
          ${onSessionImport ? `<button class="btn soft sm" data-rv="session-import" title="Pegar la sesión que iniciaste en tu propio navegador (sin captcha)">Conectar con mi sesión</button>` : ""}
          <button class="btn gray sm" data-rv="messages" title="Abre tus chats: si Messenger pide el PIN de los chats cifrados, ingresalo acá una sola vez">Chats (PIN)</button>
          <button class="btn gray sm" data-rv="up" title="Subir en la página de Facebook" aria-label="Subir">▲</button>
          <button class="btn gray sm" data-rv="down" title="Bajar en la página de Facebook" aria-label="Bajar">▼</button>
          <button class="btn gray sm" data-rv="clear" title="Borra el campo donde está el cursor">Borrar campo</button>
          <span class="rv-zoom" role="group" aria-label="Zoom">
            <button class="btn gray sm" data-rv="zoom-out" title="Achicar" aria-label="Achicar">−</button>
            <button class="btn sm primary" data-rv="fit" title="Que entre entera en la ventana"><span data-rv-zoom-label>Ajustado</span></button>
            <button class="btn gray sm" data-rv="zoom-in" title="Agrandar" aria-label="Agrandar">+</button>
          </span>
          <button class="btn primary sm rv-captcha" data-rv="captcha" hidden title="Agranda el captcha para ver bien sus imágenes">🔍 Ampliar captcha</button>
          <form data-rv-text class="rv-text">
            <input type="text" placeholder="Pegar texto (usuario, código…)" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Texto para escribir en Facebook" />
            <button type="button" class="btn gray sm" data-rv="reveal" hidden aria-pressed="false">Mostrar</button>
            <button class="btn primary sm">Escribir</button>
          </form>
        </div>
        <div class="rv-screen"><img class="rv-loading" alt="Pantalla de Facebook" draggable="false" /></div>
      </div>`;
    document.body.appendChild(box);
    const image = box.querySelector("img");
    // Clic o arrastre: si el puntero se movió, es un arrastre (piezas o deslizadores de algunos captchas).
    let start = null;
    image.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const rect = image.getBoundingClientRect();
      start = { x: event.clientX, y: event.clientY, rx: (event.clientX - rect.left) / rect.width, ry: (event.clientY - rect.top) / rect.height };
    });
    image.addEventListener("pointerup", (event) => {
      if (!start || event.button !== 0) return;
      const rect = image.getBoundingClientRect();
      const end = { rx: (event.clientX - rect.left) / rect.width, ry: (event.clientY - rect.top) / rect.height };
      const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6;
      flushText();
      if (moved) send({ action: "drag", x: start.rx, y: start.ry, toX: end.rx, toY: end.ry });
      else send({ action: "click", x: end.rx, y: end.ry });
      start = null;
    });
    image.addEventListener("pointerleave", () => { start = null; });
    // Rueda: con la imagen ajustada desplaza Facebook; con zoom mueve la vista (para recorrer el captcha ampliado).
    image.addEventListener("wheel", (event) => {
      if (typeof zoom === "number" && !event.shiftKey) return;
      event.preventDefault();
      send({ action: "scroll", dy: event.deltaY });
    }, { passive: false });
    box.addEventListener("click", (event) => {
      const button = event.target.closest("[data-rv]");
      if (!button) return;
      const what = button.dataset.rv;
      if (what === "close") close();
      else if (what === "back") send({ action: "back" });
      else if (what === "home") send({ action: "home" });
      else if (what === "session-import") onSessionImport?.();
      else if (what === "messages") send({ action: "messages" });
      else if (what === "up") send({ action: "scroll", dy: -600 });
      else if (what === "down") send({ action: "scroll", dy: 600 });
      else if (what === "clear") { flushText(); send({ action: "selectAll" }).then(() => send({ action: "key", key: "Backspace" })); }
      else if (what === "fit") setZoom("fit");
      else if (what === "zoom-in") setZoom((typeof zoom === "number" ? zoom : currentScale()) + 0.25);
      else if (what === "zoom-out") { const next = (typeof zoom === "number" ? zoom : currentScale()) - 0.25; setZoom(next <= currentFit() ? "fit" : next); }
      else if (what === "captcha") zoomToCaptcha();
      else if (what === "reveal") { reveal = !reveal; updateHints(); box.querySelector("[data-rv-text] input")?.focus(); }
    });
    box.querySelector("[data-rv-text]").addEventListener("submit", (event) => {
      event.preventDefault();
      const input = event.currentTarget.querySelector("input");
      if (input.value) send({ action: "type", text: input.value });
      input.value = "";
      // Lo que se escribió oculto no queda a la vista: vuelve a ocultarse.
      reveal = false;
      updateHints();
    });
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("paste", onPaste, true);
    window.addEventListener("resize", onResize);
    // La ventana dentro del panel también es para iniciar sesión: el Chrome del servidor toma la hora e idioma de quien
    // la abre (en la pestaña propia lo hace remote-page.js antes de abrir Facebook).
    if (!fullPage) {
      try { fetch(`${base}/api/browser/region`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, language: navigator.language, force: true }) }).catch(() => {}); } catch { /* sin Intl */ }
    }
    // Primero el tamaño (para que la primera captura ya salga a medida), después las capturas.
    requestAnimationFrame(() => { fitViewport(); reload(); });
    timer = setInterval(reload, 1000);
  }

  // Zoom con el que la imagen entra entera (para saber cuándo "achicar" vuelve a "Ajustado").
  function currentFit() {
    const image = box?.querySelector("img");
    const screen = box?.querySelector(".rv-screen");
    if (!image?.naturalWidth || !screen) return 1;
    return Math.min(1, screen.clientWidth / image.naturalWidth);
  }

  return { open, close };
}
