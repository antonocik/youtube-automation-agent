#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"

if ! curl -sf http://127.0.0.1:11434/api/tags >/dev/null; then
  echo "Starting Ollama (models: /workspace/ollama-models)..."
  OLLAMA_MODELS=/workspace/ollama-models nohup /usr/local/bin/ollama serve > /workspace/ollama-serve.log 2>&1 &
  for _ in $(seq 1 20); do
    curl -sf http://127.0.0.1:11434/api/tags >/dev/null && break
    sleep 1
  done
fi

if pgrep -f "node index.js" >/dev/null; then
  echo "Dashboard already running."
else
  mkdir -p logs
  nohup node index.js > logs/server.log 2>&1 &
  sleep 8
fi

curl -s "http://127.0.0.1:${PORT:-12000}/health" || tail -20 logs/server.log
echo
