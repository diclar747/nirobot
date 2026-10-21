-- "Entrar con Google": vínculo estable con la cuenta de Google y foto de perfil opcional.
ALTER TABLE "User" ADD COLUMN "googleId" TEXT;
ALTER TABLE "User" ADD COLUMN "googleAvatarUrl" TEXT;

-- Un mismo Google no puede quedar vinculado a dos usuarios.
CREATE UNIQUE INDEX "User_googleId_key" ON "User"("googleId");
