#!/usr/bin/env bash
set -euo pipefail
: "${G3_GPU_JOB:?new empty directory}" "${G3_FIXTURES:?directory from successful parity run}" "${G3_REAL_FFMPEG:?}" "${FFPROBE_PATH:?}" "${G3_FONT:?}" "${NODE:?}"
root=$(git rev-parse --show-toplevel)
mkdir -p "$G3_GPU_JOB"
test -z "$(find "$G3_GPU_JOB" -mindepth 1 -maxdepth 1 -print -quit)" || { echo 'G3_GPU_JOB must be empty' >&2; exit 1; }
tree="$G3_GPU_JOB/tree"
mkdir -p "$tree"
git -C "$root" rev-parse HEAD > "$G3_GPU_JOB/source.commit"
git -C "$root" archive HEAD | tar -x -C "$tree"
ln -s "$root/node_modules" "$tree/node_modules"
cp -a "$root/apps/worker/node_modules" "$tree/apps/worker/node_modules"
cp -a "$root/packages/shared/dist" "$tree/packages/shared/dist"
cp -a "$root/packages/shared/node_modules" "$tree/packages/shared/node_modules"
cp "$root/tools/g3-parity/gpu-f1.test.ts" "$tree/apps/worker/test/private-gpu-f1.test.ts"
export G3_GPU_TRACE="$G3_GPU_JOB/ffmpeg-trace.jsonl" G3_GPU_OUT="$G3_GPU_JOB/outputs" G3_REAL_FFMPEG G3_FIXTURES FFPROBE_PATH G3_FONT
cat > "$G3_GPU_JOB/ffmpeg-wrapper.cjs" <<'JS'
#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const forced = process.env.G3_FORCE_CUDA_FAIL === '1' && args.includes('-hwaccel');
const result = forced ? { status: 42 } : spawnSync(process.env.G3_REAL_FFMPEG, args, { stdio: 'inherit' });
const status = result.status ?? 1;
fs.appendFileSync(process.env.G3_GPU_TRACE, JSON.stringify({args, status, forced}) + '\n');
process.exit(status);
JS
chmod +x "$G3_GPU_JOB/ffmpeg-wrapper.cjs"
export FFMPEG_PATH="$G3_GPU_JOB/ffmpeg-wrapper.cjs"
start=$(date +%s)
trap 'rc=$?; printf "%s\n" "$rc" > "$G3_GPU_JOB/run.exit"; printf "%s\n" "$(( $(date +%s) - start ))" > "$G3_GPU_JOB/wall-seconds"; du -sk "$G3_GPU_JOB" > "$G3_GPU_JOB/disk-kib"' EXIT
(cd "$tree/apps/worker" && "$NODE" ./node_modules/vitest/vitest.mjs run test/private-gpu-f1.test.ts --minWorkers=1 --maxWorkers=1) > "$G3_GPU_JOB/test.log" 2>&1
cat "$G3_GPU_JOB/test.log"
