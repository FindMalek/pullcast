#!/usr/bin/env bash
# Smoke test for the server image. Usage: server-image-smoke.sh <image> [port]
set -euo pipefail
image=$1
port=${2:-3000}
base="http://127.0.0.1:$port"
cleanup() { docker rm -f pullcast-smoke-main pullcast-smoke-nokey pullcast-smoke-hostcheck >/dev/null 2>&1 || true; docker volume rm -f pullcast-smoke-data >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

wait_healthy() {
  for _ in $(seq 1 30); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$1")" = healthy ] && return 0
    sleep 1
  done
  docker logs "$1"
  echo "$1 never became healthy" >&2
  return 1
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

echo "== run with a key"
docker run -d --name pullcast-smoke-main -p "$port:3000" \
  -e PULLCAST_SECRET_KEY="$(openssl rand -base64 32)" -e PULLCAST_WEBHOOK_SECRET=dummy \
  -e PULLCAST_PUBLIC_URL="$base" "$image" >/dev/null
wait_healthy pullcast-smoke-main
test "$(docker exec pullcast-smoke-main id -u)" != 0
test "$(code "$base/healthz")" = 200
test "$(code -X POST -H 'x-github-event: ping' -H 'x-github-delivery: ci-1' -d '{}' "$base/webhooks/github")" = 401
test "$(code "$base/setup")" = 403
token=$(docker exec pullcast-smoke-main cat /data/setup-token)
curl -fsS "$base/setup?token=$token" | grep -q 'name="manifest"'

echo "== secure headers"
headers=$(curl -sI "$base/healthz" | tr -d '\r')
grep -qix 'strict-transport-security: max-age=31536000' <<<"$headers"
grep -qix 'x-content-type-options: nosniff' <<<"$headers"
grep -qix 'referrer-policy: no-referrer' <<<"$headers"
grep -qix 'x-frame-options: deny' <<<"$headers"
for path in /admin /admin/nope; do
  curl -sI "$base$path" | tr -d '\r' | grep -qix 'cache-control: no-store'
done

echo "== docker stop with a stalled request exits 0"
exec 3<>"/dev/tcp/127.0.0.1/$port"
printf 'POST /webhooks/github HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n' >&3
sleep 1
start=$(date +%s)
docker stop -t 12 pullcast-smoke-main >/dev/null
exec 3>&-
test "$(docker inspect -f '{{.State.ExitCode}}' pullcast-smoke-main)" = 0
test $(($(date +%s) - start)) -lt 12

echo "== boot without a key, restart keeps it"
docker run -d --name pullcast-smoke-nokey -v pullcast-smoke-data:/data "$image" >/dev/null
wait_healthy pullcast-smoke-nokey
docker logs pullcast-smoke-nokey 2>&1 | grep -q 'generated a new secret key file'
key1=$(docker exec pullcast-smoke-nokey sha256sum /data/secret.key)
docker restart pullcast-smoke-nokey >/dev/null
wait_healthy pullcast-smoke-nokey
test "$(docker exec pullcast-smoke-nokey sha256sum /data/secret.key)" = "$key1"
test "$(docker logs pullcast-smoke-nokey 2>&1 | grep -c 'generated a new secret key file')" = 1

echo "== health check follows HOST"
docker run -d --name pullcast-smoke-hostcheck --hostname pullcast-smoke-host -e HOST=pullcast-smoke-host \
  -e PULLCAST_SECRET_KEY="$(openssl rand -base64 32)" "$image" >/dev/null
wait_healthy pullcast-smoke-hostcheck
if docker exec pullcast-smoke-hostcheck wget -qO /dev/null http://127.0.0.1:3000/healthz 2>/dev/null; then
  echo "pullcast-smoke-hostcheck also answers on loopback; HOST was not honoured" >&2
  exit 1
fi
echo ok
