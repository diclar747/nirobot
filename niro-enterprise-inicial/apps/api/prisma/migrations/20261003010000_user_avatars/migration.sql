-- Foto de perfil de cada usuario y copia guardada de la foto de la cuenta de WhatsApp de la empresa.
ALTER TABLE "User" ADD COLUMN "avatarKey" TEXT;
ALTER TABLE "Organization" ADD COLUMN "whatsappAvatarKey" TEXT;
