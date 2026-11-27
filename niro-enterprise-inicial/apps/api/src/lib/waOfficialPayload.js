const { HttpError } = require('./errors');
const fail = message => { throw new HttpError(400, message); };
function variables(text) {
  const matches = [...String(text || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map(m => Number(m[1]));
  const unique = [...new Set(matches)].sort((a, b) => a - b);
  if (unique.some((n, i) => n !== i + 1) || /\{\{/.test(String(text || '').replace(/\{\{\s*\d+\s*\}\}/g, ''))) fail('Usá variables consecutivas: {{1}}, {{2}}, sin saltos.');
  return unique.length;
}
// Reglas de Meta sobre dónde pueden ir las variables del cuerpo. Devuelve el problema con el arreglo concreto, o null.
function bodyVariableIssue(text) {
  const body = String(text || '');
  const start = /^\s*(\{\{\s*\d+\s*\}\})/.exec(body);
  if (start) return `El mensaje no puede empezar con una variable (${start[1].replace(/\s/g, '')}). Escribí algo antes, por ejemplo: «Hola ${start[1].replace(/\s/g, '')}».`;
  const end = /(\{\{\s*\d+\s*\}\})\s*$/.exec(body);
  if (end) return `El mensaje no puede terminar con una variable (${end[1].replace(/\s/g, '')}). Agregá algo después, aunque sea un punto: «… ${end[1].replace(/\s/g, '')}.»`;
  return null;
}
function httpsUrl(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; } catch { return false; }
}
function validateTemplate(input) {
  if (!/^[a-z0-9_]{2,512}$/.test(input.name || '')) fail('El nombre debe tener letras minúsculas, números y guiones bajos.');
  if (!/^[a-z]{2}(?:_[A-Z]{2})?$/.test(input.language || 'es')) fail('Seleccioná un idioma válido.');
  if (!['MARKETING', 'UTILITY'].includes(input.category)) fail('El editor admite Marketing y Utilidad. Las plantillas OTP requieren el formato de autenticación de Meta.');
  if (!input.bodyText || input.bodyText.length > 1024) fail('El mensaje debe tener entre 1 y 1024 caracteres.');
  variables(input.bodyText);
  const bodyIssue = bodyVariableIssue(input.bodyText);
  if (bodyIssue) fail(bodyIssue);
  if ((input.footer || '').length > 60 || /\{\{/.test(input.footer || '')) fail('El pie admite hasta 60 caracteres sin variables.');
  if (input.header) {
    const h = input.header;
    if (!['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT'].includes(h.format)) fail('Encabezado no válido.');
    if (h.format === 'TEXT' && (!h.text || h.text.length > 60 || variables(h.text) > 1)) fail('El encabezado admite hasta 60 caracteres y una variable.');
    if (h.format !== 'TEXT' && !h.mediaHandle) fail('Subí el archivo de ejemplo del encabezado.');
  }
  const buttons = input.buttons || [];
  if (!Array.isArray(buttons) || buttons.length > 3) fail('Podés agregar hasta 3 botones.');
  if (buttons.some(b => b.type === 'QUICK_REPLY') && buttons.some(b => b.type !== 'QUICK_REPLY')) fail('Usá respuestas rápidas o botones de enlace/llamada en la misma plantilla.');
  if (buttons.filter(b => b.type === 'URL').length > 2 || buttons.filter(b => b.type === 'PHONE_NUMBER').length > 1) fail('Máximo dos enlaces y un botón de llamada.');
  for (const b of buttons) {
    if (!['URL', 'PHONE_NUMBER', 'QUICK_REPLY'].includes(b.type) || !String(b.text || '').trim() || b.text.length > 25) fail('Cada botón necesita un texto de hasta 25 caracteres.');
    if (b.type === 'URL' && (!httpsUrl(b.url) || b.url.length > 2000 || variables(b.url) > 1 || (/\{\{/.test(b.url) && !b.url.endsWith('{{1}}')))) fail('Usá una URL HTTPS. La variable {{1}} solo puede ir al final.');
    if (b.type === 'PHONE_NUMBER' && !/^\+?[1-9]\d{6,14}$/.test(b.phone || '')) fail('El teléfono del botón debe incluir código de país.');
  }
}
function requirements(template) {
  const components = Array.isArray(template.components) ? template.components : [];
  const header = components.find(c => c.type === 'HEADER');
  const buttons = components.find(c => c.type === 'BUTTONS')?.buttons || [];
  return { header, buttons, bodyCount: variables(template.bodyText) };
}
function buildSendComponents(template, bodyValues, options = {}) {
  const { header, buttons, bodyCount } = requirements(template);
  if (!Array.isArray(bodyValues) || bodyValues.length !== bodyCount || bodyValues.some(v => typeof v !== 'string' || !v.trim() || v.length > 1024)) fail(`Completá las ${bodyCount} variables del mensaje.`);
  const result = [];
  if (header && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(header.format)) {
    const type = header.format.toLowerCase();
    const media = options.media;
    if (!media || (media.id ? !/^\d+$/.test(media.id) : !httpsUrl(media.link))) fail('Subí el archivo de la campaña o ingresá su URL HTTPS pública.');
    result.push({ type: 'header', parameters: [{ type, [type]: { ...(media.id ? { id: media.id } : { link: media.link }), ...(type === 'document' && media.filename ? { filename: String(media.filename).slice(0, 255) } : {}) } }] });
  } else if (header?.format === 'TEXT' && variables(header.text)) {
    if (!String(options.headerText || '').trim()) fail('Completá la variable del encabezado.');
    result.push({ type: 'header', parameters: [{ type: 'text', text: String(options.headerText).slice(0, 60) }] });
  }
  if (bodyValues.length) result.push({ type: 'body', parameters: bodyValues.map(text => ({ type: 'text', text })) });
  buttons.forEach((button, index) => {
    if (button.type === 'URL' && variables(button.url)) {
      const text = options.buttonValues?.[index];
      if (typeof text !== 'string' || !text.trim() || text.length > 2000) fail(`Completá el valor del enlace «${button.text}».`);
      result.push({ type: 'button', sub_type: 'url', index: String(index), parameters: [{ type: 'text', text }] });
    } else if (button.type === 'QUICK_REPLY') {
      result.push({ type: 'button', sub_type: 'quick_reply', index: String(index), parameters: [{ type: 'payload', payload: `niro:${index}` }] });
    }
  });
  return result;
}
function normalizeRecipients(input, template, options) {
  if (!Array.isArray(input) || !input.length || input.length > 20000) fail('Ingresá entre 1 y 20.000 destinatarios.');
  const result = new Map();
  for (const r of input) {
    const phone = String(r?.phone || '').replace(/[+\s().-]/g, '');
    if (!/^[1-9]\d{6,14}$/.test(phone)) fail('Hay un teléfono inválido. Incluí el código de país.');
    const body = Array.isArray(r.vars) ? r.vars : [];
    result.set(phone, { phone, variables: { body, components: buildSendComponents(template, body, options) } });
  }
  return [...result.values()];
}
function validateMedia({ buffer, mimeType }, expectedType) {
  const formats = { 'image/jpeg': ['IMAGE', 5], 'image/png': ['IMAGE', 5], 'video/mp4': ['VIDEO', 16], 'video/3gpp': ['VIDEO', 16], 'application/pdf': ['DOCUMENT', 16] };
  const format = formats[mimeType];
  if (!format || (expectedType && format[0] !== expectedType)) fail('Usá JPG/PNG, video MP4/3GP o documento PDF según el encabezado.');
  if (!buffer?.length || buffer.length > format[1] * 1024 * 1024) fail(`El archivo supera el límite de ${format[1]} MB o está vacío.`);
  return format[0];
}
module.exports = { bodyVariableIssue, variables, validateTemplate, buildSendComponents, normalizeRecipients, validateMedia, requirements };
