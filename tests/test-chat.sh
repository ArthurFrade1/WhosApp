#!/usr/bin/env bash
# Validação do núcleo: auth, grupos, WS (via nginx) e histórico no Postgres.
set -euo pipefail
BASE=${BASE:-http://localhost:8080}
HERE=$(cd "$(dirname "$0")" && pwd)
S=$(date +%s%N | tail -c 7)
J() { python3 -c "import sys,json;print(json.load(sys.stdin)$1)"; }
ok() { echo "OK  $*"; }; ko() { echo "FAIL $*"; exit 1; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

U=(alice$S bob$S carol$S)
for u in "${U[@]}"; do
  [ "$(code -XPOST $BASE/api/auth/register -H 'content-type: application/json' -d "{\"username\":\"$u\",\"password\":\"senha123\"}")" = 201 ] || ko register $u
done; ok "cadastro de 3 usuários (201)"
[ "$(code -XPOST $BASE/api/auth/register -H 'content-type: application/json' -d "{\"username\":\"${U[0]}\",\"password\":\"senha123\"}")" = 409 ] || ko dup; ok "duplicado -> 409"
[ "$(code -XPOST $BASE/api/auth/login -H 'content-type: application/json' -d "{\"username\":\"${U[0]}\",\"password\":\"errada1\"}")" = 401 ] || ko badlogin; ok "senha errada -> 401"
declare -a T ID
for i in 0 1 2; do
  R=$(curl -s -XPOST $BASE/api/auth/login -H 'content-type: application/json' -d "{\"username\":\"${U[$i]}\",\"password\":\"senha123\"}")
  T[$i]=$(echo "$R" | J "['token']"); ID[$i]=$(echo "$R" | J "['user']['id']")
done; ok "login de 3 usuários, JWT emitido"
[ "$(code $BASE/api/auth/me)" = 401 ] || ko noauth
[ "$(code $BASE/api/chat/conversations)" = 401 ] || ko noauth-chat; ok "rotas sem token -> 401"
curl -s "$BASE/api/auth/users?q=${U[1]:0:3}" -H "Authorization: Bearer ${T[0]}" | grep -q "${U[1]}" || ko users; ok "GET /users lista contatos"

AH=("Authorization: Bearer ${T[0]}"); BH=("Authorization: Bearer ${T[1]}"); CH=("Authorization: Bearer ${T[2]}")
D=$(curl -s -XPOST $BASE/api/chat/conversations/direct -H "${AH[0]}" -H 'content-type: application/json' -d "{\"userId\":\"${ID[1]}\"}" | J "['id']")
D2=$(curl -s -XPOST $BASE/api/chat/conversations/direct -H "${BH[0]}" -H 'content-type: application/json' -d "{\"userId\":\"${ID[0]}\"}" | J "['id']")
[ "$D" = "$D2" ] || ko "direct não idempotente"; ok "conversa 1:1 id=$D (idempotente)"
G=$(curl -s -XPOST $BASE/api/chat/groups -H "${AH[0]}" -H 'content-type: application/json' -d "{\"name\":\"Time $S\",\"members\":[\"${ID[1]}\",\"${ID[2]}\"]}" | J "['id']")
ok "grupo criado id=$G"
curl -s $BASE/api/chat/groups/$G -H "${BH[0]}" | J "['members']" | grep -q "${U[2]}" || ko group-detail; ok "detalhes do grupo com membros"

docker compose exec -T -w /app chat-service node - ws://nginx:80 "${T[0]}" "${T[1]}" "${T[2]}" "$D" "$G" < "$HERE/ws-check.js" || ko ws
ok "WebSocket via nginx"

H=$(curl -s "$BASE/api/chat/messages?conversationId=$D" -H "${BH[0]}")
[ "$(echo "$H" | J "[0]['content']")" = "oi 1:1" ] || ko hist-direct; ok "histórico 1:1 persistido"
H=$(curl -s "$BASE/api/chat/messages?conversationId=$G" -H "${CH[0]}")
[ "$(echo "$H" | J "[0]['content']")" = "oi grupo" ] || ko hist-group; ok "histórico do grupo persistido"
[ "$(code "$BASE/api/chat/messages?conversationId=$D" -H "${CH[0]}")" = 403 ] || ko acl; ok "não-membro lendo histórico -> 403"
N=$(docker compose exec -T postgres psql -U chat -d chat -tAc "select count(*) from messages where conversation_id in ($D,$G)" | tr -d '\r')
[ "$N" = 2 ] || ko "postgres count=$N"; ok "Postgres contém $N mensagens"
curl -s $BASE/api/chat/conversations -H "${AH[0]}" | J "[0]['type']" >/dev/null && ok "GET /conversations"
echo "== TUDO OK"
