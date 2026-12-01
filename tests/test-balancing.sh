#!/usr/bin/env bash
# Faz N requisições a /health via nginx e mostra a distribuição por réplica.
BASE=${BASE:-http://localhost:8080}; N=${N:-10}
for path in api/auth api/chat; do
  echo "== $path"
  for _ in $(seq $N); do curl -s "$BASE/$path/health"; echo; done | sed -n 's/.*"instance":"\([^"]*\)".*/\1/p' | sort | uniq -c
done
