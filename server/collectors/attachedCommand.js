const quote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";

// Control traffic can stall during a build without the SSH session being lost.
export const ATTACHED_LEASE_SECONDS = 30;

/**
 * A Linux attached command owns its own process group and a stdin lease. Closing
 * SSH alone is insufficient: sshd can leave a launcher/rsync alive. The lease
 * kills only this attached group, never a service that has already detached.
 * Like llmlaunch's guard, start ticks protect against PID reuse.
 */
export function attachedCommand(command) {
  return `bash -c ${quote(`
pstart() { sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f20; }
P=; PST=
own_group() {
  [ -n "$P" ] || return 1
  if [ -d "/proc/$P" ]; then
    [ -n "$PST" ] && [ "$(pstart "$P")" = "$PST" ] || return 1
  fi
  kill -0 -- "-$P" 2>/dev/null
}
cancel() {
  trap '' HUP INT TERM
  if own_group; then
    kill -TERM -- "-$P" 2>/dev/null
    sleep 1
    own_group && kill -KILL -- "-$P" 2>/dev/null
  fi
  [ -z "$P" ] || wait "$P" 2>/dev/null
  printf 'Remote command stopped: %s\\n' "$1" >&2
  exit 130
}
read_lease() {
  local status=0
  IFS= read -r -t ${ATTACHED_LEASE_SECONDS} LEASE || status=$?
  [ "$status" -ne 0 ] || return 0
  # The command may have exited while read was waiting. Preserve its result.
  if [ -n "$P" ] && ! own_group; then return 1; fi
  if [ "$status" -gt 128 ]; then
    cancel 'no SSH control heartbeat for ${ATTACHED_LEASE_SECONDS} seconds'
  fi
  cancel 'SSH control stream closed'
}
trap 'cancel "SSH lease supervisor received a signal"' HUP INT TERM
# No initial lease means cancellation happened before the remote launch.
read_lease
setsid bash -c ${quote(command)} < /dev/null &
P=$!; PST=$(pstart "$P")
while kill -0 "$P" 2>/dev/null; do
  read_lease || break
done
wait "$P"
`)}`;
}
