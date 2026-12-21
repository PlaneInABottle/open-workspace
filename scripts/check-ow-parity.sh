#!/bin/bash
# Byte-identical gate for the `ow` CLI migration: replays deterministic cases
# against two binaries and diffs. Any difference → unified diff + exit 1.
# Usage: scripts/check-ow-parity.sh [<old-ow> <new-ow>]
# No args: old = scripts/build-ow-baseline.sh (pinned pre-coverage/warnings commit,
# built offline from git history), new = cli/ow (run `pnpm ow:build` first).
# (`doctor` is compared by envelope keys + exit code only — ages/sizes vary.)
# Observer-only: supervision was retired (compose owns runtime), so the
# gate replays `--help` (structural: additions allowed, removals/rewrites fail),
# `sessions --json` (byte-compared) and `doctor --json` (keys + exit only).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ $# -eq 0 ]; then
  OLD="$("$ROOT/scripts/build-ow-baseline.sh")" || { echo "baseline build failed"; exit 2; }
  NEW="$ROOT/cli/ow"
else
  OLD="${1:?usage: check-ow-parity.sh [<old-ow> <new-ow>]}"
  NEW="${2:?usage: check-ow-parity.sh [<old-ow> <new-ow>]}"
fi
FIX="$ROOT/cli/parity-fixtures"
OUT="/tmp/ow-parity-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"
echo "parity outputs: $OUT"
fail=0

# Window normalization: additive `"window":null` is asserted on the new
# binary, stripped on both sides so the diff still guards every byte. The
# additive `coverage` object and `warnings` array follow the same rule.
strip_window() {
  sed -e 's/,"window":null//' -e 's/"window":null,//'
}

# Additive `coverage` object ({firstTimestamp,lastTimestamp,pruned}) is asserted
# on the new binary, stripped on both sides; the rest stays byte-compared.
strip_coverage() {
  sed -e 's/,"coverage":{[^}]*}//'
}

# Additive `warnings` array is asserted on the new binary and stripped on the
# new side only (the pinned baseline predates the unreadable-store report).
strip_warnings() {
  sed -e 's/,"warnings":\[\]//'
}

# Additive root schema:1 plus per-session session_v2 summary keys
# (parentId/forkSessionId/title/directory/idleOutcome/cost/costReported/
# tokens) and lifecycle timestamps (createdAt/updatedAt/lastIdleAt/lastBusyAt)
# are asserted present on the new side, then stripped by a JSON
# walk (key order preserved; compact separators match JSON.stringify for
# the fixture bytes) so every remaining byte stays byte-compared.
strip_session_summary() {
  python3 -c '
import json, sys
raw = sys.stdin.read()
d = json.loads(raw)
if d.get("schema") != 1:
    sys.exit("schema key missing on new")
del d["schema"]
want = {"parentId", "forkSessionId", "title", "directory", "idleOutcome", "cost", "costReported", "tokens", "createdAt", "updatedAt", "lastIdleAt", "lastBusyAt"}
for s in d.get("sessions", []):
    missing = want - set(s)
    if missing:
        sys.exit("session summary keys missing: " + str(sorted(missing)))
    for k in want:
        del s[k]
sys.stdout.write(json.dumps(d, separators=(",", ":"), ensure_ascii=False) + "\n")
'
}

run_case_window_json() {
  local name="$1"
  shift
  "$OLD" "$@" >"$OUT/$name.old.out" 2>"$OUT/$name.old.err"
  local old_code=$?
  "$NEW" "$@" >"$OUT/$name.new.out" 2>"$OUT/$name.new.err"
  local new_code=$?
  echo "$old_code" >"$OUT/$name.old.code"
  echo "$new_code" >"$OUT/$name.new.code"
  if ! grep -qF '"window":null' "$OUT/$name.new.out"; then
    echo "PARITY FAIL(window key missing on new): $name"
    fail=1
  fi
  if ! grep -qF '"coverage":{"firstTimestamp"' "$OUT/$name.new.out"; then
    echo "PARITY FAIL(coverage key missing on new): $name"
    fail=1
  fi
  if ! grep -qF '"warnings":[]' "$OUT/$name.new.out"; then
    echo "PARITY FAIL(warnings key missing on new): $name"
    fail=1
  fi
  if ! strip_session_summary <"$OUT/$name.new.out" >"$OUT/$name.new.summary-stripped"; then
    echo "PARITY FAIL(session summary/schema keys missing on new): $name"
    fail=1
  fi
  strip_warnings <"$OUT/$name.new.summary-stripped" | strip_coverage | strip_window >"$OUT/$name.new.stripped"
  strip_window <"$OUT/$name.old.out" >"$OUT/$name.old.stripped"
  if ! diff -u "$OUT/$name.old.stripped" "$OUT/$name.new.stripped"; then
    echo "PARITY FAIL(stdout): $name"
    fail=1
  fi
  if ! diff -u "$OUT/$name.old.err" "$OUT/$name.new.err"; then
    echo "PARITY FAIL(stderr): $name"
    fail=1
  fi
  if [ "$old_code" != "$new_code" ]; then
    echo "PARITY FAIL(exit $old_code vs $new_code): $name"
    fail=1
  fi
}

# Help: structural comparison, not byte-identical. Two derived enumerations
# legitimately grow (the --since reader list and the --json verb list) and are
# normalized away, exactly like doctor wall-clock fields; every other help byte
# is compared, both binaries must exit 0, the fixed invariants must hold, and no
# baseline command name or enumerated reader/verb may disappear.
"$OLD" --help >"$OUT/help.old.out" 2>"$OUT/help.old.err"
old_code=$?
"$NEW" --help >"$OUT/help.new.out" 2>"$OUT/help.new.err"
new_code=$?
if [ "$old_code" != "$new_code" ] || [ "$new_code" != "0" ]; then
  echo "PARITY FAIL(help exit $old_code vs $new_code, want 0/0)"
  fail=1
fi
normalize_help() {
  sed -e 's/^  --since  window: .*/  --since  window: <normalized>/' \
      -e 's/^  --json  machine output (English keys): .*/  --json  machine output (English keys): <normalized>/' "$1"
}
# Additions are the expected shape of a newer help; a REMOVED or REWRITTEN
# baseline line is the regression signal (a dropped verb, changed flag text).
if ! diff -u <(normalize_help "$OUT/help.old.out") <(normalize_help "$OUT/help.new.out") >"$OUT/help.diff"; then
  if grep -q '^-[^-]' "$OUT/help.diff"; then
    echo "PARITY FAIL(help: baseline line removed or rewritten)"
    grep '^-[^-]' "$OUT/help.diff" | sed 's/^/  /'
    fail=1
  fi
fi
for invariant in "usage: ow <command> [session] [options]" "general: --db <path> --log <path> --json --help --version" "exit: 0 ok, 1 structural error, 2 usage error"; do
  if ! grep -qxF "$invariant" "$OUT/help.new.out"; then
    echo "PARITY FAIL(help invariant missing): $invariant"
    fail=1
  fi
done
# Positive controls: no documented verb may disappear, and every reader/verb in
# the baseline enumerations must still be listed.
for verb in $(sed -n '/^commands:/,/^$/p' "$OUT/help.old.out" | sed -n 's/^  \([a-z][a-z-]*\).*/\1/p'); do
  if ! grep -qE "^  $verb( |$)" "$OUT/help.new.out"; then
    echo "PARITY FAIL(verb dropped from help): $verb"
    fail=1
  fi
done
for name in $(grep '^  --since  ' "$OUT/help.old.out" | sed 's/.*(\(.*\))$/\1/' | tr '/' ' ') $(grep '^  --json  machine output' "$OUT/help.old.out" | sed 's/.*: //' | tr '/' ' '); do
  if ! grep -E '^(  --since  |  --json  machine output)' "$OUT/help.new.out" | grep -qw -- "$name"; then
    echo "PARITY FAIL(help enumeration dropped): $name"
    fail=1
  fi
done
run_case_window_json sessions sessions --json --log "$FIX/shell-events.jsonl"

# doctor: envelope keys + exit code only (wall-clock fields vary by construction).
# Use a fresh, hermetic fixture so live log size and observer caps cannot make the
# baseline and current binaries disagree on exit status.
DOCTOR_LOG="$OUT/doctor-log.jsonl"
DOCTOR_DB="$OUT/doctor.db"
python3 - "$DOCTOR_LOG" "$DOCTOR_DB" <<'EOF'
import json, sqlite3, sys, time
stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
with open(sys.argv[1], "w") as log:
    log.write(json.dumps({
        "timestamp": stamp, "sessionID": "ses_parity", "command": "true",
        "workdir": "/tmp/ow-parity", "outcome": "success", "exitCode": 0, "durationMs": 1,
    }) + "\n")
    log.write(json.dumps({
        "timestamp": stamp, "sessionID": "ses_parity", "kind": "file-edit",
        "tool": "edit", "path": "parity.ts", "workdir": "/tmp/ow-parity",
        "outcome": "completed", "durationMs": 1,
    }) + "\n")
db = sqlite3.connect(sys.argv[2])
db.execute("CREATE TABLE session_message (id TEXT PRIMARY KEY)")
db.execute("CREATE TABLE session_v2 (id TEXT PRIMARY KEY)")
db.commit()
db.close()
EOF
"$OLD" doctor --json --log "$DOCTOR_LOG" --db "$DOCTOR_DB" >"$OUT/doctor.old.out" 2>"$OUT/doctor.old.err"
old_code=$?
"$NEW" doctor --json --log "$DOCTOR_LOG" --db "$DOCTOR_DB" >"$OUT/doctor.new.out" 2>"$OUT/doctor.new.err"
new_code=$?
python3 - "$OUT" <<'EOF'
import json, sys
out = sys.argv[1]
def keys(path):
    try:
        d = json.load(open(path))
    except Exception:
        return ["<unparseable>"]
    names = sorted(c.get("name", "?") for c in d.get("checks", []))
    sub = sorted({k for c in d.get("checks", []) for k in c.keys()})
    return [f"top={sorted(k for k in d.keys() if k != 'identity')}", f"names={names}", f"checkkeys={sub}"]
def ident(path):
    try:
        d = json.load(open(path))
    except Exception:
        return ["<unparseable>"]
    i = d.get("identity")
    if i is None:
        return ["identity=<absent>"]
    inst = i.get("installed")
    return [
        "identity=present",
        f"installed={sorted(inst.keys()) if isinstance(inst, dict) else None}",
    ]
open(f"{out}/doctor.old.keys", "w").write("\n".join(keys(f"{out}/doctor.old.out")) + "\n")
open(f"{out}/doctor.new.keys", "w").write("\n".join(keys(f"{out}/doctor.new.out")) + "\n")
open(f"{out}/doctor.old.ident", "w").write("\n".join(ident(f"{out}/doctor.old.out")) + "\n")
open(f"{out}/doctor.new.ident", "w").write("\n".join(ident(f"{out}/doctor.new.out")) + "\n")
EOF
if ! diff -u "$OUT/doctor.old.keys" "$OUT/doctor.new.keys"; then
  echo "PARITY FAIL(keys): doctor"
  fail=1
fi
# `identity.installed` is `{sha8,dirty,time,binary8}` or null (no sidecar).
# Pre-sidecar baselines emit null too, so both sides are allowed here.
if ! grep -qxF "identity=present" "$OUT/doctor.new.ident"; then
  echo "PARITY FAIL(identity keys): identity=present"
  fail=1
fi
if ! grep -qxE "installed=(None|\['binary8', 'dirty', 'sha8', 'time'\])" "$OUT/doctor.new.ident"; then
  echo "PARITY FAIL(identity keys): installed shape"
  fail=1
fi
if [ "$old_code" != "0" ] || [ "$new_code" != "0" ]; then
  echo "PARITY FAIL(doctor exit $old_code vs $new_code, want 0/0)"
  fail=1
fi

# `version` identity differs by construction (sidecar added after the pin), so
# it is compared on the exit code only; the JSON envelope keys are checked
# against the observer shape. Build identity itself is not parity-compared.
"$OLD" version --json </dev/null >"$OUT/version.old.out" 2>/dev/null
old_vcode=$?
"$NEW" version --json </dev/null >"$OUT/version.new.out" 2>/dev/null
new_vcode=$?
if [ "$old_vcode" != "$new_vcode" ]; then
  echo "PARITY FAIL(exit $old_vcode vs $new_vcode): version --json"
  fail=1
fi
if [ "$new_vcode" != "0" ]; then
  echo "PARITY FAIL(version --json exit $new_vcode, want 0)"
  fail=1
fi
for key in '"version":' '"sha":' '"time":' '"dirty":' '"sidecar":'; do
  if ! grep -qF "$key" "$OUT/version.new.out"; then
    echo "PARITY FAIL(version --json missing key $key)"
    fail=1
  fi
done

# Retired supervision verbs are not in COMMANDS, so the new binary refuses
# them as a usage error: exit 2 with the command help on stdout and an empty
# stderr (cli.ts treats an unknown first word as "no command"). The baseline
# is not compared for these: it still runs them, so a byte-compare would test
# removed behavior, not parity.
for verb in up restart down reconcile ps logs init render where; do
  "$NEW" "$verb" </dev/null >"$OUT/retired-$verb.out" 2>"$OUT/retired-$verb.err"
  code=$?
  if [ "$code" != "2" ]; then
    echo "PARITY FAIL(retired verb exit $code, want 2): $verb"
    fail=1
  fi
  if ! grep -qF "usage: ow <command>" "$OUT/retired-$verb.out"; then
    echo "PARITY FAIL(retired verb: no usage on stdout): $verb"
    fail=1
  fi
  if [ -s "$OUT/retired-$verb.err" ]; then
    echo "PARITY FAIL(retired verb wrote stderr): $verb"
    fail=1
  fi
done

if [ "$fail" = 0 ]; then
  echo "parity OK"
fi
exit "$fail"
