// Caché corta en memoria para respuestas caras de calcular (estadísticas, reportes). Además junta los pedidos
// simultáneos: si 20 personas abren el inicio a la vez, la consulta corre UNA sola vez y todos reciben lo mismo.
const MAX_ENTRIES = 2000;
const entries = new Map(); // key -> { at, value }
const inflight = new Map(); // key -> Promise

async function cached(key, ttlMs, compute) {
  const hit = entries.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  if (inflight.has(key)) return inflight.get(key);
  const promise = (async () => {
    try {
      const value = await compute();
      if (entries.size >= MAX_ENTRIES) entries.clear();
      entries.set(key, { at: Date.now(), value });
      return value;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, promise);
  return promise;
}

// Borra lo guardado de una organización (ej. al cambiar datos que se ven en esas estadísticas).
function clearPrefix(prefix) {
  for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
}
function clear() { entries.clear(); }

module.exports = { cached, clearPrefix, clear };
