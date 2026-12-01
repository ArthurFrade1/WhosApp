#!/usr/bin/env bash
# Testes unitários (node:test) rodando dentro das imagens dos serviços, com db/redis mockados.
cd "$(dirname "$0")/.." || exit 1
rc=0
for svc in auth-service chat-service; do
  echo "######## unit: $svc"
  docker compose run --rm --no-deps -T -v "$PWD/tests:/app/tests:ro" "$svc" \
    node --test --test-reporter=spec "tests/unit/${svc%-service}.test.js" || rc=1
done
exit $rc
