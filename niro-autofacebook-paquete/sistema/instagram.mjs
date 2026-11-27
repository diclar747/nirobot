// Instagram dentro de Autopost.
// Ruta elegida: Meta Business Suite con la sesión de Facebook ya conectada.
// Cada cuenta profesional de Instagram vinculada a una página aparece en el
// selector "Publicar en" del editor de esa página; no se usan cookies de
// Instagram ni contraseñas. El estado se guarda por cuenta en social_accounts.
export function createInstagram(deps) {
  const { getStore, persist, broadcast, facebook, now, cleanText, withBrowser, mediaById } = deps;
  const db = () => getStore();

  // Corte por tiempo cooperativo: quien llama fija facebook.taskDeadline (ms). Pasado ese momento la tarea no
  // aprieta "Publicar" ni sigue esperando: antes el corte de afuera liberaba el navegador mientras esta tarea seguía
  // usando la misma pestaña y podía publicar encima del trabajo siguiente.
  function pastDeadline() {
    return Boolean(facebook.taskDeadline) && Date.now() > facebook.taskDeadline;
  }
  function checkDeadline() {
    if (pastDeadline()) throw new Error("Business Suite se demoró y la tarea se cortó antes de apretar Publicar en Instagram; no se publicó nada.");
  }

  function accounts() {
    return db().socialAccounts.filter((account) => account.platform === "instagram");
  }

  // Lee las opciones del selector "Publicar en" del editor de Business Suite.
  async function readDestinations(pageId) {
    // Siempre navega: todas las páginas comparten la ruta del editor y solo cambia asset_id.
    await facebook.openUrl(`https://business.facebook.com/latest/composer/?asset_id=${pageId}`, { fresh: true });
    const page = facebook.homePage;
    const combo = page.locator("[role='combobox']").first();
    await combo.waitFor({ state: "visible", timeout: 40_000 });
    // Si Business Suite dejó el editor de otra página, lo leído no sirve para esta: mejor fallar que guardar un dato falso.
    if (new URL(page.url()).searchParams.get("asset_id") !== String(pageId)) throw new Error("Business Suite no abrió el editor de la página pedida.");
    for (const name of [/^OK$/, /^Entendido$/, /^Got it$/]) {
      const button = page.getByRole("button", { name }).first();
      if (await button.isVisible().catch(() => false)) await button.click().catch(() => {});
    }
    await combo.click();
    await page.waitForSelector("[role='option']", { timeout: 10_000 }).catch(() => {});
    // Las opciones de Instagram cargan después que la de la página.
    for (let wait = 0; wait < 10; wait += 1) {
      const count = await page.locator("[role='option']").count();
      if (count >= 2) break;
      await page.waitForTimeout(600);
    }
    await page.waitForTimeout(800);
    const options = await page.evaluate(() => Array.from(document.querySelectorAll("[role='option']")).map((option) => ({
      text: (option.innerText || "").replace(/\s+/g, " ").trim(),
      checked: option.getAttribute("aria-checked") === "true" || option.getAttribute("aria-selected") === "true" || Boolean(option.querySelector("input:checked")),
      image: (() => { const image = option.querySelector("img, svg image"); return image ? image.getAttribute("xlink:href") || image.src : null; })(),
    }))).catch(() => []);
    await page.keyboard.press("Escape").catch(() => {});
    return options;
  }

  // Revisa todas las páginas administradas y registra su Instagram vinculado.
  async function discover({ pageIds = null, onProgress = () => {} } = {}) {
    const pages = db().pages.filter((page) => /^\d+$/.test(String(page.id)) && (!pageIds || pageIds.includes(page.id)));
    const results = [];
    const unread = [];
    const retried = new Set();
    for (let index = 0; index < pages.length; index += 1) {
      if (facebook.cancelRequested) break;
      const page = pages[index];
      onProgress(`${index + 1}/${pages.length} · ${page.name}`);
      // Una página que no se pudo leer no corta la revisión de las demás ni pisa lo que ya se sabía de ella:
      // se reintenta una vez y, si sigue fallando, se informa al final.
      const result = await withBrowser(async () => {
        const options = await readDestinations(page.id);
        // Cuenta de Instagram = opción con forma de usuario de Instagram (sin espacios:
        // letras, números, punto y guion bajo). El selector también lista la página
        // y grupos de Facebook ("Grupo público · N miembros"), que no cuentan.
        const instagram = options
          .map((option) => ({ ...option, text: option.text.replace(/^(Perfil de Instagram|Instagram profile)\s*/i, "") }))
          .find((option) => option.text !== page.name && /^[A-Za-z0-9._]{1,30}$/.test(option.text));
        const needsConnect = options.some((option) => /conectar instagram|connect instagram/i.test(option.text));
        return { options, instagram, needsConnect };
      }).catch((error) => ({ failed: error.message.split("\n")[0] }));
      if (result && result.failed) {
        if (!retried.has(page.id)) { retried.add(page.id); index -= 1; continue; }
        console.warn(`[instagram] no se pudo revisar ${page.name}: ${result.failed}`);
        unread.push(page.name);
        continue;
      }
      // null = Chrome ocupado (publicando, sincronizando): se espera y se reintenta. Si se cerró, se corta.
      if (result === null) {
        if (!facebook.isOpen) throw new Error("Se cerró el navegador de Facebook durante la revisión. Volvé a intentar.");
        index -= 1; await new Promise((resolve) => setTimeout(resolve, 3_000)); continue;
      }
      const id = `instagram:${page.id}`;
      let account = db().socialAccounts.find((item) => item.id === id);
      if (!account) {
        account = { id, platform: "instagram", pageId: page.id, pageName: page.name, createdAt: now() };
        db().socialAccounts.push(account);
      }
      Object.assign(account, {
        username: result.instagram ? cleanText(result.instagram.text.replace(/^Perfil de Instagram\s*/i, ""), 120) : null,
        avatarUrl: result.instagram?.image || account.avatarUrl || null,
        status: result.instagram ? "connected" : result.needsConnect ? "disconnected" : "attention",
        statusDetail: result.instagram ? "Vinculada a la página en Business Suite" : result.needsConnect ? "La página no tiene una cuenta de Instagram vinculada" : "No se pudo leer el selector de destinos",
        checkedAt: now(),
        optionsSeen: result.options.map((option) => option.text).slice(0, 12),
      });
      results.push(account);
      await persist();
    }
    // Una cuenta puede seguir apareciendo en "Publicar en" pero con la sesión de Instagram vencida: Business
    // Suite la marca "Inicio de sesión necesario" y el botón Publicar queda gris. Eso se lee aparte.
    if (pages.length && !facebook.cancelRequested) {
      onProgress("Revisando sesiones de Instagram…");
      // La lista se abre desde una página del negocio: primero las que tienen Instagram (una página ajena al negocio
      // devuelve "Invalid ID"). Se prueban hasta 3.
      const linked = accounts().filter((account) => account.username).map((account) => account.pageId);
      const candidates = [...new Set([...linked, ...pages.map((page) => page.id)])].slice(0, 3);
      let warnings = null;
      for (const pageId of candidates) {
        warnings = await withBrowser(() => readLoginWarnings(pageId)).catch(() => null);
        if (warnings && Object.keys(warnings).length) break;
      }
      if (warnings) {
        for (const account of accounts()) {
          const needsLogin = account.username ? warnings[account.username.toLowerCase()] : undefined;
          if (needsLogin === true) {
            Object.assign(account, { status: "attention", statusDetail: "Instagram pide iniciar sesión de nuevo (Business Suite: «Inicio de sesión necesario»). Tocá Reconectar.", checkedAt: now() });
          }
        }
        await persist();
      }
    }
    broadcast("instagram", { kind: "accounts" });
    if (unread.length) throw new Error(`No se pudo revisar ${unread.length === 1 ? "esta página" : "estas páginas"}: ${unread.join(", ")}. El resto quedó actualizado; volvé a revisar en unos minutos.`);
    return results;
  }

  // Lista de cuentas de Instagram de Business Suite: { usuario: true } si dice "Inicio de sesión necesario".
  async function readLoginWarnings(pageId) {
    await facebook.openUrl(`https://business.facebook.com/latest/settings/instagram_account?asset_id=${pageId}`, { fresh: true });
    const page = facebook.homePage;
    for (let wait = 0; wait < 25; wait += 1) {
      // Página que no pertenece a este negocio: Business Suite responde "Invalid ID" y no lista nada.
      if (await page.evaluate(() => /Invalid ID|identificador proporcionado no es válido/i.test(document.body.innerText)).catch(() => false)) return null;
      if (await page.evaluate(() => /(^|\n)\s*@[A-Za-z0-9._]{2,30}\s*(\n|$)/.test(document.body.innerText)).catch(() => false)) break;
      await page.waitForTimeout(1_000);
    }
    await page.waitForTimeout(1_500);
    return page.evaluate(() => {
      const lines = (document.body.innerText || "").split("\n").map((line) => line.trim()).filter(Boolean);
      const out = {};
      lines.forEach((line, index) => {
        const match = line.match(/^@([A-Za-z0-9._]{1,30})$/);
        if (!match) return;
        const near = lines.slice(index + 1, index + 3).join(" ");
        out[match[1].toLowerCase()] = /inicio de sesión necesario|se requiere iniciar sesión|login required|log in required/i.test(near);
      });
      return out;
    });
  }

  /* ---------------------------------------------------------- Publicador */
  // Formatos: post (imagen/video/carrusel), reel e historia. Instagram exige
  // imagen o video: nunca se publica solo texto.
  const FORMAT_URL = {
    post: (pageId) => `https://business.facebook.com/latest/composer/?asset_id=${pageId}`,
    reel: (pageId) => `https://business.facebook.com/latest/reels_composer/?asset_id=${pageId}`,
    story: (pageId) => `https://business.facebook.com/latest/story_composer/?asset_id=${pageId}`,
  };

  function validate(job, attachments) {
    const format = job.format || "post";
    if (!FORMAT_URL[format]) throw new Error("Formato de Instagram no reconocido.");
    if (!attachments.length) throw new Error("Instagram necesita al menos una imagen o video.");
    const videos = attachments.filter((item) => item.mimeType?.startsWith("video/"));
    const images = attachments.filter((item) => item.mimeType?.startsWith("image/"));
    if (videos.length + images.length !== attachments.length) throw new Error("Instagram solo acepta imágenes y videos.");
    if (format === "reel" && (videos.length !== 1 || images.length)) throw new Error("Un Reel necesita exactamente un video.");
    if (format === "story" && attachments.length !== 1) throw new Error("Una historia de Instagram lleva una sola imagen o video.");
    if (format === "post" && attachments.length > 10) throw new Error("Un carrusel admite hasta 10 archivos.");
    if ((job.caption || "").length > 2_200) throw new Error("La descripción de Instagram admite hasta 2.200 caracteres.");
  }

  // Marca solo la cuenta de Instagram en "Publicar en" (la página de Facebook
  // se publica con su propio trabajo, así cada destino tiene su estado).
  async function selectOnlyInstagram(page, account) {
    const combo = page.locator("[role='combobox']").first();
    await combo.waitFor({ state: "visible", timeout: 40_000 });
    for (const name of [/^OK$/, /^Entendido$/, /^Got it$/]) {
      const button = page.getByRole("button", { name }).first();
      if (await button.isVisible().catch(() => false)) await button.click().catch(() => {});
    }
    await combo.click();
    await page.waitForSelector("[role='option']", { timeout: 10_000 });
    for (let wait = 0; wait < 10 && (await page.locator("[role='option']").count()) < 2; wait += 1) await page.waitForTimeout(600);
    const options = page.locator("[role='option']");
    const count = await options.count();
    let found = false;
    for (let index = 0; index < count; index += 1) {
      const option = options.nth(index);
      const text = ((await option.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
      const selected = await option.evaluate((element) => element.getAttribute("aria-checked") === "true" || element.getAttribute("aria-selected") === "true" || Boolean(element.querySelector("input:checked"))).catch(() => false);
      const isInstagram = text === account.username;
      if (isInstagram) found = true;
      if (isInstagram !== selected) {
        await option.click();
        await page.waitForTimeout(500);
      }
    }
    await page.keyboard.press("Escape").catch(() => {});
    if (!found) {
      // Solo se concluye que hay que reconectar si el editor es el de la página de esta cuenta.
      if (new URL(page.url()).searchParams.get("asset_id") !== String(account.pageId)) throw new Error(`Business Suite no abrió el editor de @${account.username}. Se reintenta.`);
      throw Object.assign(new Error(`La cuenta @${account.username} ya no aparece en Business Suite. Reconectá Instagram.`), { reconnect: true });
    }
    const summary = ((await combo.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
    if (!summary.includes(account.username)) throw new Error(`No pude dejar seleccionada solo la cuenta @${account.username} (quedó: ${summary}).`);
  }

  async function attach(page, attachments) {
    const input = page.locator("input[type='file']");
    if (await input.count()) {
      await input.first().setInputFiles(attachments.map((item) => item.path));
    } else {
      const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
      await page.getByRole("button", { name: /Agregar foto\/video|Add photo\/video|Agregar video|Add video|Subir|Upload/i }).first().click();
      await (await chooser).setFiles(attachments.map((item) => item.path));
    }
    // Espera el procesamiento: no se da por listo solo porque empezó la carga.
    for (let wait = 0; wait < 120; wait += 1) {
      const busy = await page.evaluate(() => /Subiendo|Uploading|Procesando|Processing/i.test(document.body.innerText)).catch(() => false);
      if (!busy && wait > 2) break;
      await page.waitForTimeout(1_000);
    }
  }

  async function prepare(job) {
    const account = accounts().find((item) => item.id === job.accountId);
    if (!account) throw new Error("La cuenta de Instagram no existe en Niro. Revisá las cuentas conectadas.");
    if (account.status !== "connected") throw Object.assign(new Error(`@${account.username || account.pageName} requiere reconexión.`), { reconnect: true });
    const attachments = (job.media || []).map((id) => mediaById(typeof id === "string" ? id : id?.id)).filter(Boolean);
    validate(job, attachments);
    const format = job.format || "post";
    await facebook.openUrl(FORMAT_URL[format](account.pageId), { fresh: true });
    const page = facebook.homePage;
    await selectOnlyInstagram(page, account);
    await attach(page, attachments);
    // Con un video, Business Suite pasa al asistente de reel (Crear → Editar → Compartir): igual que en páginas,
    // hay que avanzar con "Siguiente"; si no, el botón final queda deshabilitado. La descripción del reel se
    // escribe en el paso Crear (después ya no hay campo), así que la escribe el mismo asistente.
    let captionDone = false;
    if (format !== "story" && attachments.some((item) => item.mimeType?.startsWith("video/"))) {
      const wizard = await facebook.finishReelWizard(job.caption || "");
      if (wizard.reel && job.caption && !wizard.captionWritten) {
        await facebook.debugShot("instagram-sin-descripcion").catch(() => {});
        throw new Error("Business Suite no mostró el campo de descripción del reel.");
      }
      captionDone = wizard.reel;
    }
    if (job.caption && format !== "story" && !captionDone) {
      // El campo de descripción aparece después de procesar el archivo; puede haber
      // otros campos editables ocultos, así que se elige el visible con etiqueta de texto.
      let editor = null;
      for (let wait = 0; wait < 40 && !editor; wait += 1) {
        checkDeadline();
        for (const candidate of await page.locator("[contenteditable=true]").all()) {
          if (!(await candidate.isVisible().catch(() => false))) continue;
          const label = (await candidate.getAttribute("aria-label")) || "";
          if (/coment|comment|buscar|search/i.test(label)) continue;
          editor = candidate;
          if (/texto|text|descrip|caption|publicaci/i.test(label)) break;
        }
        if (!editor) await page.waitForTimeout(750);
      }
      if (!editor) {
        await facebook.debugShot("instagram-sin-descripcion").catch(() => {});
        throw new Error("Business Suite no mostró el campo de descripción.");
      }
      await editor.click();
      await editor.fill(job.caption);
      const written = ((await editor.innerText().catch(() => "")) || "").trim();
      if (!written.includes(job.caption.split(/\r?\n/)[0].slice(0, 20))) throw new Error("No se pudo escribir la descripción en Business Suite.");
    }
    await page.waitForTimeout(1_000);
    return { account, format, url: page.url() };
  }

  async function publishPrepared(account, format = "post", caption = "") {
    const page = facebook.homePage;
    // Solo el botón del pie del editor, con texto visible. Los íconos de la vista
    // previa ("Compartir" de Instagram) tienen solo aria-label y no cuentan.
    const label = format === "story" ? /^(Compartir|Share)$/i : /^(Publicar|Publish|Compartir|Share)$/i;
    // En el asistente de reel también se llama "Compartir" la pestaña del paso (arriba): se toma el más bajo en pantalla.
    let button = null;
    for (let wait = 0; wait < 30 && !button; wait += 1) {
      checkDeadline();
      let lowest = -Infinity;
      for (const candidate of await page.getByRole("button").all()) {
        const text = ((await candidate.innerText().catch(() => "")) || "").replace(/[\s​]+/g, " ").trim();
        if (!label.test(text) || !(await candidate.isVisible().catch(() => false))) continue;
        const box = await candidate.boundingBox().catch(() => null);
        if ((box?.y ?? -1) >= lowest) { lowest = box?.y ?? -1; button = candidate; }
      }
      if (!button) await page.waitForTimeout(700);
    }
    if (!button) throw new Error("Business Suite no mostró el botón para publicar.");
    // Un video tarda en procesarse: el botón queda gris hasta que termina (como en páginas, hasta 2 min).
    for (let wait = 0; wait < 80 && await isDisabled(button); wait += 1) {
      checkDeadline();
      await page.waitForTimeout(1_500);
    }
    if (await isDisabled(button)) {
      const notice = await composerNotice(page);
      await facebook.debugShot("instagram-boton-gris").catch(() => {});
      if (/reconect|volv[eé] a conectar|vuelve a conectar|reconnect|vincul[aá] (de nuevo|otra vez)|permis/i.test(notice)) {
        throw Object.assign(new Error(`Business Suite pide reconectar @${account.username}: ${notice}`), { reconnect: true });
      }
      throw new Error(`Business Suite no habilitó el botón para publicar${notice ? `: ${notice}` : " (revisá el archivo)"}.`);
    }
    // Si el clic no llega a darse (algo tapa el botón y Playwright vence a los 30 s), no salió nada: se cierra lo que
    // tape y el error queda reintentable. Antes se marcaba "clic dado" antes de intentar y la publicación quedaba
    // fallida sin reintento aunque nunca se hubiera publicado.
    checkDeadline();
    try {
      await button.click({ timeout: 30_000 });
    } catch (error) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error(`Business Suite no dejó apretar el botón para publicar en Instagram (algo lo tapaba); no se publicó (${error.message.split("\n")[0]}).`);
    }
    facebook.finalClickAttempted = true;
    // Confirmación: primero un aviso de éxito/error o salida del editor; si no
    // aparece, se busca la publicación en la lista de publicadas de Business Suite.
    for (let wait = 0; wait < 20; wait += 1) {
      const state = await page.evaluate(() => {
        const text = document.body.innerText;
        if (/se (publicó|compartió)|publicaste|was (published|shared)|tu publicación (se )?(publicó|está)/i.test(text)) return "ok";
        if (/no se pudo|couldn't|error al publicar|something went wrong/i.test(text)) return "error";
        return null;
      }).catch(() => null);
      // Salir del editor hacia el login o un control de seguridad NO es publicar.
      if (/\/(login|checkpoint)\b|two_step_verification/i.test(page.url())) throw new Error("Business Suite pidió iniciar sesión o confirmar la identidad al publicar en Instagram: revisá la cuenta antes de reintentar.");
      if (state === "ok" || !/composer/.test(page.url())) return { published: true, account: account.username, url: page.url() };
      if (state === "error") throw new Error("Business Suite informó un error al publicar en Instagram.");
      await page.waitForTimeout(1_000);
    }
    if (caption && format !== "story") {
      for (let attempt = 0; attempt < 6 && !pastDeadline(); attempt += 1) {
        if (await verifyPublished(account, caption)) return { published: true, account: account.username, url: page.url(), verified: "lista de publicadas" };
        await page.waitForTimeout(10_000);
      }
    }
    throw new Error("Instagram sigue procesando: revisá la publicación antes de reintentar para no duplicarla.");
  }

  async function isDisabled(button) {
    if ((await button.getAttribute("aria-disabled").catch(() => null)) === "true") return true;
    return button.isDisabled().catch(() => false);
  }

  // Aviso que Business Suite muestra cuando no deja publicar (cuenta para reconectar, video fuera de formato…).
  async function composerNotice(page) {
    const text = await page.evaluate(() => {
      const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
      const parts = [...document.querySelectorAll("[role='alert'], [aria-live], [role='status']")].filter(visible).map((el) => el.innerText || "");
      const hint = /reconect|volv[eé] a conectar|reconnect|requisit|relaci[oó]n de aspecto|aspect ratio|duraci[oó]n|duration|formato|no (es )?compatible|not supported|no se puede publicar|can't publish|error/i;
      for (const el of document.querySelectorAll("span, div")) {
        if (el.children.length > 2 || !visible(el)) continue;
        const t = (el.innerText || "").trim();
        if (t.length > 8 && t.length < 220 && hint.test(t)) parts.push(t);
      }
      return [...new Set(parts.map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 3).join(" · ");
    }).catch(() => "");
    return text.slice(0, 300);
  }

  async function markNeedsReconnect(accountId, detail) {
    const account = accounts().find((item) => item.id === accountId);
    if (!account || account.status !== "connected") return;
    Object.assign(account, { status: "attention", statusDetail: detail.slice(0, 300), checkedAt: now() });
    await persist();
    broadcast("instagram", { kind: "accounts" });
  }

  // Abre la lista de publicadas en otra pestaña y busca el comienzo de la descripción.
  async function verifyPublished(account, caption) {
    const snippet = caption.split(/\r?\n/)[0].trim().slice(0, 30);
    if (!snippet) return false;
    const tab = await facebook.context.newPage();
    try {
      await tab.goto(`https://business.facebook.com/latest/posts/published_posts?asset_id=${account.pageId}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await tab.waitForSelector("[role='row']", { timeout: 30_000 }).catch(() => {});
      await tab.waitForTimeout(1_500);
      return await tab.evaluate(({ snippet, username }) => Array.from(document.querySelectorAll("[role='row']"))
        .some((row) => (row.innerText || "").includes(snippet) && (row.innerText || "").includes(username)), { snippet, username: account.username });
    } catch {
      return false;
    } finally {
      await tab.close().catch(() => {});
    }
  }

  // Deja marcada en "Publicar en" solo la opción que cumple el criterio.
  async function selectOnly(page, keep) {
    const combo = page.locator("[role='combobox']").first();
    if (!(await combo.isVisible().catch(() => false))) return false;
    await combo.click();
    await page.waitForSelector("[role='option']", { timeout: 10_000 }).catch(() => {});
    for (let wait = 0; wait < 10 && (await page.locator("[role='option']").count()) < 2; wait += 1) await page.waitForTimeout(600);
    const options = page.locator("[role='option']");
    const count = await options.count();
    for (let index = 0; index < count; index += 1) {
      const option = options.nth(index);
      const text = ((await option.innerText().catch(() => "")) || "").replace(/[\s\u200b]+/g, " ").trim();
      if (/conectar instagram|connect instagram/i.test(text)) continue;
      const selected = await option.evaluate((element) => element.getAttribute("aria-checked") === "true" || element.getAttribute("aria-selected") === "true" || Boolean(element.querySelector("input:checked"))).catch(() => false);
      if (keep(text) !== selected) {
        await option.click();
        await page.waitForTimeout(500);
      }
    }
    await page.keyboard.press("Escape").catch(() => {});
    return true;
  }

  async function publish(job) {
    try {
      const prepared = await prepare(job);
      return await publishPrepared(prepared.account, prepared.format, job.caption);
    } catch (error) {
      // La tarjeta "Conexiones" y la lista de cuentas muestran que hay que reconectarla.
      if (error.reconnect) await markNeedsReconnect(job.accountId, error.message).catch(() => {});
      throw error;
    }
  }

  return { accounts, discover, readDestinations, prepare, publish, publishPrepared, validate, selectOnly, verifyPublished };
}
