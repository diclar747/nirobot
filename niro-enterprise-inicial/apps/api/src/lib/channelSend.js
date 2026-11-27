// Cómo se le manda un mensaje al cliente de una conversación según su canal: WhatsApp por QR (la línea de la
// conversación) o WhatsApp Oficial (Meta). Los demás canales (widget, manual) no envían nada afuera.
function senderFor(conversation, organizationId) {
  const phone = conversation && conversation.contact && conversation.contact.phone;
  if (!phone) return null;
  if (conversation.channel === 'whatsapp') {
    const whatsapp = require('./whatsapp');
    const key = conversation.lineId || organizationId;
    return { text: (content, options) => whatsapp.sendText(key, phone, content, options), media: (file) => whatsapp.sendMedia(key, phone, file) };
  }
  if (conversation.channel === 'whatsapp_official') {
    const meta = require('./waOfficialInbox');
    return { text: (content) => meta.sendText(organizationId, phone, content), media: (file) => meta.sendMedia(organizationId, phone, file) };
  }
  return null;
}

module.exports = { senderFor };
