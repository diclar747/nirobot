// Recordatorios de Agenda y Movimientos: cuándo se programan, cuándo cuentan como enviados, reintentos y
// por qué línea de WhatsApp salen.
const mockSendNotification = jest.fn();
jest.mock('web-push', () => ({
  setVapidDetails: jest.fn(),
  sendNotification: (...args) => mockSendNotification(...args)
}));

const mockSendSelfReminder = jest.fn();
jest.mock('../src/lib/whatsapp', () => {
  const actual = jest.requireActual('../src/lib/whatsapp');
  return {
    ...actual,
    sendSelfReminder: (...args) => mockSendSelfReminder(...args),
    getReminderPhone: async () => '595981000111'
  };
});

const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const agendaReminders = require('../src/lib/agendaReminders');
const financeReminders = require('../src/lib/financeReminders');
const { _pickSelfChatLine } = jest.requireActual('../src/lib/whatsapp');

const MIN = 60000;
const DAY = 86400000;

function disableVapid() {
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
}
function enableVapid() {
  process.env.VAPID_PUBLIC_KEY = 'pub';
  process.env.VAPID_PRIVATE_KEY = 'priv';
}

afterAll(async () => {
  await resetDb();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDb();
  jest.clearAllMocks();
  disableVapid();
});

async function setup() {
  const org = await createOrganization(prisma, { slug: `rem-${Date.now()}` });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner-${Date.now()}@rem.test`, role: 'OWNER' });
  return { org, owner };
}

async function eventWithReminder(org, { startInMs, fireAgoMs = 0, status = 'SCHEDULED', allDay = false }) {
  const now = Date.now();
  return prisma.calendarEvent.create({
    data: {
      organizationId: org.id,
      title: 'Reunión',
      startAt: new Date(now + startInMs),
      allDay,
      status,
      reminders: { create: [{ organizationId: org.id, fireAt: new Date(now - fireAgoMs), offsetMinutes: 10, channel: 'BOTH', targetPhone: '595981000111' }] }
    },
    include: { reminders: true }
  });
}

describe('Programación de avisos', () => {
  test('todo el día: "1 día antes" sale el día anterior y los de menos de un día no se repiten', () => {
    const start = new Date(Date.now() + 3 * DAY);
    const rows = agendaReminders.buildEventReminders('org', start, true, [0, 30, 1440], null);
    expect(rows).toHaveLength(2);
    const times = rows.map((r) => r.fireAt.getTime()).sort();
    expect(times).toEqual([start.getTime() - DAY, start.getTime()]);
    expect(rows.every((r) => r.channel === 'BOTH')).toBe(true);
  });

  test('con hora: los avisos que ya pasaron no se crean', () => {
    const start = new Date(Date.now() + 20 * MIN);
    const rows = agendaReminders.buildEventReminders('org', start, false, [10, 30, 60], '595');
    expect(rows.map((r) => r.offsetMinutes)).toEqual([10]);
  });
});

describe('Envío de avisos de Agenda', () => {
  test('WhatsApp entregado → SENT', async () => {
    const { org } = await setup();
    mockSendSelfReminder.mockResolvedValue({ id: 'x' });
    const ev = await eventWithReminder(org, { startInMs: 10 * MIN });
    await agendaReminders.tick();
    const rem = await prisma.eventReminder.findUnique({ where: { id: ev.reminders[0].id } });
    expect(rem.status).toBe('SENT');
    expect(mockSendSelfReminder).toHaveBeenCalledWith(org.id, '595981000111', expect.stringContaining('Reunión'));
  });

  test('WhatsApp caído y sin push → no cuenta como enviado, se reintenta más tarde', async () => {
    const { org } = await setup();
    mockSendSelfReminder.mockRejectedValue(new Error('no conectado'));
    const ev = await eventWithReminder(org, { startInMs: 60 * MIN });
    await agendaReminders.tick();
    const rem = await prisma.eventReminder.findUnique({ where: { id: ev.reminders[0].id } });
    expect(rem.status).toBe('PENDING');
    expect(rem.fireAt.getTime()).toBeGreaterThan(Date.now());
  });

  test('WhatsApp caído pero el push llega → SENT', async () => {
    const { org, owner } = await setup();
    enableVapid();
    await prisma.pushSubscription.create({ data: { userId: owner.id, endpoint: 'https://push.example/1', p256dh: 'a', auth: 'b' } });
    mockSendSelfReminder.mockRejectedValue(new Error('no conectado'));
    mockSendNotification.mockResolvedValue({});
    const ev = await eventWithReminder(org, { startInMs: 60 * MIN });
    await agendaReminders.tick();
    const rem = await prisma.eventReminder.findUnique({ where: { id: ev.reminders[0].id } });
    expect(rem.status).toBe('SENT');
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
  });

  test('aviso atrasado (servidor caído) igual se manda si la actividad no pasó', async () => {
    const { org } = await setup();
    mockSendSelfReminder.mockResolvedValue({ id: 'x' });
    const ev = await eventWithReminder(org, { startInMs: 30 * MIN, fireAgoMs: 3 * 60 * MIN });
    await agendaReminders.tick();
    expect((await prisma.eventReminder.findUnique({ where: { id: ev.reminders[0].id } })).status).toBe('SENT');
  });

  test('actividad ya pasada → FAILED sin mandar', async () => {
    const { org } = await setup();
    const ev = await eventWithReminder(org, { startInMs: -60 * MIN, fireAgoMs: 70 * MIN });
    await agendaReminders.tick();
    expect((await prisma.eventReminder.findUnique({ where: { id: ev.reminders[0].id } })).status).toBe('FAILED');
    expect(mockSendSelfReminder).not.toHaveBeenCalled();
  });

  test('actividad cancelada → se cierra sin mandar', async () => {
    const { org } = await setup();
    const ev = await eventWithReminder(org, { startInMs: 30 * MIN, status: 'CANCELLED' });
    await agendaReminders.tick();
    expect((await prisma.eventReminder.findUnique({ where: { id: ev.reminders[0].id } })).status).toBe('SENT');
    expect(mockSendSelfReminder).not.toHaveBeenCalled();
  });
});

describe('Rutas de Agenda', () => {
  test('cambiar solo la hora conserva los avisos (antes se perdían)', async () => {
    const { owner } = await setup();
    const { agent, csrfToken } = await loginAgent(app, owner.email);
    const start = new Date(Date.now() + 2 * DAY);
    const created = await agent.post('/api/org/agenda').set('x-csrf-token', csrfToken)
      .send({ title: 'Dentista', category: 'MEETING', startAt: start.toISOString(), reminders: [30, 1440] });
    expect(created.status).toBe(201);
    expect(created.body.event.reminders).toHaveLength(2);
    const later = new Date(start.getTime() + 3 * 60 * MIN);
    const res = await agent.patch(`/api/org/agenda/${created.body.event.id}`).set('x-csrf-token', csrfToken).send({ startAt: later.toISOString() });
    expect(res.status).toBe(200);
    const offsets = res.body.event.reminders.map((r) => r.offsetMinutes).sort((a, b) => a - b);
    expect(offsets).toEqual([30, 1440]);
    expect(res.body.event.reminders.every((r) => r.status === 'PENDING')).toBe(true);
  });
});

describe('Envío de avisos de Movimientos', () => {
  test('el aviso de "1 día antes" que sale tarde, el mismo día, dice "vence hoy"', () => {
    expect(financeReminders.dueWord(0)).toBe('vence hoy');
    expect(financeReminders.dueWord(1)).toBe('vence mañana');
    expect(financeReminders.dueWord(5)).toBe('vence en 5 días');
  });

  test('vencimiento ya pasado → FAILED; vigente → SENT', async () => {
    const { org } = await setup();
    mockSendSelfReminder.mockResolvedValue({ id: 'x' });
    const mk = (dueInMs) => prisma.financeMovement.create({
      data: {
        organizationId: org.id, type: 'EXPENSE_PENDING', amount: BigInt(150000), occurredAt: new Date(), dueAt: new Date(Date.now() + dueInMs), status: 'PENDING',
        reminders: { create: [{ organizationId: org.id, fireAt: new Date(Date.now() - MIN), offsetDays: 1, channel: 'PUSH' }] }
      },
      include: { reminders: true }
    });
    const old = await mk(-3 * DAY);
    const ok = await mk(2 * DAY);
    await financeReminders.tick();
    expect((await prisma.financeReminder.findUnique({ where: { id: old.reminders[0].id } })).status).toBe('FAILED');
    expect((await prisma.financeReminder.findUnique({ where: { id: ok.reminders[0].id } })).status).toBe('SENT');
    // Los avisos viejos guardados como PUSH (sin número al crearlos) también intentan WhatsApp.
    expect(mockSendSelfReminder).toHaveBeenCalledWith(org.id, null, expect.stringContaining('Por pagar'));
  });
});

describe('Línea de WhatsApp de los avisos', () => {
  const lines = [
    { sessionKey: 'org', phone: '111', connected: true, isDefault: true, personal: false },
    { sessionKey: 'l2', phone: '222', connected: false, isDefault: false, personal: true },
    { sessionKey: 'l3', phone: '333', connected: true, isDefault: false, personal: false }
  ];
  test('sale por la línea del número guardado', () => {
    expect(_pickSelfChatLine(lines, '333').sessionKey).toBe('l3');
  });
  test('sin número: la línea de uso personal antes que la por defecto', () => {
    expect(_pickSelfChatLine(lines, null).sessionKey).toBe('l2');
  });
  test('número que ya no es de ninguna línea: la personal', () => {
    expect(_pickSelfChatLine(lines, '999').sessionKey).toBe('l2');
  });
  test('sin línea personal: la por defecto', () => {
    expect(_pickSelfChatLine(lines.map((l) => ({ ...l, personal: false })), null).sessionKey).toBe('org');
  });
});
