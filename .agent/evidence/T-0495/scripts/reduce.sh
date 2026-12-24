#!/bin/bash
# T-0495 reduction: fresh cluster of the given PostgreSQL, /dev/shm limited to $SHM in a private
# mount namespace, one session running CREATE TABLE + INSERT per table; report ENOSPC, crashes, cores.
# The SQL file holds 60,000 lines "CREATE TABLE tN (id int); INSERT INTO tN VALUES (1);" (N = 1..60000).
# Needs root (unshare -m, tmpfs mount) and an unprivileged system user pg495 to run the server.
# Usage: reduce.sh <label> <bindir> [shm] [sqlfile]
set -u
L=$1; BIN=$2; SHM=${3:-8m}; SQL=${4:-${T495_OUT:-/tmp/t495-out}/create-insert-60k.sql}
OUT=${T495_OUT:-/tmp/t495-out}/reduce-$L; mkdir -p $OUT
D=/tmp/t495-pg/d-$L; rm -rf $D; mkdir -p $D; chown pg495:pg495 $D
setpriv --reuid=pg495 --regid=pg495 --clear-groups $BIN/initdb -D $D -U postgres --auth=trust -E UTF8 > $OUT/initdb.log 2>&1 || { echo initdb failed; exit 1; }
unshare -m --propagation private bash -c "
mount -t tmpfs -o size=$SHM tmpfs /dev/shm || exit 1
ulimit -c unlimited; cd $D
exec setpriv --reuid=pg495 --regid=pg495 --clear-groups $BIN/postgres -D $D -p 55495 \
  -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp/t495-pg/run -c log_line_prefix='%m [%p] %b ' ${EXTRA:-}
" > $OUT/server.log 2>&1 &
for i in $(seq 1 30); do pg_isready -q -h 127.0.0.1 -p 55495 && break; sleep 1; done
psql -h 127.0.0.1 -p 55495 -U postgres -Atc 'select version()' > $OUT/version.txt
psql -h 127.0.0.1 -p 55495 -U postgres -qc 'create database r'
start=$(date +%s)
timeout 1500 psql -h 127.0.0.1 -p 55495 -U postgres -d r -q -f $SQL > $OUT/psql.txt 2>&1; echo "psql exit $? after $(( $(date +%s) - start )) s" >> $OUT/summary.txt
sleep 2
echo "ENOSPC errors: $(grep -c 'could not resize shared memory' $OUT/server.log)" >> $OUT/summary.txt
grep -E 'terminated by signal|PANIC' $OUT/server.log >> $OUT/summary.txt
setpriv --reuid=pg495 --regid=pg495 --clear-groups $BIN/pg_ctl -D $D stop -m immediate > /dev/null 2>&1
sleep 2
for c in $D/core*; do [ -f "$c" ] || continue; gdb -batch -ex bt $BIN/postgres $c 2>/dev/null | grep -E '^#|Core was generated' > $OUT/bt-$(basename $c).txt; done
cat $OUT/version.txt $OUT/summary.txt; ls $OUT
rm -rf $D
