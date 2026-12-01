#!/usr/bin/env bash
# Suíte completa: balanceamento, fluxo básico, unitários, integração e carga.
cd "$(dirname "$0")/.." || exit 1
rc=0
echo "######## test-balancing.sh"; bash tests/test-balancing.sh || rc=1
echo "######## test-chat.sh";      bash tests/test-chat.sh 2>&1 | tail -3 || rc=1
./tests/run-unit.sh        2>&1 | grep -v '^ Container' || rc=1
echo "######## integração";        ./tests/run-integration.sh 2>&1 | grep -E '^ℹ (tests|pass|fail)|✖' || rc=1
./tests/run-load.sh        2>&1 | grep -v '^ Container' || rc=1
exit $rc
