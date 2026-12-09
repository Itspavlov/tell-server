#!/usr/bin/env bash
# Проверка доступности сайта: через прокси и напрямую на origin.
# Если origin жив, а прокси не отвечает два прогона подряд — перезапускаем nginx.
# Алерт в Telegram — только если создан /etc/proxy/env (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID).
ORIGIN_IP=129.101.98.108
STAMP=/tmp/proxy-health-fail
ts=$(date -Is)

via=$(curl -fsS -m 10 -o /dev/null -w '%{http_code}' https://yugiyugi.ru/healthz 2>/dev/null || echo 0)
org=$(curl -fsS -m 10 -o /dev/null -w '%{http_code}' --resolve yugiyugi.ru:443:$ORIGIN_IP https://yugiyugi.ru/healthz 2>/dev/null || echo 0)

if [ "$via" = 200 ] && [ "$org" = 200 ]; then
    rm -f "$STAMP"
    exit 0
fi

fails=$(cat "$STAMP" 2>/dev/null || echo 0)
fails=$((fails + 1))
echo "$fails" > "$STAMP"
echo "$ts прокси=$via origin=$org (провал #$fails)" >> /var/log/proxy-health.log

if [ "$org" = 200 ] && [ "$via" != 200 ] && [ "$fails" -ge 2 ]; then
    systemctl restart nginx
    echo "$ts nginx перезапущен после двух провалов" >> /var/log/proxy-health.log
fi

if [ -f /etc/proxy/env ]; then
    . /etc/proxy/env
    if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
        curl -fsS -m 10 "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
            --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
            --data-urlencode "text=⚠️ yugiyugi.ru: прокси=$via, origin=$org ($ts)" >/dev/null 2>&1 || true
    fi
fi
