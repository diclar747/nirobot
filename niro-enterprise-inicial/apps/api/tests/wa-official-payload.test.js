const { validateTemplate, normalizeRecipients, buildSendComponents, validateMedia } = require('../src/lib/waOfficialPayload');
const template = { bodyText: 'Hola {{1}}, tu pedido está listo.', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Ver pedido', url: 'https://example.com/{{1}}' }] }] };
test('media campaign includes body, header and dynamic URL values', () => {
  const components = buildSendComponents(template, ['Ana'], { media: { id: '12345' }, buttonValues: { 0: 'pedido-7' } });
  expect(components).toEqual([{ type: 'header', parameters: [{ type: 'image', image: { id: '12345' } }] }, { type: 'body', parameters: [{ type: 'text', text: 'Ana' }] }, { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'pedido-7' }] }]);
});
test('PDF and video parameters use their own types', () => {
  for (const type of ['DOCUMENT', 'VIDEO']) {
    const components = buildSendComponents({ bodyText: 'Hola', components: [{ type: 'HEADER', format: type }] }, [], { media: { link: 'https://example.com/file', filename: 'file.pdf' } });
    expect(components[0].parameters[0].type).toBe(type.toLowerCase());
    expect(components[0].parameters[0][type.toLowerCase()].link).toBe('https://example.com/file');
  }
});
test('rejects missing files, variables and link suffix before queuing', () => {
  expect(() => buildSendComponents(template, [], {})).toThrow('variables');
  expect(() => buildSendComponents(template, ['Ana'], {})).toThrow('archivo');
  expect(() => buildSendComponents(template, ['Ana'], { media: { id: '12345' } })).toThrow('enlace');
});
test('recipients are deduplicated and malformed phones are rejected', () => {
  const plain = { bodyText: 'Hola', components: [] };
  expect(normalizeRecipients([{ phone: '+595 981 123456' }, { phone: '595981123456' }], plain, {})).toHaveLength(1);
  expect(() => normalizeRecipients([{ phone: 'abc595981123456' }], plain, {})).toThrow('teléfono');
});
test('survey buttons generate stable payloads', () => {
  expect(buildSendComponents({ bodyText: '¿Cómo estás?', components: [{ type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Bien' }] }] }, [], {})).toEqual([{ type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'niro:0' }] }]);
});
test('template validation rejects nonconsecutive variables, invalid links and mixed buttons', () => {
  const base = { name: 'hola_cliente', category: 'MARKETING', bodyText: 'Hola {{1}}, gracias.' };
  expect(() => validateTemplate(base)).not.toThrow();
  expect(() => validateTemplate({ ...base, bodyText: 'Hola {{2}}, gracias.' })).toThrow('consecutivas');
  expect(() => validateTemplate({ ...base, buttons: [{ type: 'URL', text: 'Abrir', url: 'javascript:alert(1)' }] })).toThrow('HTTPS');
  expect(() => validateTemplate({ ...base, buttons: [{ type: 'URL', text: 'Abrir', url: 'https://example.com' }, { type: 'QUICK_REPLY', text: 'Sí' }] })).toThrow('respuestas rápidas');
});
test('media validates MIME and size', () => {
  expect(validateMedia({ buffer: Buffer.from('pdf'), mimeType: 'application/pdf' })).toBe('DOCUMENT');
  expect(() => validateMedia({ buffer: Buffer.alloc(6 * 1024 * 1024), mimeType: 'image/jpeg' })).toThrow('5 MB');
  expect(() => validateMedia({ buffer: Buffer.from('exe'), mimeType: 'application/octet-stream' })).toThrow('JPG');
});
