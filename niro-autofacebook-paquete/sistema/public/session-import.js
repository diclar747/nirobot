// "Conectar con mi sesión de Facebook": en vez de iniciar sesión en el Chrome del servidor (que entra desde el centro
// de datos y hace que Facebook pida un captcha), la persona inicia sesión en SU navegador, exporta las cookies de
// facebook.com con la extensión gratuita Cookie-Editor y las pega acá. El servidor las valida y las carga en el perfil
// de esta cuenta (ver /api/browser/session-import). Este módulo lo usan el panel (public/app.js) y la ventana remota a
// pantalla completa (public/remote-page.js), por eso es autónomo: hace su propio fetch y no depende del resto.
//
// base: prefijo del sitio ("" o "/facebook"). toast: avisos. onConnected: se llama cuando la sesión quedó activa.
export function createSessionImport({ base = "", toast = () => {}, onConnected = () => {} } = {}) {
  let box = null;

  function close() {
    if (!box) return;
    document.removeEventListener("keydown", onKey, true);
    box.remove();
    box = null;
  }

  function onKey(event) {
    if (event.key === "Escape") { event.preventDefault(); close(); }
  }

  function region() {
    try {
      return { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, language: navigator.language };
    } catch {
      return {};
    }
  }

  async function submit() {
    const textarea = box.querySelector("[data-si='text']");
    const button = box.querySelector("[data-si='send']");
    const result = box.querySelector("[data-si='result']");
    const value = (textarea.value || "").trim();
    if (!value) { textarea.focus(); return; }
    button.disabled = true;
    const original = button.textContent;
    button.textContent = "Conectando…";
    result.className = "si-result";
    result.textContent = "Cargando tu sesión en el servidor… puede tardar unos segundos.";
    try {
      const response = await fetch(`${base}/api/browser/session-import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cookies: value, ...region() }),
      });
      const payload = await response.json().catch(() => ({}));
      if (payload.connected) {
        // La sesión quedó activa: se limpia lo pegado (son credenciales) y se avisa.
        textarea.value = "";
        result.className = "si-result ok";
        result.textContent = payload.name ? `Listo: conectado como ${payload.name}.` : "Listo: tu sesión de Facebook quedó conectada.";
        toast(payload.name ? `Conectado como ${payload.name}.` : "Sesión de Facebook conectada.");
        onConnected();
        setTimeout(close, 1400);
        return;
      }
      // Error de validación o sesión no reconocida: se muestra el motivo y se deja el texto para corregir.
      result.className = "si-result error";
      result.textContent = payload.error || `No se pudo conectar (HTTP ${response.status}).`;
    } catch (error) {
      result.className = "si-result error";
      result.textContent = error.message || "No se pudo conectar. Revisá tu internet y probá de nuevo.";
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }

  function open() {
    if (box) return;
    box = document.createElement("div");
    box.className = "modal si-modal";
    box.innerHTML = `
      <div class="modal-card si-card" role="dialog" aria-modal="true" aria-labelledby="si-title">
        <div class="modal-head">
          <div>
            <span class="eyebrow">Conexión sin captcha</span>
            <h3 id="si-title">Conectar con mi sesión de Facebook</h3>
          </div>
          <button class="btn gray sm" data-si="close" aria-label="Cerrar">✕</button>
        </div>
        <div class="modal-body">
          <p class="si-lead">Iniciá sesión en Facebook en <strong>tu navegador de siempre</strong> (tu compu o tu celu) y pegá acá tu sesión. Así el servidor queda conectado sin tener que iniciar sesión desde acá —que es lo que hace que Facebook pida el captcha.</p>
          <ol class="si-steps">
            <li>En tu navegador, entrá a <strong>facebook.com</strong> e iniciá sesión como lo hacés siempre.</li>
            <li>Instalá la extensión gratuita <a href="https://cookie-editor.com" target="_blank" rel="noopener">Cookie-Editor</a> (anda en Chrome, Edge, Firefox y Safari, también en el celular).</li>
            <li>Con la pestaña de Facebook abierta, abrí Cookie-Editor, tocá el botón <strong>Exportar</strong> y elegí <strong>JSON</strong>. Se copia solo.</li>
            <li>Pegá todo acá abajo (Ctrl+V) y tocá <strong>Conectar</strong>.</li>
          </ol>
          <label class="field si-field">
            <span>Tu sesión (lo que copió Cookie-Editor)</span>
            <textarea data-si="text" rows="5" spellcheck="false" autocomplete="off" placeholder="Pegá acá lo que exportó Cookie-Editor. Empieza con [ y termina con ]."></textarea>
          </label>
          <p class="si-warn">⚠️ Esto es como tu llave de entrada a Facebook: no se la pases a nadie más. Queda guardada solo en el navegador del servidor de tu cuenta; no se muestra ni se copia a otro lado.</p>
          <p class="si-alt">¿Preferís iniciar sesión desde acá? Cerrá esta ventana y usá «Iniciar sesión en el servidor» (puede pedir un captcha).</p>
          <div class="si-result" data-si="result" role="status" aria-live="polite"></div>
        </div>
        <div class="modal-foot">
          <button class="btn gray" data-si="close">Cancelar</button>
          <button class="btn primary" data-si="send">Conectar</button>
        </div>
      </div>`;
    document.body.appendChild(box);
    box.addEventListener("click", (event) => {
      if (event.target === box) return close();
      const what = event.target.closest("[data-si]")?.dataset.si;
      if (what === "close") close();
      else if (what === "send") submit();
    });
    // Enviar con Ctrl+Enter desde el recuadro.
    box.querySelector("[data-si='text']").addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); submit(); }
    });
    document.addEventListener("keydown", onKey, true);
    box.querySelector("[data-si='text']").focus();
  }

  return { open, close };
}
