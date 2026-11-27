// Guardado por fila (db.mjs): solo se escriben las filas que cambiaron y lo guardado vuelve igual al cargar.
// Necesita un PostgreSQL de pruebas: NIRO_TEST_DATABASE_URL=postgres://... (si no está, se omite).
import test from "node:test";
import assert from "node:assert/strict";
import { PgStore } from "../db.mjs";

const URL = process.env.NIRO_TEST_DATABASE_URL;
const ev = (id, extra = {}) => ({ id, key: `k:${id}`, source: "facebook_notification", kind: "comment", externalId: id, text: `aviso ${id}`, url: `https://f/${id}`, read: false, firstSeenAt: "2026-09-30T10:00:00.000Z", lastSeenAt: "2026-09-30T10:00:00.000Z", ...extra });
const group = (id) => ({ id, name: `Grupo ${id}`, url: `https://f/g/${id}` });

async function counters(store, table) {
  const { rows } = await store.pool.query("SELECT n_tup_upd::int AS upd, n_tup_ins::int AS ins FROM pg_stat_user_tables WHERE relname = $1", [table]);
  return rows[0];
}

test("guardado por fila", { skip: !URL && "sin NIRO_TEST_DATABASE_URL" }, async () => {
  const store = new PgStore(URL);
  await store.init();
  await store.truncateAll();
  const data = { events: [ev("a"), ev("b"), ev("c")], groups: [group("1"), group("2")], schedules: [], profile: null, meta: { x: 1 } };
  await store.save(data);

  // Cambia UN aviso: solo esa fila se reescribe.
  data.events[1] = { ...data.events[1], read: true, detail: { text: "hola 👋" } };
  const spy = [];
  const original = store._upsert.bind(store);
  store._upsert = async (client, table, columns, rows) => { spy.push({ table, ids: rows.map((r) => r.id) }); return original(client, table, columns, rows); };
  await store.save(data);
  assert.deepEqual(spy, [{ table: "events", ids: ["b"] }]);

  // Llega uno nuevo arriba: se inserta ese y el resto solo cambia de posición (sin reescribir datos).
  spy.length = 0;
  data.events.unshift(ev("z"));
  await store.save(data);
  assert.deepEqual(spy, [{ table: "events", ids: ["z"] }]);

  // Se borra un grupo (colección que sí borra): desaparece de la base.
  spy.length = 0;
  data.groups = [group("2")];
  await store.save(data);
  assert.deepEqual(spy, []);

  // Sin cambios: no se escribe nada.
  await store.save(data);
  assert.deepEqual(spy, []);

  // Cargar de nuevo devuelve exactamente lo que hay en memoria, en el mismo orden.
  const fresh = new PgStore(URL);
  const loaded = await fresh.load();
  assert.deepEqual(loaded.events.map((e) => e.id), ["z", "a", "b", "c"]);
  assert.deepEqual(loaded.events[2].detail, { text: "hola 👋" });
  assert.equal(loaded.events[2].read, true);
  assert.deepEqual(loaded.groups.map((g) => g.id), ["2"]);
  assert.deepEqual(loaded.meta, { x: 1 });

  // Y un guardado inmediato después de cargar no reescribe nada.
  const spy2 = [];
  const orig2 = fresh._upsert.bind(fresh);
  fresh._upsert = async (client, table, columns, rows) => { spy2.push(table); return orig2(client, table, columns, rows); };
  await fresh.save({ ...loaded });
  assert.deepEqual(spy2, []);
  void counters;
  await store.pool.end();
  await fresh.pool.end();
});

// Carrera: un grupo agregado en un guardado y borrado antes de que termine no debe quedar huérfano en la base.
test("guardados seguidos sin esperar: lo agregado y borrado no queda en la base", { skip: !URL && "sin NIRO_TEST_DATABASE_URL" }, async () => {
  const store = new PgStore(URL);
  await store.init();
  await store.truncateAll();
  const data = { events: [], groups: [group("1")], schedules: [], profile: null, meta: {} };
  await store.save(data);
  data.groups = [group("1"), group("nuevo")];
  const a = store.save(data); // sin esperar
  data.groups = [group("1")];
  const b = store.save(data);
  await Promise.all([a, b]);
  const { rows } = await store.pool.query("SELECT id FROM fb_groups ORDER BY id");
  assert.deepEqual(rows.map((r) => r.id), ["1"]);
  await store.close?.();
});
