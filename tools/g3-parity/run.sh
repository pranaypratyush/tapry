#!/usr/bin/env bash
set -euo pipefail
: "${JOB:?Set JOB to a new empty private directory}" "${FFMPEG_PATH:?}" "${FFPROBE_PATH:?}" "${G3_FONT:?}" "${NODE:?}"
root=$(git rev-parse --show-toplevel)
mkdir -p "$JOB"
test -z "$(find "$JOB" -mindepth 1 -maxdepth 1 -print -quit)" || { echo 'JOB must be empty' >&2; exit 1; }
mkdir "$JOB/fixtures" "$JOB/baseline" "$JOB/candidate" "$JOB/control" "$JOB/trees"
export G3_FIXTURES="$JOB/fixtures" FFMPEG_PATH FFPROBE_PATH G3_FONT
source_size=${G3_SOURCE_SIZE:-320x180}
export G3_FULL_SIZE=${G3_FULL_SIZE:-0}
start=$(date +%s)
trap 'rc=$?; printf "%s\n" "$rc" > "$JOB/run.exit"; printf "%s\n" "$(( $(date +%s) - start ))" > "$JOB/wall-seconds"; du -sk "$JOB" > "$JOB/disk-kib"' EXIT
for pair in red:red:7 blue:blue:7 green:green:7 red-short:red:3.5 blue-short:blue:3.5 white:white:7; do
  IFS=: read -r name color duration <<< "$pair"
  "$FFMPEG_PATH" -v error -y -f lavfi -i "color=c=$color:s=$source_size:r=24:d=$duration" -c:v ffv1 "$G3_FIXTURES/$name.mkv"
done
"$FFMPEG_PATH" -v error -y -f lavfi -i "testsrc2=s=$source_size:r=24:d=7" -c:v ffv1 "$G3_FIXTURES/pattern.mkv"
"$FFMPEG_PATH" -v error -y -f lavfi -i "color=black:s=256x144:r=24:d=7,format=gray,geq=lum='255*lt(X,128)'" -c:v ffv1 "$G3_FIXTURES/mask.mkv"
for pair in voice-a:440:0:5.5 voice-b:660:2.5:7 tone-short:440:0:2; do
  IFS=: read -r name frequency from to <<< "$pair"
  "$FFMPEG_PATH" -v error -y -f lavfi -i "sine=frequency=$frequency:sample_rate=48000:duration=$to,volume='if(between(t,$from,$to),4,0)':eval=frame" -c:a pcm_s16le "$G3_FIXTURES/$name.mkv"
done
"$FFMPEG_PATH" -v error -y -f lavfi -i 'anullsrc=r=48000:cl=mono:d=7' -c:a pcm_s16le "$G3_FIXTURES/silent.mkv"
"$FFMPEG_PATH" -v error -y -f lavfi -i "color=c=red:s=$source_size:r=24:d=7" -f lavfi -i 'sine=frequency=550:sample_rate=48000:duration=7' -c:v ffv1 -c:a pcm_s16le -shortest "$G3_FIXTURES/camera-audio.mkv"
"$FFMPEG_PATH" -v error -y -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=4' -af "volume=4,asetpts=PTS+if(gte(T\,2)\,1/TB\,0)" -c:a pcm_s16le "$G3_FIXTURES/gapped.mkv"
for pair in baseline:f2cae120a1ef4d98ced66fa5093e4e954470efe5 candidate:27160bd4; do
  name=${pair%%:*}; revision=${pair#*:}; tree="$JOB/trees/$name"
  mkdir -p "$tree/apps/worker/node_modules" "$tree/packages/shared"
  git -C "$root" archive "$revision" | tar -x -C "$tree"
  ln -s "$root/node_modules" "$tree/node_modules"
  rmdir "$tree/apps/worker/node_modules"
  cp -a "$root/apps/worker/node_modules" "$tree/apps/worker/node_modules"
  cp -a "$root/packages/shared/dist" "$tree/packages/shared/dist"
  cp -a "$root/packages/shared/node_modules" "$tree/packages/shared/node_modules"
  cp "$root/tools/g3-parity/scenarios.test.ts" "$tree/apps/worker/test/private-g3-scenarios.test.ts"
  git -C "$root" rev-parse "$revision^{tree}" > "$JOB/$name.tree"
  sha256sum "$tree/packages/shared/dist/index.js" "$tree/packages/shared/dist/index.d.ts" > "$JOB/$name.shared.sha256"
done
run_tree() {
  local tree=$1 name=$2; shift 2
  (cd "$JOB/trees/$tree/apps/worker" && env G3_OUT="$JOB/$name" "$@" "$NODE" ./node_modules/vitest/vitest.mjs run test/private-g3-scenarios.test.ts --maxWorkers=1 --minWorkers=1) > "$JOB/$name.log" 2>&1
}
# Red first: compare a baseline with a deliberate one-second screen displacement.
run_tree baseline baseline
run_tree baseline control G3_CONTROL=1
set +e
python3 -I "$root/tools/g3-parity/compare-media.py" "$JOB/baseline/manifest.json" "$JOB/control/manifest.json" > "$JOB/control-compare.log" 2>&1
control=$?
set -e
printf '%s\n' "$control" > "$JOB/control-compare.exit"
test "$control" = 1
grep -q '^MISMATCH boundaries:' "$JOB/control-compare.log"
run_tree candidate candidate
set +e
python3 -I "$root/tools/g3-parity/compare-media.py" "$JOB/baseline/manifest.json" "$JOB/candidate/manifest.json" > "$JOB/compare.log" 2>&1
compare=$?
set -e
printf '%s\n' "$compare" > "$JOB/compare.exit"
cat "$JOB/compare.log"
python3 -I - "$JOB" <<'PY'
import json, sys
from pathlib import Path
root=Path(sys.argv[1]); a=json.loads((root/'baseline/ledger.json').read_text()); b=json.loads((root/'candidate/ledger.json').read_text())
if a != b:
    for k in a:
        if a[k] != b.get(k): print('LEDGER MISMATCH',k)
    sys.exit(1)
print('Output ledgers match')
PY
exit "$compare"
