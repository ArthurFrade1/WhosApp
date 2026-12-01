#!/usr/bin/env bash
# Carga (100 usuários / 20 grupos por padrão) + distribuição por réplica a partir dos logs do nginx.
cd "$(dirname "$0")/.." || exit 1
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker compose run --rm --no-deps -T -e BASE=http://nginx -e USERS=${USERS:-100} -e GROUPS_N=${GROUPS_N:-20} \
  -e GROUPS=${GROUPS_N:-20} -e MSGS=${MSGS:-5} -v "$PWD/tests:/app/tests:ro" chat-service node tests/load/load.test.js
rc=$?
echo; echo "=========== DISTRIBUIÇÃO NOS LOGS DO NGINX (desde $START) ==========="
declare -A NAME
for c in $(docker compose ps -q auth-service chat-service); do
  ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$c"); NAME[$ip]=$(docker inspect -f '{{.Name}}' "$c" | sed 's#^/##')
done
docker compose logs --no-log-prefix --since "$START" nginx 2>/dev/null | grep -o 'upstream=[0-9.]*:3000' | sort | uniq -c | sort -rn | while read n u; do
  ip=${u#upstream=}; ip=${ip%:3000}; printf '%7d requisições -> %s (%s)\n' "$n" "${NAME[$ip]:-?}" "$ip"; done
echo "status HTTP nos logs:"; docker compose logs --no-log-prefix --since "$START" nginx 2>/dev/null | grep -o '" [0-9]\{3\} ' | sort | uniq -c
exit $rc
