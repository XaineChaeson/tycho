# The updater keeps both inodes in a private directory beside the AppImage. This
# monitor outlives the original instance and checks that the new UI finished setup.
target=$1
stage=$2
old_pid=$3
ticks=$4
TYCHO_DESKTOP_UPDATE_WAIT_PID=$old_pid TYCHO_DESKTOP_UPDATED_FROM=$5 \
  TYCHO_DESKTOP_HEALTH_FILE="$stage/ready" "$target" &
child=$!
while [ "$ticks" -gt 0 ] && kill -0 "$child" 2>/dev/null; do
  if [ -f "$stage/ready" ]; then
    rm -f -- "$stage/previous" "$stage/installed" "$stage/ready"
    rmdir -- "$stage"
    exit 0
  fi
  sleep 0.1
  ticks=$((ticks - 1))
done
# Never replace a later installation. Keep recovery material if ownership changed.
[ "$target" -ef "$stage/installed" ] || exit 1
kill -KILL "$child" 2>/dev/null || :
wait "$child" 2>/dev/null || :
mv -f -- "$stage/previous" "$target" || exit 1
rm -f -- "$stage/installed" "$stage/ready"
rmdir -- "$stage"
TYCHO_DESKTOP_UPDATE_WAIT_PID=$old_pid exec "$target"
