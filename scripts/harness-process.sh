# Record the process birth identity so cleanup can recognize a reused PID.
harness_process_identity() {
  local pid="$1" stat state started
  if [[ -r "/proc/$pid/stat" ]]; then
    local fields
    IFS= read -r stat < "/proc/$pid/stat" || return 1
    # The parenthesized command can contain spaces. Remaining fields start at 3.
    read -r -a fields < <(printf '%s\n' "${stat##*) }")
    [[ "${fields[0]:-Z}" != "Z" && -n "${fields[19]:-}" ]] || return 1
    printf 'linux:%s\n' "${fields[19]}"
  else
    stat="$(ps -p "$pid" -o stat= -o lstart= 2>/dev/null)" || return 1
    read -r state started < <(printf '%s\n' "$stat")
    [[ "$state" != Z* && -n "$started" ]] || return 1
    printf 'ps:%s\n' "$started"
  fi
}
