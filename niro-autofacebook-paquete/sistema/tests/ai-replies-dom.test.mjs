// Pruebas de lo que el motor de IA lee y escribe en la página: elegir el comentario correcto, abrir SU caja de
// respuesta y confirmar que la respuesta salió. Corren en un Chromium real contra una página de ejemplo con la misma
// estructura de rótulos que usa Facebook (no se abre Facebook). Si no hay navegador instalado, se saltean.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readCommentOn, openReplyBoxOn, countCommentsWith, expandReplies, readChatRowsOn, countOwnChatRowsWith } from "../ai-replies.mjs";

// Se abre antes de declarar las pruebas: "skip" se decide al declararlas.
let browser = null;
let unavailable = "";
try {
  const { chromium } = await import("playwright");
  browser = await chromium.launch({ args: ["--no-sandbox"] });
} catch (error) { unavailable = String(error.message || error).split("\n")[0].slice(0, 160); }
after(async () => { if (browser) await browser.close(); });

const comment = ({ label, id, replyId = null, text, inner = "" }) => `
  <div role="article" aria-label="${label}">
    <a href="#"><img src="https://example.test/a.jpg" width="32" height="32" alt=""></a>
    <div dir="auto">${text}</div>
    <a href="https://www.facebook.com/ferreteria/posts/1?comment_id=${id}${replyId ? `&reply_comment_id=${replyId}` : ""}">1 h</a>
    <div role="button">Me gusta</div><div role="button">Responder</div>
    ${inner}
  </div>`;

// nested: las respuestas se dibujan DENTRO del comentario padre (peor caso); si no, como hermanas.
function postPage({ nested = false } = {}) {
  const replies = comment({ label: "Respuesta de Ana López al comentario de Juan Pérez hace 30 minutos", id: "222", replyId: "333", text: "Yo también quiero saber" });
  return `<!doctype html><html lang="es"><body>
    <div role="main"><div id="post">
      <h3><a role="link" href="#">Ferretería El Sol</a></h3>
      <div data-ad-rendering-role="story_message">Oferta de taladros esta semana</div>
      <div id="comments">
        ${comment({ label: "Comentario de Ana López hace 2 horas", id: "111", text: "Me encanta" })}
        ${comment({ label: "Comentario de Juan Pérez hace 1 hora", id: "222", text: "¿Cuánto cuesta el taladro?", inner: nested ? replies : "" })}
        ${nested ? "" : `<div id="hidden-replies" hidden>${replies}</div><div role="button" id="more">Ver 1 respuesta</div>`}
        ${comment({ label: "Comentario de Juan Pérez hace 5 minutos", id: "444", text: "¿Hacen envíos al interior?" })}
        ${comment({ label: "Comentario de Sofía Benítez hace 3 minutos", id: "555", text: "" })}
      </div>
    </div></div>
    <script>
      const more = document.getElementById("more");
      if (more) more.addEventListener("click", () => { document.getElementById("hidden-replies").hidden = false; more.remove(); });
      // Los emojis se dibujan como imágenes: el texto visible del comentario no los trae.
      const withEmojiImages = (text) => text.replace(/\\p{Extended_Pictographic}/gu, (emoji) => '<img alt="' + emoji + '" width="16" height="16">');
      document.addEventListener("click", (event) => {
        const button = event.target.closest("[role='button']");
        if (!button || button.innerText.trim() !== "Responder") return;
        const article = button.closest("[role='article']");
        const name = article.getAttribute("aria-label").replace(/^(Comentario|Respuesta) de /, "").replace(/ (al comentario de |hace ).*$/, "");
        for (const old of document.querySelectorAll(".reply-box")) old.remove();
        const box = document.createElement("div");
        box.className = "reply-box";
        box.setAttribute("contenteditable", "true");
        box.setAttribute("role", "textbox");
        box.setAttribute("aria-label", "Responde a " + name);
        box.style.cssText = "min-height:20px;border:1px solid #999";
        box.dataset.for = article.getAttribute("aria-label");
        article.after(box);
        box.focus();
        box.addEventListener("keydown", (key) => {
          if (key.key !== "Enter") return;
          key.preventDefault();
          const posted = document.createElement("div");
          posted.setAttribute("role", "article");
          posted.setAttribute("aria-label", "Respuesta de Ferretería El Sol a " + name + " hace un momento");
          posted.dataset.replyTo = box.dataset.for;
          posted.innerHTML = '<div dir="auto">' + withEmojiImages(box.innerText) + '</div>';
          box.after(posted);
          box.remove();
        });
      });
    </script></body></html>`;
}

async function open(html) {
  const page = await browser.newPage();
  await page.setContent(html);
  return page;
}
const skip = () => (browser ? false : `sin navegador para la prueba (${unavailable})`);

for (const nested of [false, true]) {
  const shape = nested ? "respuestas dentro del comentario" : "respuestas como hermanas";

  test(`lee el comentario del aviso por su id, con la publicación y su dueño (${shape})`, { skip: skip() }, async () => {
    const page = await open(postPage({ nested }));
    await expandReplies(page);
    const top = await readCommentOn(page, { commentId: "222", actorName: "Juan Pérez" });
    assert.deepEqual({ author: top.target.author, text: top.target.text, by: top.target.matchedBy }, { author: "Juan Pérez", text: "¿Cuánto cuesta el taladro?", by: "id" });
    assert.equal(top.post.text, "Oferta de taladros esta semana");
    assert.equal(top.post.owner, "Ferretería El Sol");
    // La respuesta a un comentario: es la de Ana, no el comentario de Juan que la contiene.
    const reply = await readCommentOn(page, { commentId: "333", actorName: "Ana López" });
    assert.deepEqual({ author: reply.target.author, text: reply.target.text, reply: reply.target.reply }, { author: "Ana López", text: "Yo también quiero saber", reply: true });
    await page.close();
  });

  test(`responde en la caja del comentario correcto y confirma aunque la respuesta lleve emojis (${shape})`, { skip: skip() }, async () => {
    const page = await open(postPage({ nested }));
    await expandReplies(page);
    const text = "¡Hola Juan! 😊 Sí, enviamos a todo el país 🚚";
    const before = await countCommentsWith(page, text);
    const box = await openReplyBoxOn(page, { commentId: "444", personName: "Juan Pérez" });
    assert.equal(await box.getAttribute("aria-label"), "Responde a Juan Pérez");
    await box.click();
    await box.fill(text);
    await box.press("Enter");
    assert.equal(await countCommentsWith(page, text), before + 1);
    // Quedó debajo del comentario de las 5 minutos (el 444), no del primero de Juan.
    assert.match(await page.locator("[data-reply-to]").getAttribute("data-reply-to"), /hace 5 minutos/);
    // Una segunda respuesta igual también se cuenta (antes/después), no se confunde con la anterior.
    const again = await openReplyBoxOn(page, { commentId: "222", personName: "Juan Pérez" });
    await again.fill(text);
    await again.press("Enter");
    assert.equal(await countCommentsWith(page, text), before + 2);
    await page.close();
  });
}

test("sin id usa el comentario MÁS RECIENTE de esa persona; si no está, no inventa otro", { skip: skip() }, async () => {
  const page = await open(postPage());
  const byName = await readCommentOn(page, { commentId: null, actorName: "Juan Pérez" });
  assert.deepEqual({ text: byName.target.text, by: byName.target.matchedBy }, { text: "¿Hacen envíos al interior?", by: "name" });
  // El id ya no existe (comentario borrado) y nadie con ese nombre comentó: no hay objetivo.
  const missing = await readCommentOn(page, { commentId: "999", actorName: "Pedro Gómez" });
  assert.equal(missing.target, null);
  assert.equal(missing.found, 5); // cuatro comentarios y una respuesta plegada
  await assert.rejects(() => openReplyBoxOn(page, { commentId: "999", personName: "Pedro Gómez" }), /No encontré el comentario/);
  // Un comentario sin texto (foto o sticker) se encuentra, con texto vacío.
  const sticker = await readCommentOn(page, { commentId: "555", actorName: "Sofía Benítez" });
  assert.deepEqual({ author: sticker.target.author, text: sticker.target.text }, { author: "Sofía Benítez", text: "" });
  await page.close();
});

test("chat: lee los mensajes en orden, distingue los propios y confirma el envío", { skip: skip() }, async () => {
  const row = (label) => `<div aria-roledescription="mensaje" aria-label="${label}"></div>`;
  const page = await open(`<!doctype html><body><div id="chat">
    ${row("A las 10:01 am, Ana López: Hola")}
    ${row("A las 10:02 am, Ana López: ¿Tienen stock?")}
    ${row("A las 10:05 am, Tú: Sí, tenemos 👍")}
    ${row("A las 9:15 am, : ¿Sigue disponible?")}
    ${row("A las 24 de agosto de 2026, 4:34 pm, Ana López: nos vemos a las 5:30 pm, dale: ok")}
    ${row("A las sábado 17:43, Ana López: Gracias")}
    <div aria-roledescription="otra cosa" aria-label="Enviado"></div>
  </div></body>`);
  const rows = await readChatRowsOn(page);
  assert.deepEqual(rows.map((item) => [item.sender, item.text, item.fromMe]), [["Ana López", "Hola", false], ["Ana López", "¿Tienen stock?", false], ["Tú", "Sí, tenemos 👍", true], ["", "¿Sigue disponible?", false], ["Ana López", "nos vemos a las 5:30 pm, dale: ok", false], ["Ana López", "Gracias", false]]);
  // La hora de una cifra ("9:15") se lee igual que la de dos; con fecha o día delante, también.
  assert.deepEqual(rows.map((item) => item.timestamp), ["10:01 am", "10:02 am", "10:05 am", "9:15 am", "24 de agosto de 2026, 4:34 pm", "sábado 17:43"]);
  assert.equal(await countOwnChatRowsWith(page, "Sí, tenemos 👍"), 1);
  assert.equal(await countOwnChatRowsWith(page, "¿Tienen stock?"), 0); // lo dijo la otra persona
  await page.evaluate(() => document.getElementById("chat").insertAdjacentHTML("beforeend", '<div aria-roledescription="mensaje" aria-label="A las 10:06 am, Tú: Te paso el precio por acá 😊"></div>'));
  assert.equal(await countOwnChatRowsWith(page, "Te paso el precio por acá 😊"), 1);
  await page.close();
});
