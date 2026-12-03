#!/bin/sh
# Measures the terminal runtime on macOS with 0, 1, 5 and 10 shell sessions, with 10 sessions
# printing steadily, and after all 10 are stopped. It starts its own runtime and opens the sessions
# through the runtime's `send` command, so no app window is needed. Each session is the default
# shell, the way a shell tab runs it; no app, web view or agent CLI is measured.
# docs/memory-benchmark.md describes the procedure and the results.
#
# Usage: scripts/measure-sessions-macos.sh RUNTIME_BINARY OUTPUT_DIRECTORY [RUNS]
#
# RUNTIME_BINARY is a release build of brachio-runtime. Each scenario writes one CSV per run from
# scripts/measure-memory-macos.sh, and summary.csv holds the median of the run medians, the range of
# the run medians and the highest sample, for footprint and RSS in MiB. load.txt records the load
# average at the start of each capture. SAMPLES (default 60) and WARMUP seconds (default 30) can be
# set in the environment.
set -eu

if [ $# -lt 2 ]; then
  echo "usage: $0 RUNTIME_BINARY OUTPUT_DIRECTORY [RUNS]" >&2
  exit 2
fi
runtime=$1
out=$2
runs=${3:-3}
samples=${SAMPLES:-60}
warmup=${WARMUP:-30}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"
work=$(mktemp -d)
mkdir "$work/home" "$work/cwd"
runtime_pid=""

cleanup() {
  [ -z "$runtime_pid" ] || kill "$runtime_pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT INT TERM

# 256 lines of 255 characters about every 50 ms, long enough to cover a capture.
cat >"$work/print.sh" <<'EOF'
line=$(printf '%255s' | tr ' ' x)
end=$(($(date +%s) + 150))
while [ "$(date +%s)" -lt "$end" ]; do
  yes "$line" | head -n 256
  sleep 0.05
done
EOF

send() {
  "$runtime" --pipe "$pipe" send "$@" >/dev/null
}

start_runtime() {
  pipe="brachio-bench-$$-$1"
  HOME="$work/home" SHELL=/bin/zsh "$runtime" --pipe "$pipe" --state-dir "$work/state-$1" serve \
    >/dev/null 2>&1 &
  runtime_pid=$!
  until "$runtime" --pipe "$pipe" send hello >/dev/null 2>&1; do sleep 0.1; done
}

stop_runtime() {
  kill "$runtime_pid"
  wait "$runtime_pid" 2>/dev/null || true
  runtime_pid=""
}

open_sessions() {
  i=0
  while [ "$i" -lt "$1" ]; do
    send ensure "s$i" "$work/cwd"
    i=$((i + 1))
  done
}

each_session() {
  i=0
  while [ "$i" -lt "$1" ]; do
    "$2" "s$i"
    i=$((i + 1))
  done
}

start_print() {
  send write "$1" "$(printf 'sh %s\r' "$work/print.sh")"
}

stop_session() {
  send stop "$1"
}

capture() {
  echo "$1 run $run: load $(sysctl -n vm.loadavg)" >>"$out/load.txt"
  "$here/measure-memory-macos.sh" - "$samples" 1 "$runtime_pid" >"$out/$1-run$run.csv"
}

run=1
while [ "$run" -le "$runs" ]; do
  for count in 0 1 5; do
    start_runtime "$run-$count"
    open_sessions "$count"
    sleep "$warmup"
    capture "sessions-$count"
    stop_runtime
  done
  start_runtime "$run-10"
  open_sessions 10
  sleep "$warmup"
  capture sessions-10
  each_session 10 start_print
  sleep 2
  capture high-output-10
  each_session 10 stop_session
  sleep "$warmup"
  capture all-stopped
  stop_runtime
  run=$((run + 1))
done

# The last lines of each CSV are the per-run median and peak that measure-memory-macos.sh prints.
echo "scenario,footprint_median,footprint_run_min,footprint_run_max,footprint_peak,rss_median,rss_run_min,rss_run_max,rss_peak" \
  >"$out/summary.csv"
for scenario in sessions-0 sessions-1 sessions-5 sessions-10 high-output-10 all-stopped; do
  for metric in total_footprint total_rss; do
    cat "$out/$scenario"-run*.csv | awk -v m="$metric:" '$1 == m { gsub(",", ""); print $3, $6 }'
  done | awk -v s="$scenario" -v r="$runs" '
    function median(a, n,   i, j, x) {
      for (i = 2; i <= n; i++) { x = a[i]; j = i - 1; while (j > 0 && a[j] > x) { a[j + 1] = a[j]; j-- } a[j + 1] = x }
      return n % 2 ? a[(n + 1) / 2] : (a[n / 2] + a[n / 2 + 1]) / 2
    }
    {
      k = NR <= r ? 1 : 2; n = NR <= r ? NR : NR - r
      med[k, n] = $1; if ($2 > peak[k]) peak[k] = $2
    }
    END {
      line = s
      for (k = 1; k <= 2; k++) {
        lo = hi = med[k, 1]
        for (n = 1; n <= r; n++) { v[n] = med[k, n]; if (v[n] < lo) lo = v[n]; if (v[n] > hi) hi = v[n] }
        line = line sprintf(",%.1f,%.1f,%.1f,%.1f", median(v, r), lo, hi, peak[k])
      }
      print line
    }' >>"$out/summary.csv"
done
cat "$out/summary.csv"
