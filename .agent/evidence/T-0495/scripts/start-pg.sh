#!/bin/bash
# Start the T-0495 PostgreSQL in a private mount namespace with a 64 MB /dev/shm (as Docker's default).
# Needs root (unshare -m, tmpfs mount) and an unprivileged system user pg495 to run the server.
BIN=${1:-/tmp/t495-pg/bin}
SHM=${2:-64m}
exec unshare -m --propagation private bash -c "
mount -t tmpfs -o size=$SHM tmpfs /dev/shm || exit 1
ulimit -c unlimited
cd /tmp/t495-pg/data
exec setpriv --reuid=pg495 --regid=pg495 --clear-groups $BIN/postgres -D /tmp/t495-pg/data -p 55495 \
  -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp/t495-pg/run \
  -c log_line_prefix='%m [%p] ' -c logging_collector=off -c log_checkpoints=on
"
