# Local G3 rendered parity

`run.sh` uses private directories under an empty `JOB`, generates CPU-only media, archives pinned baseline and candidate trees, and runs the same `scenarios.test.ts` against both. It uses installed dependencies and the built shared package from the invoking checkout; build `@tapry/shared` first. Both trees use the same dependency links and shared build. It records their tree IDs and shared build checksums. A configured font, ffmpeg, ffprobe and Node are required. Never run on a shared machine without separate slot admission.

Ten cases cover speaker overlap and full-frame labels, screen start/stop and endpoint ownership, labeled grid, overlapping rejoin, a timestamp gap and a rejoin gap, audio-bearing camera output encoded as AAC, and masked/monochrome effects. The AAC case compares the per-person video; the other cases compare the combined output. Tests independently check a speaker-to-grid change, before/during/after screen pixels, visible label difference, audible/silent/audible samples, overlapping red/blue pieces, and a blur/no-blur output difference. Every decoded frame and audio sample, and decoded timestamp/stream metadata, is compared by `compare-media.py`; output ledgers are compared too. Identical decoded output is a strict requirement; it can reject harmless codec variance. A deliberately delayed screen start is rendered first and must make the boundary comparison fail before candidate rendering proceeds.

Run locally from a clean checkout with installed dependencies:

```sh
pnpm --filter @tapry/shared build
JOB="$(mktemp -d)" NODE="$(command -v node)" FFMPEG_PATH="$(command -v ffmpeg)" FFPROBE_PATH="$(command -v ffprobe)" G3_FONT=/path/to/font.ttf tools/g3-parity/run.sh
```

The optional `G3_SOURCE_SIZE=1920x1080 G3_FULL_SIZE=1` requests 1080p generated cameras and 1080p participant output. The combined output is already 1920x1080 in either mode. A local CPU run of this variant passed; see the G3 parity report for its timing and limits. Storage and duration on another machine must be budgeted conservatively. Script results and scratch are retained in `JOB`; the caller owns their eventual cleanup. Node, dependency and ffmpeg versions must match across the two trees and be recorded by the slot operator.

`gpu-f1.sh` is a separate GPU gate: after generating fixtures with `run.sh`, it renders speaker, screen and PiP with NVENC and CUDA, then deliberately rejects CUDA decode and requires an NVENC software-decode retry. Its local smoke used a CPU-backed fake GPU; real-GPU validation remains pending and requires a coordinator-authorized slot.
