#!/usr/bin/env bash
# Integração via nginx, dentro da rede do compose (imagem chat-service tem 'ws').
cd "$(dirname "$0")/.." || exit 1
docker compose run --rm --no-deps -T -e BASE=http://nginx -v "$PWD/tests:/app/tests:ro" chat-service \
  node --test --test-reporter=spec --test-concurrency=1 tests/integration/integration.test.js
