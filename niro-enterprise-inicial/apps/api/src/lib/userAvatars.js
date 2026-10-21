// Foto de perfil de un usuario del equipo: la que subió (o le puso un administrador); si no tiene y es el propietario,
// la de la cuenta de WhatsApp conectada (copia guardada, ver whatsapp.js). Si no, null → la web muestra las iniciales.
const AVATAR_ROUTE = '/api/org/profile/avatar/';

function userAvatarUrl(user, organization) {
  if (user && user.avatarKey) return AVATAR_ROUTE + user.avatarKey;
  if (user && user.role === 'OWNER' && organization && organization.whatsappAvatarKey) return AVATAR_ROUTE + organization.whatsappAvatarKey;
  // Foto de la cuenta de Google (URL pública que sirve Google): se usa tal cual si no subió otra.
  if (user && user.googleAvatarUrl) return user.googleAvatarUrl;
  return null;
}

function whatsappAvatarUrl(organization) {
  return organization && organization.whatsappAvatarKey ? AVATAR_ROUTE + organization.whatsappAvatarKey : null;
}

module.exports = { userAvatarUrl, whatsappAvatarUrl };
