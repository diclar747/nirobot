-- PIN con el que Niro activó el número en la Cloud API (verificación en dos pasos).
ALTER TABLE "WaOfficialAccount" ADD COLUMN "registrationPin" TEXT;
