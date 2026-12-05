#!/bin/sh
# Bitdrum's data folder, every night, kept for two weeks. It is copied while Bitdrum is paused for
# a moment, so the copy is as if the power had gone at that instant, which SQLite comes back from.
# As root, from cron, for example in /etc/cron.d/bitdrum-backup:
#
#   37 3 * * * root /usr/local/sbin/bitdrum-backup || logger -t bitdrum-backup failed
set -eu
umask 077
compose=${1:-/opt/bitdrum/deploy/docker-compose.yml}
d=/var/backups/bitdrum
mkdir -p "$d"

c=$(docker compose -f "$compose" ps -q bitdrum)
if [ -z "$c" ]; then
  echo "bitdrum is not running" >&2
  exit 1
fi
data=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/data"}}{{.Source}}{{end}}{{end}}' "$c")
f="$d/bitdrum-$(date +%F).tar"

trap 'docker unpause "$c" > /dev/null 2>&1 || true' EXIT INT TERM
docker pause "$c" > /dev/null
tar -C "$data" -cf "$f.part" .
docker unpause "$c" > /dev/null
trap - EXIT INT TERM

gzip -f "$f.part"
tar -tzf "$f.part.gz" > /dev/null
mv "$f.part.gz" "$f.gz"
find "$d" -name 'bitdrum-*.tar.gz' -mtime +14 -delete
