// Pruebas del motor de respuestas con IA sobre un almacenamiento en memoria: sin PostgreSQL, sin Facebook y sin
// llamar a la IA de verdad. Lo que toca la página de Facebook se prueba aparte (ai-replies-dom.test.mjs).
// Uso: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAiReplies, ageMinutes, fingerprint } from "../ai-replies.mjs";

const POST = "https://www.facebook.com/ferreteria.sol/posts/pfbid0abc";
const commentUrl = (id, type = "feed_comment") => `${POST}?comment_id=${id}&notif_id=${id}9&notif_t=${type}`;
const DECISION = { category: "price", confidence: 0.9, should_reply: true, reply: "¡Hola! Sale Gs. 150.000 😊 Escribinos al privado.", escalate: false, lead: { is_lead: false }, reason: "Consulta de precio" };

function setup({ settings = {}, decision = DECISION } = {}) {
  const store = {
    aiInteractions: [], aiPrompts: [], aiAudit: [], leads: [], events: [], posts: [],
    chats: [{ id: "111", name: "Ana López", url: "https://www.messenger.com/t/111", lastMessage: "Hola, ¿tienen stock?" }],
    publications: [],
    pages: [{ id: "p1", name: "Ferretería El Sol" }],
    profile: { id: "me", name: "Claudio Méndez" },
    meta: { aiReplies: { enabled: true, mode: "automatic", ...settings } },
  };
  let clock = Date.parse("2026-10-13T15:00:00Z");
  const world = {
    asked: [], sent: [], broadcasts: [], busy: false,
    comments: new Map(),   // url del aviso → lo que se lee en la publicación
    chats: new Map(),      // url del chat → mensajes
    decision,
    sendFails: 0, sendFailsAfterSubmit: false,
  };
  const facebook = {
    isOpen: true,
    identitySwitched: false,
    readChatThread: async (url) => world.chats.get(url) || [],
    ensurePersonalProfile: async () => ({ restored: true }),
  };
  const fail = (interaction) => {
    if (world.sendFails > 0) {
      world.sendFails -= 1;
      if (world.sendFailsAfterSubmit) interaction.submitted = true;
      throw new Error("Facebook no mostró la caja de respuesta del comentario.");
    }
  };
  const ai = createAiReplies({
    getStore: () => store,
    persist: async () => {},
    broadcast: (type, payload) => world.broadcasts.push({ type, ...payload }),
    facebook,
    now: () => new Date(clock).toISOString(),
    cleanText: (value, max = 4_000) => String(value || "").replace(/\s+/g, " ").trim().slice(0, max),
    withBrowser: async (task) => (world.busy ? null : task()),
    actorFromText: (text) => { const m = String(text).match(/^(.+?)\s+(comentó|respondió|te mencionó|también comentó|te envió)/); return m ? { name: m[1], others: 0 } : null; },
    parseMessengerDate: () => null,
    askAi: async (messages) => { world.asked.push(messages); return { content: JSON.stringify(typeof world.decision === "function" ? world.decision(messages) : world.decision), model: "prueba" }; },
    drivers: {
      readComment: async (interaction) => world.comments.get(interaction.url) || { target: null, thread: [], post: { text: "", owner: "", header: "" } },
      sendComment: async (interaction, text) => { fail(interaction); interaction.submitted = true; world.sent.push({ to: interaction.person.name, text, channel: "comment" }); return { voice: "Ferretería El Sol" }; },
      sendChat: async (interaction, text) => { fail(interaction); interaction.submitted = true; world.sent.push({ to: interaction.person.name, text, channel: interaction.channel }); return { voice: "Claudio Méndez" }; },
    },
  });
  let seq = 0;
  const comment = (text, { id = `c${++seq}`, type = "feed_comment", timeLabel = "5 min", read } = {}) => {
    const event = { id: `e-${id}`, source: "facebook_notification", externalId: `n-${id}`, kind: "comment", text, url: commentUrl(id, type), timeLabel };
    if (read) world.comments.set(event.url, read);
    return event;
  };
  const message = (preview, tail) => {
    seq += 1;
    world.chats.set("https://www.messenger.com/t/111", tail);
    return { id: `m-${seq}`, source: "messenger", externalId: `111:${preview}`, chatId: "111", text: `Ana López · ${preview}`, url: "https://www.messenger.com/t/111" };
  };
  const ownPost = (author, text, extra = {}) => ({ target: { author, text }, thread: [{ author, text }], post: { text: "Oferta de taladros esta semana", owner: "Ferretería El Sol", header: "Ferretería El Sol" }, ...extra });
  // Un ciclo de la cola por llamada; run() repite hasta que no quede nada por hacer ahora.
  const run = async (cycles = 6) => { for (let i = 0; i < cycles; i += 1) await ai.tick(); };
  return { store, ai, world, comment, message, ownPost, run, advance: (ms) => { clock += ms; }, list: () => store.aiInteractions };
}

test("un comentario en una publicación propia se responde solo, como la página, con el contexto de la publicación", async () => {
  const { ai, world, comment, ownPost, run, list } = setup();
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: ownPost("Juan Pérez", "¿Cuánto cuesta el taladro?") }));
  await run();
  assert.equal(list()[0].status, "sent");
  assert.deepEqual(world.sent, [{ to: "Juan Pérez", text: DECISION.reply, channel: "comment" }]);
  assert.equal(list()[0].account.type, "page");
  const prompt = world.asked[0][1].content;
  assert.match(prompt, /Oferta de taladros esta semana/);
  assert.match(prompt, /¿Cuánto cuesta el taladro\?/);
});

test("no toma el comentario de otra persona cuando no encuentra el del aviso", async () => {
  const { ai, world, comment, run, list } = setup();
  // La página trae comentarios, pero no el de quien generó el aviso.
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: { target: null, found: 3, thread: [{ author: "Otra Persona", text: "Hola" }], post: { text: "Oferta", owner: "Ferretería El Sol", header: "" } } }));
  await run();
  assert.equal(list()[0].status, "error");
  assert.match(list()[0].error, /No encontré el comentario/);
  assert.equal(world.asked.length, 0);
  assert.equal(world.sent.length, 0);
});

test("en una publicación ajena no responde; con «cualquier comentario» sí", async () => {
  const foreign = { target: { author: "Juan Pérez", text: "Yo también quiero" }, thread: [], post: { text: "Vendo auto", owner: "Pedro Gómez", header: "Pedro Gómez" } };
  const strict = setup();
  await strict.ai.captureEvent(strict.comment("Juan Pérez también comentó la publicación de Pedro Gómez.", { read: foreign }));
  await strict.run();
  assert.equal(strict.list()[0].status, "ignored");
  assert.match(strict.list()[0].reason, /no es tuya/);
  assert.equal(strict.world.asked.length, 0);

  // El aviso "también comentó en una publicación que seguís" ni siquiera abre Facebook.
  const followed = setup();
  let opened = 0;
  followed.world.comments.get = () => { opened += 1; return foreign; };
  await followed.ai.captureEvent(followed.comment("Juan Pérez también comentó la publicación de Pedro Gómez.", { type: "feed_comment_subscribed" }));
  await followed.run();
  assert.equal(followed.list()[0].status, "ignored");
  assert.equal(opened, 0);

  const open = setup({ settings: { scope: "all" } });
  await open.ai.captureEvent(open.comment("Juan Pérez también comentó la publicación de Pedro Gómez.", { read: foreign }));
  await open.run();
  assert.equal(open.list()[0].status, "sent");
});

test("responder a mi comentario en una publicación ajena sí cuenta como propio", async () => {
  const { ai, comment, run, list } = setup();
  await ai.captureEvent(comment("Juan Pérez respondió a tu comentario.", { type: "feed_comment_reply", read: { target: { author: "Juan Pérez", text: "¿Hacen envíos?" }, thread: [], post: { text: "Grupo de compras", owner: "Compras Paraguay", header: "" } } }));
  await run();
  assert.equal(list()[0].status, "sent");
});

test("cada persona tiene su cupo en la misma publicación: tres respuestas a una no agotan la publicación", async () => {
  const { ai, world, comment, ownPost, run, list, advance } = setup({ settings: { limits: { maxRepliesPerThread: 2, cooldownMinutes: 0 } } });
  for (let i = 0; i < 3; i += 1) {
    await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: ownPost("Juan Pérez", `Pregunta ${i}`) }));
    await run();
    advance(60_000);
  }
  // A Juan se le respondió dos veces; la tercera queda para aprobar con el motivo.
  assert.deepEqual(list().map((item) => item.status).reverse(), ["sent", "sent", "pending"]);
  assert.match(list()[0].reason, /ya se le respondió 2 veces/);
  // Otra persona en la misma publicación recibe su respuesta.
  await ai.captureEvent(comment("María Díaz comentó tu publicación.", { read: ownPost("María Díaz", "¿Tienen garantía?") }));
  await run();
  assert.equal(list()[0].status, "sent");
  assert.equal(world.sent.at(-1).to, "María Díaz");
});

test("espera entre dos respuestas automáticas a la misma persona y después contesta", async () => {
  const { ai, world, comment, ownPost, run, list, advance } = setup({ settings: { limits: { cooldownMinutes: 3 } } });
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: ownPost("Juan Pérez", "¿Precio?") }));
  await run();
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: ownPost("Juan Pérez", "¿Y el envío?") }));
  await run();
  assert.equal(list()[0].status, "queued");
  assert.ok(list()[0].notBefore);
  assert.equal(world.sent.length, 1);
  advance(3 * 60_000 + 1_000);
  await run();
  assert.equal(list()[0].status, "sent");
  assert.equal(world.sent.length, 2);
});

test("lo viejo no se envía solo: queda para aprobar", async () => {
  const { ai, world, comment, ownPost, run, list } = setup();
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { timeLabel: "3 d", read: ownPost("Juan Pérez", "¿Precio?") }));
  await run();
  assert.equal(list()[0].status, "pending");
  assert.match(list()[0].reason, /hace más de 24 h/);
  assert.equal(world.sent.length, 0);
  assert.equal(list()[0].suggestion, DECISION.reply); // la respuesta ya está redactada para aprobar
});

test("Messenger: responde la conversación completa, y varios mensajes seguidos van en una sola respuesta", async () => {
  const { ai, world, message, run, list } = setup();
  await ai.captureEvent(message("¿Tienen stock?", [
    { sender: "Tú", text: "Hola, ¿en qué te ayudo?", timestamp: "10:00 am", fromMe: true },
    { sender: "Ana López", text: "Hola", timestamp: "10:01 am", fromMe: false },
    { sender: "Ana López", text: "¿Tienen stock?", timestamp: "10:02 am", fromMe: false },
  ]));
  await run();
  assert.equal(list()[0].status, "sent");
  assert.equal(list()[0].text, "Hola\n¿Tienen stock?");
  assert.deepEqual(world.sent.map((item) => item.channel), ["messenger"]);
  assert.match(world.asked[0][1].content, /Conversación reciente/);
  assert.match(world.asked[0][1].content, /- Yo: Hola, ¿en qué te ayudo\?/);
});

test("Messenger: si el último mensaje es nuestro no responde (no se contesta a sí misma)", async () => {
  const { ai, world, message, run, list } = setup();
  await ai.captureEvent(message("¿Tienen stock?", [
    { sender: "Ana López", text: "¿Tienen stock?", timestamp: "10:02 am", fromMe: false },
    { sender: "Tú", text: "Sí, tenemos.", timestamp: "10:03 am", fromMe: true },
  ]));
  await run();
  assert.equal(list()[0].status, "ignored");
  assert.equal(world.asked.length, 0);
  // La vista previa "Tú: …" ni se captura.
  assert.equal(await ai.captureEvent({ id: "x", source: "messenger", externalId: "111:Tú: gracias", chatId: "111", text: "Ana López · Tú: gracias", url: "https://www.messenger.com/t/111" }), null);
});

test("Messenger supervisado: un mensaje nuevo reemplaza la respuesta pendiente del mismo chat", async () => {
  const { ai, message, run, list } = setup({ settings: { mode: "supervised" } });
  await ai.captureEvent(message("Hola", [{ sender: "Ana López", text: "Hola", timestamp: "10:01 am", fromMe: false }]));
  await run();
  assert.equal(list()[0].status, "pending");
  await ai.captureEvent(message("¿Tienen stock?", [
    { sender: "Ana López", text: "Hola", timestamp: "10:01 am", fromMe: false },
    { sender: "Ana López", text: "¿Tienen stock?", timestamp: "10:02 am", fromMe: false },
  ]));
  await run();
  assert.deepEqual(list().map((item) => item.status), ["pending", "ignored"]);
  assert.match(list()[1].reason, /Reemplazada/);
});

test("Messenger: en un chat grupal o sin poder leer la conversación no envía sola", async () => {
  const group = setup();
  await group.ai.captureEvent(group.message("¿Alguien sabe?", [
    { sender: "Ana López", text: "Hola a todos", timestamp: "10:01 am", fromMe: false },
    { sender: "Luis Vera", text: "¿Alguien sabe?", timestamp: "10:02 am", fromMe: false },
  ]));
  await group.run();
  assert.equal(group.list()[0].status, "pending");
  assert.match(group.list()[0].reason, /chat grupal/);

  const unread = setup();
  await unread.ai.captureEvent(unread.message("¿Tienen stock?", []));
  await unread.run();
  assert.equal(unread.list()[0].status, "pending");
  assert.match(unread.list()[0].reason, /no pude leer la conversación/);
});

test("instrucciones por canal: Messenger usa las suyas y su propio modo, sin tocar los comentarios", async () => {
  const { ai, world, message, comment, ownPost, run, list } = setup({ settings: { mode: "automatic" } });
  await ai.savePrompt({ scope: "general", fields: { instructions: "Sos el asistente de la ferretería." } });
  await ai.savePrompt({ scope: "channel", scopeId: "messenger", mode: "supervised", fields: { instructions: "En el chat pedí siempre el número de WhatsApp." } });
  await ai.savePrompt({ scope: "channel", scopeId: "comment", fields: { instructions: "En comentarios respondé en una línea." } });
  await assert.rejects(() => ai.savePrompt({ scope: "channel", scopeId: "telegram", fields: {} }), /Canal no reconocido/);

  await ai.captureEvent(message("¿Tienen stock?", [{ sender: "Ana López", text: "¿Tienen stock?", timestamp: "10:02 am", fromMe: false }]));
  await run();
  assert.equal(list()[0].status, "pending"); // el canal está en supervisado
  assert.match(world.asked[0][1].content, /pedí siempre el número de WhatsApp/);
  assert.doesNotMatch(world.asked[0][1].content, /respondé en una línea/);

  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: ownPost("Juan Pérez", "¿Precio?") }));
  await run();
  assert.equal(list()[0].status, "sent"); // los comentarios siguen en automático
  assert.match(world.asked[1][1].content, /respondé en una línea/);
  assert.doesNotMatch(world.asked[1][1].content, /número de WhatsApp/);
});

test("el modo general lo deciden los botones: la capa general no lo pisa", async () => {
  const { ai, comment, ownPost, run, list } = setup({ settings: { mode: "automatic" } });
  const saved = await ai.savePrompt({ scope: "general", mode: "off", fields: { instructions: "x" } });
  assert.equal(saved.mode, "inherit");
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: ownPost("Juan Pérez", "¿Precio?") }));
  await run();
  assert.equal(list()[0].status, "sent");
});

test("un envío que falla ANTES de enviar se reintenta solo; después de enviar, nunca", async () => {
  const before = setup();
  before.world.sendFails = 1;
  await before.ai.captureEvent(before.comment("Juan Pérez comentó tu publicación.", { read: before.ownPost("Juan Pérez", "¿Precio?") }));
  await before.run();
  assert.equal(before.list()[0].status, "approved"); // espera para reintentar
  assert.equal(before.world.sent.length, 0);
  before.advance(91_000);
  await before.run();
  assert.equal(before.list()[0].status, "sent");
  assert.equal(before.world.sent.length, 1);

  const after = setup();
  after.world.sendFails = 1;
  after.world.sendFailsAfterSubmit = true;
  await after.ai.captureEvent(after.comment("Juan Pérez comentó tu publicación.", { read: after.ownPost("Juan Pérez", "¿Precio?") }));
  await after.run();
  after.advance(10 * 60_000);
  await after.run();
  assert.equal(after.list()[0].status, "error");
  assert.equal(after.world.sent.length, 0); // no se reintentó: podría duplicar la respuesta
});

test("parada de emergencia: lo automático no sale, lo que aprueba una persona sí", async () => {
  const { ai, world, comment, ownPost, run, list } = setup();
  await ai.updateSettings({ emergencyStop: true });
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: ownPost("Juan Pérez", "¿Precio?") }));
  await run();
  assert.equal(list()[0].status, "pending");
  assert.equal(world.sent.length, 0);
  await ai.act(list()[0].id, "approve", { reply: "Te escribo al privado." }, "Claudio");
  await run();
  assert.equal(list()[0].status, "sent");
  assert.equal(world.sent[0].text, "Te escribo al privado.");
});

test("supervisado: queda para aprobar, se puede editar y recién ahí se envía", async () => {
  const { ai, world, comment, ownPost, run, list } = setup({ settings: { mode: "supervised" } });
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: ownPost("Juan Pérez", "¿Precio?") }));
  await run();
  assert.equal(list()[0].status, "pending");
  assert.equal(world.sent.length, 0);
  await ai.act(list()[0].id, "approve", {}, "Claudio");
  await run();
  assert.equal(list()[0].status, "sent");
  assert.equal(list()[0].approvedBy, "Claudio");
});

test("no responde lo que no corresponde: cuenta propia, hilo tomado, canal apagado, reacciones", async () => {
  const { ai, world, comment, ownPost, run, list } = setup();
  await ai.captureEvent(comment("Ferretería El Sol comentó tu publicación.", { read: ownPost("Ferretería El Sol", "Gracias a todos") }));
  await run();
  assert.equal(list()[0].status, "ignored");
  assert.match(list()[0].reason, /propia cuenta/);
  await ai.act(list()[0].id, "takeover", { agent: "Claudio" });
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: ownPost("Juan Pérez", "¿Precio?") }));
  await run();
  assert.equal(list()[0].status, "notified");
  assert.equal(world.sent.length, 0);
  // Reacciones y avisos que no son comentarios no entran; con el canal apagado tampoco.
  assert.equal(await ai.captureEvent({ id: "r", source: "facebook_notification", externalId: "r1", kind: "reaction", text: "A Juan le gusta tu foto", url: `${POST}?notif_t=feedback_reaction_generic` }), null);
  await ai.updateSettings({ channels: { comments: false } });
  assert.equal(await ai.captureEvent(comment("Luis comentó tu publicación.")), null);
  // Menciones: apagadas por defecto.
  assert.equal(await ai.captureEvent(comment("Luis te mencionó en un comentario.", { type: "comment_mention" })), null);
});

test("Marketplace: el mensaje de un comprador se responde por chat cuando el canal está activado", async () => {
  const off = setup();
  const url = "https://www.facebook.com/messages/t/987/";
  const notification = { id: "mk", source: "facebook_notification", externalId: "mk1", kind: "marketplace", text: "Luis Vera te envió un mensaje sobre tu publicación Taladro Bosch.", url: `${url}?notif_t=marketplace_buyer_sent_you_a_message&notif_id=1` };
  assert.equal(await off.ai.captureEvent(notification), null);

  const on = setup({ settings: { channels: { marketplace: true } } });
  on.world.chats.set(notification.url, [{ sender: "Luis Vera", text: "¿Sigue disponible?", timestamp: "9:15 am", fromMe: false }]);
  await on.ai.captureEvent(notification);
  await on.run();
  assert.equal(on.list()[0].status, "sent");
  assert.equal(on.list()[0].threadKey, "chat:987");
  assert.deepEqual(on.world.sent, [{ to: "Luis Vera", text: DECISION.reply, channel: "marketplace" }]);
  assert.match(on.world.asked[0][1].content, /comprador de Marketplace/);
});

test("sugerencia manual para un chat: usa la conversación y no envía nada", async () => {
  const { ai, world } = setup({ settings: { enabled: false } });
  world.chats.set("https://www.messenger.com/t/111", [
    { sender: "Ana López", text: "Hola", timestamp: "10:01 am", fromMe: false },
    { sender: "Ana López", text: "¿Hacen envíos a Encarnación?", timestamp: "10:02 am", fromMe: false },
  ]);
  const result = await ai.suggestChat({ url: "https://www.messenger.com/t/111", name: "Ana López" });
  assert.equal(result.decision.reply, DECISION.reply);
  assert.equal(result.live, true);
  assert.match(world.asked[0][1].content, /¿Hacen envíos a Encarnación\?/);
  assert.equal(world.sent.length, 0);
  // Si el último mensaje es propio, no hay nada que sugerir.
  world.chats.set("https://www.messenger.com/t/111", [{ sender: "Tú", text: "Sí, hacemos", timestamp: "10:05 am", fromMe: true }]);
  await assert.rejects(() => ai.suggestChat({ url: "https://www.messenger.com/t/111", name: "Ana López" }), /último mensaje del chat es tuyo/);
});

test("con el navegador ocupado no se pierde nada: queda en cola, sin llenar el historial, y sale cuando se libera", async () => {
  const { store, ai, world, comment, ownPost, run, list } = setup();
  world.busy = true;
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { read: ownPost("Juan Pérez", "¿Precio?") }));
  await run(8);
  assert.equal(list()[0].status, "queued");
  // Ocho intentos con el navegador ocupado dejan un solo "analizando" en el historial y un solo aviso al panel.
  assert.equal(store.aiAudit.filter((entry) => entry.action === "processing").length, 1);
  assert.equal(world.broadcasts.filter((item) => item.status === "processing").length, 1);
  world.busy = false;
  await run();
  assert.equal(list()[0].status, "sent");
});

test("el mismo comentario avisado dos veces recibe una sola respuesta", async () => {
  const { ai, world, comment, ownPost, run, list } = setup();
  const read = ownPost("Juan Pérez", "¿Precio?");
  await ai.captureEvent(comment("Juan Pérez comentó tu publicación.", { id: "777", read }));
  await run();
  // Segundo aviso de Facebook por el mismo comentario (otro identificador de aviso, mismo comment_id).
  const second = comment("Juan Pérez comentó tu publicación.", { id: "778", read });
  second.url = second.url.replace("comment_id=778", "comment_id=777");
  world.comments.set(second.url, read);
  await ai.captureEvent(second);
  await run();
  assert.deepEqual(list().map((item) => item.status), ["ignored", "sent"]);
  assert.match(list()[0].reason, /mismo comentario/);
  assert.equal(world.sent.length, 1);
});

test("antigüedad de los rótulos de Facebook y comparación de textos con emojis", () => {
  assert.equal(ageMinutes("5 min"), 5);
  assert.equal(ageMinutes("3 h"), 180);
  assert.equal(ageMinutes("2 d"), 2_880);
  assert.equal(ageMinutes("1 sem"), 10_080);
  assert.equal(ageMinutes("hace 2 horas"), 120);
  assert.equal(ageMinutes("ayer"), 1_440);
  assert.equal(ageMinutes("justo ahora"), 0);
  assert.equal(ageMinutes("30 s"), 0);
  assert.equal(ageMinutes(""), null);
  assert.equal(ageMinutes("algo raro"), null);
  // En la página los emojis son imágenes: el texto visible no los trae, y aun así tiene que coincidir.
  assert.ok(fingerprint("¡Hola! Sale Gs. 150.000  Escribinos al privado.").includes(fingerprint("¡Hola! Sale Gs. 150.000 😊 Escribinos").slice(0, 30)));
});
