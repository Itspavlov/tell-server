#!/usr/bin/env bash
# ============================================
# Reverse-proxy для yugiyugi.ru (чистый IP — обход блокировки TLS к основному хостингу).
# Запуск на НОВОМ VPS одной командой (root):
#   curl -sSL https://raw.githubusercontent.com/Itspavlov/tell-server/main/deploy/proxy/setup.sh | bash
# Повторный запуск безопасен: конфиги обновляются, сертификат не перевыпускается без нужды.
# ============================================
set -euo pipefail

ORIGIN_IP=129.101.98.108
DOMAIN=yugiyugi.ru
BASE="https://raw.githubusercontent.com/Itspavlov/tell-server/main/deploy/proxy"

[ "$(id -u)" = 0 ] || { echo "Запускайте от root"; exit 1; }

echo "== 1. Пакеты =="
export DEBIAN_FRONTEND=noninteractive
apt-get update -y >/dev/null
apt-get install -y nginx certbot curl ufw >/dev/null

PROXY_IP=$(curl -fsS -m 10 -4 https://ipinfo.io/ip 2>/dev/null || hostname -I | awk '{print $1}')
echo "IP прокси: $PROXY_IP"

echo "== 2. Конфиги =="
mkdir -p /var/www/letsencrypt /etc/proxy
curl -fsSL "$BASE/nginx-http.conf" -o /etc/nginx/sites-available/proxy-http || { echo "не удалось скачать nginx-http.conf"; exit 1; }
curl -fsSL "$BASE/nginx.conf"      -o /etc/nginx/sites-available/proxy      || { echo "не удалось скачать nginx.conf"; exit 1; }
curl -fsSL "$BASE/healthcheck.sh"  -o /etc/proxy/healthcheck.sh             || { echo "не удалось скачать healthcheck.sh"; exit 1; }
chmod +x /etc/proxy/healthcheck.sh

rm -f /etc/nginx/sites-enabled/default /etc/nginx/sites-enabled/proxy
ln -sf /etc/nginx/sites-available/proxy-http /etc/nginx/sites-enabled/proxy-http
nginx -t && systemctl enable --now nginx >/dev/null && systemctl reload nginx

echo "== 3. Сертификат Let's Encrypt =="
echo "Важно: A-записи $DOMAIN и www уже должны указывать на $PROXY_IP."
OK=0
for i in $(seq 1 90); do
    if certbot certonly --webroot -w /var/www/letsencrypt -d "$DOMAIN" -d "www.$DOMAIN" \
        --non-interactive --agree-tos --register-unsafely-without-email \
        --deploy-hook 'systemctl reload nginx' --keep-until-expiring >/tmp/certbot.log 2>&1; then
        OK=1
        echo "Сертификат получен"
        break
    fi
    echo "Попытка $i: DNS ещё не переключился или запись не видна. Жду 60 секунд…"
    sleep 60
done
[ "$OK" = 1 ] || { echo "Сертификат не получен за 1.5 часа — проверьте A-записи"; tail -25 /tmp/certbot.log; exit 1; }

echo "== 4. Полный конфиг: TLS + проксирование =="
ln -sf /etc/nginx/sites-available/proxy /etc/nginx/sites-enabled/proxy
rm -f /etc/nginx/sites-enabled/proxy-http
nginx -t && systemctl reload nginx

echo "== 5. Файрвол =="
ufw allow 22/tcp >/dev/null 2>&1 || true
ufw allow 80/tcp >/dev/null 2>&1 || true
ufw allow 443/tcp >/dev/null 2>&1 || true
ufw --force enable >/dev/null 2>&1 || true

echo "== 6. Healthcheck каждые 5 минут =="
(crontab -l 2>/dev/null | grep -v '/etc/proxy/healthcheck.sh' || true
 echo '*/5 * * * * /etc/proxy/healthcheck.sh >> /var/log/proxy-health.log 2>&1') | crontab -

echo ""
echo "== ГОТОВО =="
echo "Прокси принимает https://$DOMAIN и передаёт на $ORIGIN_IP."
echo ""
echo "Осталось на ОСНОВНОМ сервере (чтобы лимиты считались по настоящим IP посетителей):"
echo "  ssh root@$ORIGIN_IP \"echo '$PROXY_IP' > /etc/tell/proxy-ip\""
echo "  после этого сообщите Cline — применит обновление на основном сервере"
echo ""
echo "Алерты в Telegram (по желанию): создайте на прокси файл /etc/proxy/env:"
echo "  TELEGRAM_BOT_TOKEN=123456:AA…"
echo "  TELEGRAM_CHAT_ID=123456789"
