#!/usr/bin/env bash
#
# Compare a committed Fly config against the machine it would deploy to.
#
# `flyctl deploy` reapplies the committed [[vm]] and [http_service] blocks over
# the running machine. It does not merge, and it prints no warning when it
# SHRINKS one. On 2026-09-01 a deploy from a checkout 139 commits behind main
# reapplied that checkout's 1GB/shared-cpu-1x guest over an instance running
# performance/2 CPU/8GB and dropped its health check, taking it from slow to
# unreachable for ~30 minutes. `flyctl status` reported `started` throughout.
#
# Run this BEFORE deploying anything you care about:
#
#   scripts/check_fly_config_drift.sh --app <app> [--config fly.operator.toml]
#
# Exit 0 = no VM, check, or restart-policy drift was found.
# Exit 1 = drift; the declared and running machine policies or shape differ.
# Exit 2 = could not determine (no flyctl, no jq, app unreachable, or unreadable policy). Deliberately
#          distinct from 1: "I could not check" must never read as "it is fine".
#
# This is intentionally NOT wired into CI. CI has no Fly credentials, and a
# check that silently degrades to exit 2 on every run is one nobody reads. The
# repo-side invariants that CAN be checked without credentials — sizing floors,
# a check being present, and its path being /ready — are asserted in
# tests/contract/fly_deploy_config.test.ts and run on every PR.

set -euo pipefail

CONFIG="fly.toml"
APP=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app) APP="${2:-}"; shift 2 ;;
    --config|-c) CONFIG="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$APP" ]]; then
  echo "error: --app is required (this repo's fly.toml deliberately names no app)" >&2
  exit 2
fi

for tool in flyctl jq; do
  command -v "$tool" >/dev/null 2>&1 || { echo "error: $tool not found" >&2; exit 2; }
done

[[ -f "$CONFIG" ]] || { echo "error: no such config: $CONFIG" >&2; exit 2; }

# --- what the file declares -------------------------------------------------
# Read only the [[vm]] block, so a `memory` key elsewhere cannot be mistaken
# for the guest size.
vm_block="$(awk '/^\[\[vm\]\]/{f=1;next} /^\[/{f=0} f' "$CONFIG")"
want_memory="$(grep -oE "memory *= *'[^']*'|memory *= *\"[^\"]*\"" <<<"$vm_block" | head -1 | grep -oE "[0-9]+[a-z]*" || true)"
want_cpus="$(grep -oE 'cpus *= *[0-9]+' <<<"$vm_block" | grep -oE '[0-9]+' | head -1 || true)"
want_kind="$(grep -oE "cpu_kind *= *'[^']*'|cpu_kind *= *\"[^\"]*\"" <<<"$vm_block" | head -1 | sed -E "s/.*[=] *['\"]([^'\"]*)['\"].*/\1/" || true)"
want_checks="$(grep -c '^\s*\[\[http_service\.checks\]\]' "$CONFIG" || true)"
# One line per [[restart]] block: "<groups>\t<policy>". <groups> is a comma
# list from `processes = [...]`, `*` when the block names no processes, or `!`
# when the processes value does not close on its own line. Commented lines are
# skipped, so `# policy = 'no'` inside a block is never read as the policy.
restart_decls="$(awk '
  function quoted(line,   out, rest) {
    out = ""; rest = line
    while (match(rest, /'"'"'[^'"'"']*'"'"'|"[^"]*"/)) {
      out = out (out == "" ? "" : ",") substr(rest, RSTART + 1, RLENGTH - 2)
      rest = substr(rest, RSTART + RLENGTH)
    }
    return out
  }
  function flush() { if (inb) print procs "\t" pol }
  /^[[:space:]]*#/ { next }
  /^[[:space:]]*\[/ {
    flush()
    inb = ($0 ~ /^[[:space:]]*\[\[restart\]\][[:space:]]*(#.*)?$/)
    procs = "*"; pol = ""; seen = 0
    next
  }
  inb && /^[[:space:]]*policy[[:space:]]*=/ {
    sub(/#.*/, ""); pol = (seen++ ? "" : quoted($0))
  }
  inb && /^[[:space:]]*processes[[:space:]]*=/ {
    sub(/#.*/, ""); procs = ($0 ~ /\]/ ? quoted($0) : "!")
  }
  END { flush() }
' "$CONFIG")"

policy_rank() {
  case "$1" in
    always) echo 3 ;;
    on-failure|on-fail) echo 2 ;;
    no|never|off) echo 1 ;;
    *) return 2 ;;
  esac
}

if [[ -z "$restart_decls" ]]; then
  echo "error: $CONFIG declares no [[restart]] policy" >&2
  exit 2
fi
decl_count="$(grep -c '' <<<"$restart_decls")"
declared_groups=""
while IFS=$'\t' read -r groups policy; do
  if ! policy_rank "$policy" >/dev/null; then
    echo "error: unreadable restart policy in $CONFIG" >&2
    exit 2
  fi
  if [[ -z "$groups" || "$groups" == "!" ]]; then
    echo "error: unreadable processes list on a [[restart]] block in $CONFIG" >&2
    exit 2
  fi
  # Several blocks are only comparable when each names the process groups it
  # governs; otherwise which machine a block applies to is a guess.
  if [[ "$decl_count" -gt 1 && "$groups" == "*" ]]; then
    echo "error: $CONFIG has $decl_count [[restart]] blocks and one names no processes; cannot map it to machines" >&2
    exit 2
  fi
  IFS=',' read -r -a group_list <<<"$groups"
  for g in "${group_list[@]}"; do
    if [[ ",$declared_groups," == *",$g,"* ]]; then
      echo "error: process group $g has more than one [[restart]] block in $CONFIG" >&2
      exit 2
    fi
    declared_groups="${declared_groups:+$declared_groups,}$g"
  done
done <<<"$restart_decls"

# Print the declared policy for a machine's process group, or fail.
declared_policy_for() {
  local group="$1" groups policy
  while IFS=$'\t' read -r groups policy; do
    if [[ "$groups" == "*" || ( -n "$group" && ",$groups," == *",$group,"* ) ]]; then
      echo "$policy"
      return 0
    fi
  done <<<"$restart_decls"
  return 1
}

# Normalize '8gb' / '8192' to megabytes so the comparison is apples to apples.
to_mb() {
  local raw="${1:-}" n
  n="$(grep -oE '^[0-9]+' <<<"$raw" || echo 0)"
  [[ "$raw" == *gb ]] && echo $(( n * 1024 )) || echo "$n"
}
want_mb="$(to_mb "$want_memory")"

# --- what is actually running ----------------------------------------------
if ! machines="$(flyctl machine list --app "$APP" --json 2>/dev/null)"; then
  echo "error: could not read machines for $APP (not logged in, or no such app)" >&2
  exit 2
fi

if ! count="$(jq 'length' <<<"$machines")" || ! [[ "$count" =~ ^[0-9]+$ ]]; then
  echo "error: unreadable machine list for $APP" >&2
  exit 2
fi
if [[ "$count" == "0" ]]; then
  echo "error: $APP has no machines to compare against" >&2
  exit 2
fi

if ! machine_rows="$(jq -r '.[] | [
    .id,
    (.config.guest.memory_mb // 0),
    (.config.guest.cpus // 0),
    (.config.guest.cpu_kind // "unknown"),
    ((.config.checks // {}) | length),
    (.config.restart.policy // "on-failure"),
    (.config.metadata.fly_process_group | tojson)
  ] | @tsv' <<<"$machines")" || [[ -z "$machine_rows" ]]; then
  echo "error: unreadable machine details for $APP" >&2
  exit 2
fi

# A machine's process group, from the JSON-encoded value: a string, or empty
# when the machine records none. Anything else is unreadable.
group_of() {
  case "$1" in
    null) echo "" ;;
    \"*\") local g="${1#\"}"; echo "${g%\"}" ;;
    *) return 1 ;;
  esac
}

# Map every machine to its declared block BEFORE comparing anything, so an
# unmappable machine or block is reported as unknown rather than after a
# partial drift report.
matched_groups=""
while read -r id _ _ _ _ _ got_group_json; do
  if ! got_group="$(group_of "$got_group_json")"; then
    echo "error: unreadable process group on machine $id" >&2
    exit 2
  fi
  if ! declared_policy_for "$got_group" >/dev/null; then
    echo "error: no [[restart]] block in $CONFIG maps to machine $id (process group: ${got_group:-none})" >&2
    exit 2
  fi
  matched_groups="$matched_groups,$got_group"
done <<<"$machine_rows"
if [[ "$restart_decls" != "*"$'\t'* ]]; then
  IFS=',' read -r -a group_list <<<"$declared_groups"
  for g in "${group_list[@]}"; do
    if [[ "$matched_groups," != *",$g,"* ]]; then
      echo "error: the [[restart]] block for process group $g in $CONFIG maps to no running machine" >&2
      exit 2
    fi
  done
fi

drift=0
while read -r id got_mb got_cpus got_kind got_checks got_policy got_group_json; do
  got_group="$(group_of "$got_group_json")"
  want_policy="$(declared_policy_for "$got_group")"
  want_rank="$(policy_rank "$want_policy")"
  echo "machine $id${got_group:+ [$got_group]}: ${got_mb}MB / ${got_cpus} x ${got_kind} / ${got_checks} check(s) / restart=${got_policy}"

  if ! got_rank="$(policy_rank "$got_policy")"; then
    echo "error: unreadable restart policy on machine $id" >&2
    exit 2
  fi
  if [[ "$got_rank" -lt "$want_rank" ]]; then
    echo "  DRIFT: running restart policy ${got_policy} is WEAKER than ${want_policy} declared in $CONFIG" >&2
    drift=1
  elif [[ "$got_rank" -gt "$want_rank" ]]; then
    echo "  DRIFT: deploying $CONFIG would WEAKEN restart policy ${got_policy} -> ${want_policy}" >&2
    drift=1
  fi

  if [[ "$want_mb" != "0" && "$got_mb" -gt "$want_mb" ]]; then
    echo "  DRIFT: deploying $CONFIG would SHRINK memory ${got_mb}MB -> ${want_mb}MB" >&2
    drift=1
  elif [[ "$want_mb" != "0" && "$got_mb" -lt "$want_mb" ]]; then
    echo "  note: deploy would GROW memory ${got_mb}MB -> ${want_mb}MB"
  fi

  if [[ -n "$want_cpus" && "$got_cpus" -gt "$want_cpus" ]]; then
    echo "  DRIFT: deploying $CONFIG would REDUCE cpus ${got_cpus} -> ${want_cpus}" >&2
    drift=1
  fi

  # performance -> shared is a downgrade even at identical core counts.
  if [[ -n "$want_kind" && "$got_kind" == "performance" && "$want_kind" != "performance" ]]; then
    echo "  DRIFT: deploying $CONFIG would downgrade cpu_kind ${got_kind} -> ${want_kind}" >&2
    drift=1
  fi

  # The half that made the outage invisible: losing the check means Fly can no
  # longer tell a serving machine from a wedged one.
  if [[ "$got_checks" -gt 0 && "$want_checks" -eq 0 ]]; then
    echo "  DRIFT: deploying $CONFIG would REMOVE all ${got_checks} health check(s)" >&2
    drift=1
  fi
  if [[ "$got_checks" -eq 0 ]]; then
    echo "  WARNING: this machine currently has NO health checks" >&2
  fi
done <<<"$machine_rows"

if [[ "$drift" -ne 0 ]]; then
  cat >&2 <<EOF

Deploying $CONFIG to $APP would change the running machine's shape or restart policy.
Either update $CONFIG to match what the machine should run, or deploy from the
config that describes this instance. Do not deploy over this.
EOF
  exit 1
fi

echo "OK: $CONFIG matches the running shape and restart policy of $APP"
