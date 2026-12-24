#!/bin/bash
# T-0495: the harness workload (create database + bootstrap + all migrations, 4 at a time) against a
# Needs root (unshare -m, tmpfs mount) and an unprivileged system user pg495 to run the server.
# fresh cluster with /dev/shm limited to $SHM. Usage: stress.sh <label> <bindir> <shm> <n> [drop=0|1]
set -u
L=$1; BIN=$2; SHM=$3; N=$4; DROP=${5:-0}
OUT=${T495_OUT:-/tmp/t495-out}/stress-$L; mkdir -p $OUT
D=/tmp/t495-pg/s-$L; rm -rf $D; mkdir -p $D; chown pg495:pg495 $D
setpriv --reuid=pg495 --regid=pg495 --clear-groups $BIN/initdb -D $D -U postgres --auth=trust -E UTF8 > $OUT/initdb.log 2>&1 || { echo initdb failed; exit 1; }
unshare -m --propagation private bash -c "
mount -t tmpfs -o size=$SHM tmpfs /dev/shm || exit 1
ulimit -c unlimited; cd $D
exec setpriv --reuid=pg495 --regid=pg495 --clear-groups $BIN/postgres -D $D -p 55495 \
  -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp/t495-pg/run -c log_line_prefix='%m [%p] %b ' -c log_checkpoints=on
" > $OUT/server.log 2>&1 &
for i in $(seq 1 30); do pg_isready -q -h 127.0.0.1 -p 55495 -U postgres && break; sleep 1; done
PM=$(head -1 $D/postmaster.pid)
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
LF_T495_PM=$PM LF_T495_N=$N LF_T495_PAR=4 LF_T495_DROP=$DROP timeout 3000 node --experimental-strip-types .agent/evidence/T-0495/scripts/t495-stress.ts > $OUT/driver.txt 2>&1
echo "driver exit $?" > $OUT/summary.txt
echo "ENOSPC errors: $(grep -c 'could not resize shared memory' $OUT/server.log)" >> $OUT/summary.txt
grep -E 'terminated by signal|PANIC' $OUT/server.log >> $OUT/summary.txt
grep -E '^(db [0-9]*0 done|finished)' $OUT/driver.txt | tail -3 >> $OUT/summary.txt
setpriv --reuid=pg495 --regid=pg495 --clear-groups $BIN/pg_ctl -D $D stop -m immediate > /dev/null 2>&1; sleep 2
for c in $D/core*; do [ -f "$c" ] || continue; gdb -batch -ex bt $BIN/postgres $c 2>/dev/null | grep -E '^#|Core was generated' > $OUT/bt-$(basename $c).txt; done
cat $OUT/summary.txt
rm -rf $D &
