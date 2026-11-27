const { prisma, resetDb } = require('./helpers/testApp');
const { createOrganization } = require('./helpers/auth');
const bh = require('../src/lib/businessHours');
const { handleBotTurn } = require('../src/lib/botRunner');
const aiBot = require('../src/lib/aiBot');

// Horario de atención: cálculo de abierto/cerrado (zona horaria, tramos que cruzan medianoche) y el aviso
// automático fuera de horario, que se manda UNA vez y no entra en bucle.
const WEEKDAYS = { '1': [{ from: '08:00', to: '12:00' }, { from: '14:00', to: '18:00' }], '2': [{ from: '08:00', to: '18:00' }], '5': [{ from: '20:00', to: '02:00' }] };
const HOURS = { enabled: true, timezone: 'America/Asuncion', days: WEEKDAYS, message: 'Estamos cerrados, te respondemos mañana.', pauseBot: true };
// Paraguay es UTC-3 todo el año.
const at = (iso) => new Date(`${iso}-03:00`);

afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); });

describe('horario de atención', () => {
  test('abierto y cerrado según los tramos del día, en la hora de Paraguay', () => {
    expect(bh.isOpen(HOURS, at('2026-09-28T09:30:00'))).toBe(true); // lunes mañana
    expect(bh.isOpen(HOURS, at('2026-09-28T13:00:00'))).toBe(false); // lunes siesta
    expect(bh.isOpen(HOURS, at('2026-09-28T17:59:00'))).toBe(true);
    expect(bh.isOpen(HOURS, at('2026-09-28T18:00:00'))).toBe(false);
    expect(bh.isOpen(HOURS, at('2026-09-27T10:00:00'))).toBe(false); // domingo sin horario
  });

  test('un tramo que cruza la medianoche sigue abierto de madrugada del día siguiente', () => {
    expect(bh.isOpen(HOURS, at('2026-10-02T22:00:00'))).toBe(true); // viernes noche
    expect(bh.isOpen(HOURS, at('2026-10-03T01:30:00'))).toBe(true); // sábado 01:30
    expect(bh.isOpen(HOURS, at('2026-10-03T02:30:00'))).toBe(false);
  });

  test('sin horario activo siempre está abierto; datos inválidos se descartan', () => {
    expect(bh.isOpen({ enabled: false, days: {} })).toBe(true);
    const n = bh.normalize({ enabled: true, timezone: 'Marte/Olimpo', days: { 1: [{ from: '25:00', to: '10:00' }, { from: '09:00', to: '09:00' }] } });
    expect(n.timezone).toBe('America/Asuncion');
    expect(n.days[1]).toEqual([]);
    expect(n.message).toBe(bh.DEFAULT_MESSAGE);
    expect(bh.describe(HOURS)).toContain('lunes 08:00–12:00 y 14:00–18:00');
    expect(bh.describe(HOURS)).toContain('domingo cerrado');
  });

  test('fuera de horario: manda el aviso una sola vez y el bot no sigue contestando', async () => {
    const org = await createOrganization(prisma, { slug: `bh-${Date.now()}` });
    const contact = await prisma.contact.create({ data: { organizationId: org.id, name: 'Cliente', phone: '595981000002' } });
    const conversation = await prisma.conversation.create({ data: { organizationId: org.id, contactId: contact.id, channel: 'whatsapp' } });
    // Bot publicado y encendido en el número principal (uso negocio): el aviso fuera de horario solo sale donde el bot atiende.
    const botFlow = { published: true, enabledLineIds: [org.id], lineModes: { [org.id]: 'business' }, nodes: [], edges: [] };
    const settings = { organizationId: org.id, businessHours: { ...HOURS, days: {} }, botFlow }; // sin tramos = siempre cerrado
    const deliver = jest.fn().mockResolvedValue('WA-1');

    const first = await handleBotTurn({ organizationId: org.id, conversation, contact, content: 'hola', settings, deliver });
    expect(first.result.outOfHours).toBe(true);
    const second = await handleBotTurn({ organizationId: org.id, conversation, contact, content: '¿hay alguien?', settings, deliver });
    expect(second).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith('Estamos cerrados, te respondemos mañana.');
    const sent = await prisma.message.findMany({ where: { conversationId: conversation.id, direction: 'OUTBOUND' } });
    expect(sent).toHaveLength(1);
  });

  test('en un número con el bot apagado (o de uso personal) no se manda el aviso', async () => {
    const org = await createOrganization(prisma, { slug: `bh3-${Date.now()}` });
    const contact = await prisma.contact.create({ data: { organizationId: org.id, name: 'Cliente', phone: '595981000004' } });
    const conversation = await prisma.conversation.create({ data: { organizationId: org.id, contactId: contact.id, channel: 'whatsapp' } });
    const deliver = jest.fn().mockResolvedValue('WA-3');
    const botFlow = { published: true, enabledLineIds: [org.id], lineModes: { [org.id]: 'personal' }, nodes: [], edges: [] };
    expect(await handleBotTurn({ organizationId: org.id, conversation, contact, content: 'hola', settings: { organizationId: org.id, businessHours: { ...HOURS, days: {} }, botFlow }, deliver })).toBeNull();
    expect(deliver).not.toHaveBeenCalled();
  });

  test('si un agente ya tomó el chat, no se manda el aviso', async () => {
    const org = await createOrganization(prisma, { slug: `bh2-${Date.now()}` });
    const user = await prisma.user.create({ data: { organizationId: org.id, name: 'Ana', email: `ana-${Date.now()}@t.local`, passwordHash: 'x', role: 'AGENT' } });
    const contact = await prisma.contact.create({ data: { organizationId: org.id, name: 'Cliente', phone: '595981000003' } });
    const conversation = await prisma.conversation.create({ data: { organizationId: org.id, contactId: contact.id, channel: 'whatsapp', assignedToId: user.id } });
    const deliver = jest.fn().mockResolvedValue('WA-2');
    await handleBotTurn({ organizationId: org.id, conversation, contact, content: 'hola', settings: { organizationId: org.id, businessHours: { ...HOURS, days: {} }, botFlow: {} }, deliver });
    expect(deliver).not.toHaveBeenCalled();
  });

  test('la IA recibe el horario real y la regla de no inventar aunque haya instrucciones propias', () => {
    const prompt = aiBot.buildSystemPrompt({ systemPrompt: 'Sos el asistente de la ferretería.', businessHours: HOURS }, 'Ferretería Sur');
    expect(prompt).toContain('nunca inventes precios');
    expect(prompt).toContain('Horario de atención: lunes 08:00–12:00 y 14:00–18:00');
  });
});
