#!/usr/bin/env bash
#
# Samples battery and thermal state during a recording run.
# See docs/benchmarks/battery-protocol.md for the conditions that make two runs
# comparable — without those fixed, this produces numbers rather than evidence.
#
# Usage: scripts/bench-android.sh <label> [minutes]
set -euo pipefail

LABEL="${1:?usage: bench-android.sh <label> [minutes]}"
MINUTES="${2:-20}"

command -v adb >/dev/null || { echo "adb not found in PATH" >&2; exit 1; }
adb get-state >/dev/null 2>&1 || { echo "no device attached" >&2; exit 1; }

# A run that starts on a charger is not measuring what it thinks it is.
if adb shell dumpsys battery | grep -qE '^  (AC|USB|Wireless) powered: true'; then
  echo "device is charging — unplug it (protocol §Fix all of this)" >&2
  exit 1
fi

OUT="docs/benchmarks/raw/${LABEL}-$(date +%Y%m%d-%H%M%S).tsv"
mkdir -p "$(dirname "$OUT")"

# Reset the accounting so the mAh figure covers this run and nothing before it.
adb shell dumpsys batterystats --reset >/dev/null

printf 'elapsed_s\tlevel_pct\tcurrent_ua\ttemp_dc\tthermal_status\n' | tee "$OUT"

START=$(date +%s)
END=$(( START + MINUTES * 60 ))
while [ "$(date +%s)" -lt "$END" ]; do
  BATTERY=$(adb shell dumpsys battery)
  LEVEL=$(printf '%s' "$BATTERY" | awk '/^  level:/ {print $2}')
  # Tenths of a degree C. The best proxy for skin temperature that does not need
  # a second instrument — it reads low, so use it for differences between runs.
  TEMP=$(printf '%s' "$BATTERY" | awk '/^  temperature:/ {print $2}')
  # Instantaneous draw. Not present on every vendor's kernel; NA is fine, the
  # level delta still carries the result.
  CURRENT=$(adb shell cat /sys/class/power_supply/battery/current_now 2>/dev/null | tr -d '\r' || echo NA)
  THERMAL=$(adb shell dumpsys thermalservice 2>/dev/null \
    | awk -F= '/Thermal Status/ {gsub(/ /,"",$2); print $2; exit}' || echo NA)

  printf '%s\t%s\t%s\t%s\t%s\n' \
    "$(( $(date +%s) - START ))" "${LEVEL:-NA}" "${CURRENT:-NA}" "${TEMP:-NA}" "${THERMAL:-NA}" \
    | tee -a "$OUT"
  sleep 30
done

{
  echo "--- batterystats ---"
  adb shell dumpsys batterystats | grep -iE "loopcam|Estimated power|Camera:|Gps:" || true
} | tee -a "$OUT"

echo "Wrote $OUT"
