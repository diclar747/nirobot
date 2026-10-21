# Multicanal de WhatsApp en Niro — Diseño y plan por fases

Objetivo: que una organización pueda conectar **varios números de WhatsApp** (líneas),
con un **tope por plan**, sin romper en ningún momento el caso de **una sola línea**.
Cada fase es **aditiva, retrocompatible y desplegable por sí sola**.

> Estado: **Fase 1 implementada y probada.** Fases 2–5 documentadas (todavía sin tocar).

---

## Modelo de datos (base del multicanal)

### `WhatsappLine` (nueva entidad) — una línea = un número
- `id`, `organizationId`, `name` (editable, default `"WhatsApp"`), `phone`, `sessionKey` (único global),
  `position`, `isDefault`, `createdAt`, `updatedAt`.
- **Clave de la retrocompatibilidad:** la **línea por defecto** conserva
  `id = sessionKey = organizationId`. La sesión de Baileys vive hoy en
  `SESSION_ROOT/<organizationId>`; al indexar por `sessionKey`, esa carpeta **no se mueve ni se toca**.
  Las líneas nuevas usarán su propio `id` como `sessionKey` (carpeta nueva).
- Borrado: `onDelete: Cascade` desde `Organization`.

### `Plan.maxLines` (nuevo, default `1`)
- Cuántos números puede conectar el cliente. `1` = comportamiento histórico.
- Los planes existentes quedan en `1` por la migración (el superadmin sube los que correspondan).

### `Conversation.lineId` (nuevo, opcional)
- A qué línea pertenece el chat. **`null` = línea por defecto** (todo el historial previo queda así;
  el código resuelve `null → línea por defecto`). FK `onDelete: SetNull`.
- **Decisión de diseño:** la línea vive en la **conversación**, no en el **contacto**. Una misma persona
  puede escribir a varios números de la empresa; son chats distintos (como WhatsApp Business). Por eso
  `Contact` sigue siendo por organización y la conversación pasa a ser por `(contacto, línea)`.
- `Message` no lleva `lineId`: lo hereda de su conversación (única fuente de verdad, sin riesgo de
  quedar desincronizado). El "historial por número" (Fase 4) se resuelve con join a la conversación.

### Migración `20261016140000_whatsapp_multiline` (aditiva)
- `ALTER TABLE "Plan" ADD "maxLines" DEFAULT 1`.
- `CREATE TABLE "WhatsappLine"` + índices + FK.
- `ALTER TABLE "Conversation" ADD "lineId"` + índice + FK.
- **Backfill:** `INSERT` de una línea por defecto (`id = sessionKey = organizationId`, `isDefault = true`)
  para cada organización con `whatsappEnabled = true`. Las conversaciones existentes **no se tocan**
  (`lineId` queda `null`). Mirror idempotente en JS: `whatsappLines.backfillDefaultLines()`.

---

## FASE 1 — Diseño + base de datos ✅ (implementada)

**Qué cambió (todo aditivo, sin tocar ingesta ni envío):**
- `prisma/schema.prisma`: `Plan.maxLines`, modelo `WhatsappLine`, `Conversation.lineId` (+ índices/relaciones).
- `prisma/migrations/20261016140000_whatsapp_multiline/migration.sql`: migración retrocompatible con backfill.
- `src/lib/whatsappLines.js`: `getOrCreateDefaultLine`, `backfillDefaultLines`, `listLines`, `defaultSessionKey` (idempotentes).
- `src/lib/billing.js`: `lineLimitInfo` + `assertCanAddLine` + `planMaxLines` + `TRIAL_MAX_LINES` (espejo de `seatInfo`/`assertCanAddUser`).
- `src/routes/superadmin.routes.js`: validación de `maxLines` en `parsePlan` (entero 1–1000, default 1).
- `src/routes/billing.routes.js` y `src/routes/public-site.routes.js`: exponen `maxLines` en los planes.
- `apps/web/src/routes/SuperadminPlans.tsx`: columna y campo "Líneas de WhatsApp" en la tabla y el modal.

**Lo que NO hace esta fase:** no indexa sesiones por línea, no conecta números nuevos, no cambia la bandeja.
La ingesta y el envío siguen trabajando por `organizationId` exactamente igual que hoy.

**Pruebas:** `tests/multiline.test.js` (10 casos): backfill de la migración (SQL real), conversaciones
intactas, idempotencia de los helpers, tope por plan (1 línea llena, 2 líneas con cupo, prueba gratuita = 1),
y superadmin (`maxLines` se crea/valida/lista; default 1 si no se envía).

---

## FASE 2 — Conectar varias líneas ✅ (implementada)

**Núcleo (`apps/api/src/lib/whatsapp.js`):** las sesiones de Baileys pasan a indexarse por `sessionKey`
(carpeta de sesión) separado del `organizationId` (scope de datos y eventos). Mapa `sessionContexts`
(`sessionKey → { organizationId, lineId, isDefault }`) con `ctxOf()`/`orgOf()`. **Propiedad de seguridad:**
para la línea por defecto `sessionKey === organizationId`, por eso el caso de una sola línea es idéntico
por construcción; cualquier diferencia solo afecta a líneas adicionales.
- `connect(sessionKey, { organizationId, lineId, isDefault, fresh })` (los llamadores actuales que pasan
  solo el organizationId siguen funcionando: caen a la línea por defecto).
- `emitLineStatus()` emite el evento histórico **`whatsapp:status`** para la línea por defecto (lo escuchan
  el modal y el guard de login, sin cambios) y **`whatsapp:line_status`** con `lineId` para TODAS las líneas.
- `disconnect`, `suspendSession` (ahora detiene TODAS las líneas de la org), `suspendLine` (detiene una),
  `resumeSessions` (resuelve el contexto de cada carpeta por DB), `forgetOrganization`/`purge` (limpian las
  carpetas de las líneas adicionales) — todo por `sessionKey`.
- `syncCallAccountState` y la foto de la organización (`Organization.whatsappAvatarKey`) y la sincronización
  de grupos/avatares SOLO corren para la línea por defecto.
- **La ingesta de mensajes/contactos está gateada a la línea por defecto (`ingests = isDefault`).** Una línea
  adicional mantiene su conexión y su estado en vivo pero todavía NO alimenta la bandeja: eso llega en la
  Fase 3 (bandeja multi-línea + responder por la línea correcta). Así una línea nueva nunca responde desde el
  número equivocado ni mezcla chats.

**Entidad/rutas:** `whatsappLines.js` suma `createLine`/`renameLine`/`getLine`/`lineForSessionKey`/
`markLineConnected`. Rutas nuevas en `whatsapp.routes.js` (bajo `/api/org/whatsapp`):
`GET /lines` (lista con estado en vivo + tope del plan), `POST /lines` (crea + QR, valida `assertCanAddLine`),
`POST /lines/:id/connect` (reconectar; `fresh` = QR nuevo), `POST /lines/:id/suspend` (detener),
`PATCH /lines/:id` (renombrar), `DELETE /lines/:id` (eliminar; la principal no se puede). Mutaciones: OWNER/ADMIN.

**UI:** nuevo **Dashboard de Conexiones** (`apps/web/src/routes/Conexiones.tsx`, ruta `/conexiones`). El ítem
**"Integraciones"** del menú ahora lleva ahí (solo se cambió su `onClick`/NavLink; NO se tocó `SidebarGroup`).
Botón **"Conectar número"** (deshabilitado al llegar al tope, con aviso) y **lista en vivo** de líneas con
avatar/iniciales, nombre, número y estado (En línea / Conectando / Escaneá el QR / Detenida / Desconectada),
con acciones **reconectar, detener, renombrar y eliminar**. Se actualiza sola por socket (`whatsapp:line_status`).
El modal de conexión viejo (`WhatsAppConnectModal`, `/status`·`/connect`·`/disconnect`) sigue intacto para la
línea por defecto (Home, menú de usuario, etc.).

**Pruebas:** `tests/whatsapp-lines.test.js` (helper + rutas: tope por plan 409, borrar principal 409, 404,
listar, renombrar, eliminar adicional). Suite completa sobre base `migrate deploy`: solo fallan las 6 de ffmpeg.
Construido **encima** de los cambios recientes del dueño (`neverConnected`, `facebookEnabled:true`, `SidebarGroup`),
sin pisarlos.

**Pendiente de verificación en staging (no testeable acá):** el escaneo real de QR y el multi-socket vivo
(Baileys está mockeado en las pruebas). El dueño debería conectar un 2º número en staging y confirmar QR,
estado en vivo, reconectar/detener/eliminar.

## FASE 3 — Chat multi-línea (Inbox)
- Arriba del chat, avatares de las líneas conectadas; ver una línea o todas. Cada conversación sabe su
  línea (`lineId`; `null` = por defecto). Responder sale por la línea correcta.

## FASE 3 — Chat multi-línea en el Inbox ✅ (implementada)
- Ingesta atada a la línea: `enqueueMessages`/`handleInboundMessage` reciben el `sessionKey`; la conversación
  es por `(contacto, línea)`. La línea por defecto deja `lineId=null` (compatibilidad total); las adicionales
  guardan su id. El bot/IA responde por la MISMA línea (`sendText(sessionKey,…)`).
- Envío saliente desde la bandeja sale por `conversation.lineId || organizationId` (7 sitios de `conversations.routes.js`).
- `sanitizeConversation` expone `lineId`. El Inbox muestra una barra de líneas (avatar/nombre/estado en vivo por
  socket) con filtro Todas/por línea, **solo con 2+ líneas**.
- Pruebas: `multiline-inbox.test.js` + core afectado.

## FASE 4 — Historial por número ✅ (implementada)
- `history.routes.js` `buildWhere`: filtro `line` (`all`/vacío = todas, `default` = línea por defecto (lineId null),
  o un lineId). `History.tsx`: selector "Número" (solo con 2+ líneas) que manda `default` para la principal.
- Pruebas: `history-lines.test.js` (cargar de un número, de otro, o de todos) + `history.test.js` intacto.

## FASE 5 — Agentes por línea ✅ (implementada)
- `User.lineIds String[] @default([])` (migración `20261016160000_user_lines`): vacío = atiende TODAS las líneas
  (comportamiento histórico); con valores, solo esas. La línea por defecto se referencia por su id (= organizationId).
- Integrado con el auto chat en `chatAccess.js`: `canAgentSee` y `agentVisibilityWhere` (y el claim en
  `conversations.routes.js`) aplican la restricción de línea ADEMÁS de asignación/área/autoChat. Un agente con
  `lineIds` vacío ve todo (sin cambios); con `lineIds`, solo los chats de esas líneas, incluido el auto chat.
- UI: selector de líneas al crear/editar un agente en `OrgUsers.tsx` (solo con 2+ líneas).
- Pruebas: `multiline-agents.test.js` (unidad de `canAgentSee` + visibilidad end-to-end por la API) + `auto-chat`,
  `conversations`, `conversation-single-thread`, `permissions` intactos.

---

## Resultado de pruebas (base `migrate deploy` dedicada, sin correr en paralelo con otras sesiones)
- Tests nuevos del multicanal: `multiline`, `whatsapp-lines`, `multiline-inbox`, `history-lines`, `multiline-agents` — verdes.
- Suites clave del núcleo afectado (WhatsApp, conversaciones, bot, auto chat, historial, campañas, permisos, billing) — verdes.
- Las 6 de ffmpeg (status-video, call-audio-duration) fallan SIEMPRE por falta de ffmpeg; no cuentan.
- NOTA: la batería COMPLETA en paralelo con otras sesiones da falsos fallos (carga del server + timers); por eso
  se valida por suites clave en base dedicada, una corrida por base.

## Arreglos post-despliegue (bugs del flujo en vivo con una 2ª línea real)

**BUG A — los estados no filtraban por línea → ARREGLADO.** `WhatsappStatus.lineId` (migración `20261016170000_status_line`);
la ingesta de estados se des-gateó por línea (cada número guarda los estados de SUS contactos con su `lineId`;
la por defecto = null); `listActive(org, line)` filtra (`all`/`default`/`<lineId>`); la ruta `GET /api/org/statuses`
acepta `?line=`; y `StatusStories` recibe la línea activa del Inbox y recarga al cambiarla.

**Ajuste de UI del Inbox:** la barra de líneas ya NO tiene botón "Todas"; al entrar se selecciona la **primera**
línea (la principal). Con una sola línea la barra no aparece (idéntico a hoy). El filtro Todas/Clientes/Internas
de arriba queda igual.

**BUG B — la 2ª línea no recibía y tumbaba la principal (conflict/device_removed) → ARREGLADO.**
Causa: TODAS las sesiones usaban el mismo nombre de dispositivo `['Niro','Niro Bot','1.0.0']`. Entre organizaciones
no choca (cuentas distintas), pero dos líneas de la MISMA organización competían por el mismo "slot" de dispositivo
vinculado y WhatsApp revocaba una (le tocó a la principal). NO es una limitación de Baileys multi-socket (Niro ya
corre N sockets, uno por org). Fixes en `whatsapp.js` (aditivos, la línea por defecto queda intacta):
1. **Identidad de dispositivo única por línea:** la por defecto conserva EXACTO `['Niro','Niro Bot','1.0.0']`;
   cada línea adicional usa `['Niro','Niro · <lineId8>','1.0.0']`. Así WhatsApp las trata como dispositivos distintos.
2. **Guarda anti-duplicado:** si una línea adicional vincula el MISMO número que otra ya conectada de la org, se
   descarta (`needsRelink`) para no duplicar la ingestión.
3. **Solo la sesión activa ingiere:** un socket viejo/reemplazado de una línea ya no escribe.
4. **Logs de diagnóstico:** `[whatsapp] iniciando sesión org/línea/default/auto/fresh` en cada connect (incluye los
   resume) y `[whatsapp] línea conectada …` en `open`.
- Verificación: el pipeline de ingesta por línea quedó probado con **dos sockets de Baileys simultáneos controlados**
  (`multiline-socket.test.js`): cada inbound queda atado a su `lineId`, el de la principal con `lineId` null, sin
  interferencia; y la línea duplicada no ingiere. Tests de BUG A en `status-lines.test.js`.
- A tener en cuenta al desplegar: la línea principal del cliente quedó revocada por el conflict anterior
  (`needsRelink`): hay que re-escanear su QR una vez. Después, conectar una 2ª línea ya no debería tumbar la principal.

## Pendiente de verificación en staging por el dueño (no testeable acá: Baileys está mockeado)
- Escaneo real de QR y multi-socket vivo: conectar un 2º número, ver estado en vivo, reconectar/detener/eliminar.
- Que un 2º número ingiera sus chats y el bot responda por ese mismo número.
- Historial filtrado por número y agentes restringidos a una línea, con tráfico real.
