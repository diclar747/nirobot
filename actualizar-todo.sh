#!/bin/sh
# Actualiza TODO Niro en producción: primero el panel de Facebook/Instagram, después Niro (API + web).
# Las sesiones de WhatsApp y Facebook se conservan; las publicaciones en cola se retoman solas.
# Uso: /root/nirobot/actualizar-todo.sh
set -e

echo "==> 1/3 Panel de Facebook / Instagram"
cd /root/nirobot/niro-autofacebook-paquete
docker compose -p niro-facebook --env-file ../secrets/facebook.env up -d --build

echo "==> 2/3 Niro (API + web)"
/root/nirobot/deploy-nirobot.sh

echo "==> 3/3 Verificación"
sleep 5
ok=1
for c in nirobot-api-1 nirobot-web-1 nirobot-db-1 niro-facebook-facebook-1 niro-facebook-facebook-db-1; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = "true" ]; then
    echo "   OK  $c"
  else
    echo "   MAL $c no está corriendo"; ok=0
  fi
done
code=$(curl -s -o /dev/null -w '%{http_code}' https://niro.com.py/api/health || true)
if [ "$code" = "200" ]; then echo "   OK  https://niro.com.py responde"; else echo "   MAL niro.com.py respondió $code"; ok=0; fi

if [ "$ok" = "1" ]; then
  echo "Listo: todo actualizado. Recargá el navegador con Ctrl+Shift+R."
else
  echo "Algo falló: revisá los mensajes de arriba."; exit 1
fi
