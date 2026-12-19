# Self-hosting Tapry

One server, Docker, four DNS names. Everything (app, database, storage, live call, HTTPS)
runs from `deploy/compose`.

## Requirements

| | Minimum | Notes |
|---|---|---|
| Server | 2 vCPU, 4 GB RAM | Processing a 1 h 1080p recording uses one core for roughly real time. More cores → faster. |
| Disk | Size for uploads, outputs and working space | A 1 h, four-person 1080p take has about 12–16 GB of chunks ([costs.md](costs.md)); processing also needs about 65–85 GB free working space, plus an allowance for audio (see below). |
| OS | any Linux with Docker Engine + Compose v2 | Caddy and LiveKit use host networking (see below). macOS works for trying it out (OrbStack / Docker Desktop). |
| DNS | `studio.example.com`, `s3.`, `livekit.` and `turn.studio.example.com` | All four → the server's IP. |
| Ports open | TCP 80, 443, 7881 · UDP 3478, 7882 | 7881/7882: the call's audio and video. 3478/UDP and 443: TURN relay. |
| Ports closed | everything else, in particular TCP 5349 | 5349 is LiveKit's TURN behind Caddy; it needs TURN credentials but shouldn't face the internet. |

The worker checks free space in its temporary directory before processing. The estimate is
five times the uploaded chunk bytes plus 5 GiB (about 5.4 GB), plus a PCM audio allowance
of 96,000 bytes per second × (twice the number of people with audio + 2). For the example
above, the first two terms need about 65–85 GB free; four audio tracks add about 3.5 GB,
for roughly 69–89 GB. If the worker temporary directory and storage share a filesystem,
space for stored chunks and outputs is needed too. This is an estimate, not a reservation:
other processes can use the free space during processing. If it refuses, the original uploads
are kept; free space on that filesystem and use **Process again**.

Why four names: browsers upload recordings **directly** to storage using signed URLs, and a
signed URL is only valid for the exact host it names, so storage needs its own name. LiveKit
and TURN get their own so they can have their own certificates.

### Guests on strict networks (TURN)

Most guests send call media straight to LiveKit (UDP 7882, or TCP 7881). Networks that block
that (many offices, schools, hotels) still let HTTPS out, so LiveKit's built-in TURN relay is
reachable at `turns:turn.<domain>:443`: Caddy accepts TLS for `turn.<domain>` on port 443 and
hands it to LiveKit; every other name on 443 goes to the website as usual (Caddy is built
with the `caddy-l4` plugin for this). Recording never depends on the call, so it works either way.

**Why host networking:** LiveKit's TURN relays to LiveKit's own media port, which only works
when LiveKit sends from the address it advertises. Under Docker's default bridge network it
sends from the container's address and the relay drops every packet, so the `livekit` and
`caddy` services run with `network_mode: host`. LiveKit also ignores Docker's bridge
addresses (172.16.0.0/12) for media for the same reason.

Checked with `e2e/turn.spec.ts`: a two-person call where the browsers may only use relayed
connections and TURN-over-UDP is switched off: it connects, video flows, and the browsers'
own stats show the connection as a TLS relay through `turn.<domain>:443`.

## Install

```bash
git clone <repo> tapry && cd tapry/deploy/compose
./setup.sh studio.example.com you@example.com   # writes .env with random secrets
docker compose up -d                            # first run builds the image (a few minutes)
```

Open `https://studio.example.com`. The **first account you create becomes the admin**: the form
asks for the setup code `setup.sh` printed (`SETUP_TOKEN` in `.env`), so nobody who finds your new
server first can take it. After that sign-up is closed (set `ALLOW_SIGNUP=true` in `.env` to let
others register).

### Using the release images instead of building

Every release publishes ready-made images (amd64 and arm64), which skips the few-minute build.
After `./setup.sh`, add to `.env` the two lines from the
[release notes](../../../releases) (`TAPRY_IMAGES=ghcr.io/…` and `TAPRY_VERSION=…`), then:

```bash
docker compose pull && docker compose up -d --no-build
```

### Try it on your own machine

```bash
./setup.sh localhost
docker compose up -d
```

Then open http://localhost. No DNS needed: browsers resolve `s3.localhost`,
`livekit.localhost` and `turn.localhost` to your machine. (Plain http is fine here because browsers treat
`localhost` as secure for camera and microphone access.)

**macOS:** if the repo lives in `~/Documents`, `~/Desktop` or `~/Downloads`, macOS asks before
OrbStack / Docker Desktop may read it. Until you allow it, Caddy hangs silently while reading its
config (no logs, nothing on port 80). Allow access, then `docker compose restart caddy`.

The web app is published on `127.0.0.1:3000` for Caddy, so stop a `pnpm dev` server on 3000
first (or the other way round).

## What runs

| Service | Image | Data |
|---|---|---|
| caddy | built from `deploy/docker/caddy.Dockerfile` (Caddy 2.11.7 + caddy-l4) | certificates in `caddy-data` |
| web | built from `deploy/docker/web.Dockerfile` | — (studio UI and API; queues processing jobs) |
| worker | same image, `node worker.cjs` | — (processes and transcribes recordings) |
| postgres | `postgres:17.11-alpine` | `postgres-data` |
| seaweedfs | `chrislusf/seaweedfs:4.51` | recordings in `seaweedfs-data` |
| livekit | `livekit/livekit-server:v1.13.11` | — |

The bundled storage (SeaweedFS) uses as much of the disk as it needs and stops taking uploads
when less than 5 GiB is left, so the database never runs out of room. When it stops, guests'
devices keep their recordings and send them once there is space again; the admin health page
(`/admin/health`) shows storage failing. Before 0.4 the Compose file let it hold only about
8 GB in all: if uploads stall with "0 bytes so far" on an older install, update the Compose
file and run `docker compose up -d seaweedfs`.

## Even volume

Studios level everyone's audio by default ("Even out volume" in the studio's settings): each
person's WAV, the sound in their video, and the combined video's mix are brought toward
-16 LUFS, the loudness podcast apps expect. It's one fixed volume change per file, never
compression or limiting, so the recording sounds exactly as captured. Two limits keep it
honest: peaks never go above -1 dBTP (a voice with sharp peaks stays a little under -16), and
a quiet track is raised by at most 20 dB (so a mic left muted doesn't turn into hiss).

## NVIDIA video encoding

The recording worker supports optional H.264 hardware encoding. On Docker Engine with the
NVIDIA Container Toolkit configured, start the worker with the NVIDIA overlay:

```bash
docker compose -f docker-compose.yml -f docker-compose.nvidia.yml up -d
```

For a worker running directly on the host, set `VIDEO_ENCODER=h264_nvenc`. Its FFmpeg build and
driver must be able to encode on the GPU. The worker performs a real encode probe, retries a failed
hardware render on the CPU, and records the encoder and fallback in the worker log.

The NVIDIA overlay also enables CUDA decode for video inputs to the combined MP4. Set
`VIDEO_HWACCEL=none` to use software decoding with NVENC. When CUDA decoding fails, the
worker retries the combined MP4 with software decoding and the same encoder. Host workers
can opt in with `VIDEO_HWACCEL=cuda` when `VIDEO_ENCODER=h264_nvenc`.

After the first positive output timestamp, video renders and clip exports fail the FFmpeg
command if that timestamp stops advancing for five minutes. During MP4 faststart finalization,
recent writes to any faststart output on local scratch storage renew that interval. Set
`FFMPEG_PROGRESS_TIMEOUT_MS` in the worker's environment to change the interval. The command's
overall deadline covers both faststart finalization and seeking or filter startup before the
first output.

## Transcripts

On by default in the Docker image. Each person's audio is transcribed separately, then merged into `Transcript.txt`, `.docx`, `.srt` and `.vtt` with speaker names.
They appear on the recording a little after its audio and video files.

- **Model:** the image ships Whisper `base` (multilingual, 148 MB). For better accuracy, build
  with `--build-arg WHISPER_MODEL=small --build-arg WHISPER_MODEL_SHA256=<sha>` (466 MB, ~3x slower).
- **Speed:** CPU only. `WHISPER_THREADS` (default 4) sets how many cores one transcript uses.
- **Off:** with the default Whisper backend, set `WHISPER_MODEL=` (empty) in `.env` and run `docker compose up -d`.

### Local HTTP transcription

Set `TRANSCRIBE_BACKEND=http` and `TRANSCRIBE_URL=http://127.0.0.1:18580/v1/audio/transcriptions/details`
to select an audio.cpp-compatible engine. The engine must be reachable on loopback in the worker's
network namespace. Use `127.0.0.1`, `localhost` (IPv4 loopback), or `[::1]` over plain HTTP.
The worker sends multipart `file` (16 kHz mono PCM WAV), `model` (`TRANSCRIBE_MODEL`,
default `qwen3-asr`), and an optional `language` field. Set `TRANSCRIBE_LANGUAGE=hi` or
`en` to send `Hindi` or `English` to the engine. `auto` (default) omits the hint. For the benchmark sidecar at
`/transcribe`, the same field takes `auto`, `hi`, or `en` directly. `TRANSCRIBE_TIMEOUT_MS`
bounds each attempt (default 150,000 ms). Transient connection errors, HTTP 429 and server
errors get up to two retries. A timed-out request is left to the job retry policy.

The [audio.cpp details endpoint](https://github.com/0xShug0/audio.cpp/blob/v0.9.8/app/server/api.md#post-v1audiotranscriptionsdetails)
can return aligned words or timed speech segments. For Qwen, configure the server model with a
forced aligner and set the default request option `return_timestamps` to true. Tapry converts
sample offsets to the recording timeline and assigns each timed span in a shared window boundary
to one cue. The worker also accepts the plain `/v1/audio/transcriptions` endpoint.

When a response lacks timings or its timed text covers only part of the transcript, Tapry uses
the full response text with estimated timing from energy-detected speech regions. These cues
last at most eight seconds. At a continuous-speech cut, up to 320 ms of shared audio
helps recognition and the worker compares one normalized boundary token. Background sound and
quiet speech can affect approximate cues.

## Names on the combined video

Each tile of `Combined.mp4` carries the person's name (DejaVu Sans, shipped in the image; set
`TILE_FONT` to another font file to change it). Known limit: ffmpeg's text drawing has no
right-to-left shaping, so Arabic or Hebrew names render with unjoined letters.

## Direct composition

Set `DIRECT_COMPOSITION=true` in the worker process environment to opt in. Eligible
renders use CPU H.264 with 720p or 1080p camera exports and a 1080p combined video.
They have one to four camera participants and at most 12 camera, microphone and
screen inputs, including reconnect pieces. Each original must have its own path and contain
one stream. Reconnect gaps use black and silence, and overlapping camera pieces use
the conventional lighten blend. A shortened single camera holds its final frame.
Camera names can be drawn on the combined tiles with the usual font and FFmpeg's
`drawtext` support. Guest videos stay label-free.

Speaker layout uses aligned microphone WAVs to plan cuts before the shared video
graph. It supports recordings up to 30 minutes. Microphone reconnect pieces are
staged and merged as in the conventional renderer. The merged WAV is used for both
speech detection and the final mix. Speaker names follow the same settings as grid names.

Screen windows from camera participants use a full-frame layer and bottom-right
camera picture-in-picture. Overlapping pieces of one screen use the conventional
lighten blend. Different participants can share at the same time. A
later screen layer and its picture-in-picture cover earlier layers, including at
a shared endpoint. Each screen export is black outside its share windows. The
speaker or grid layout resumes after the last inclusive screen interval.

Each camera piece, including reconnects, can use static or timed picture looks,
mirroring and background blur before pieces are merged. Usable masks join the
graph as separate inputs and count toward the 12-input limit. The worker uses the conventional mask timing checks
and reports missed blur to the host.

Thread limits use the worker process's available logical CPUs, capped at 16.
Per video input, the decoder uses `max(1, floor(4 × CPUs / 16))` threads. Each
x264 output uses `max(1, floor(6 × CPUs / 16))`. Hosts with 16 or more available
CPUs keep four decoder and six encoder threads respectively.

With the flag unset, or for other jobs, the worker uses the conventional renderer.
This includes larger input sets, participants without cameras, invalid screen
windows, speaker jobs over 30 minutes, picture effects on non-camera tracks,
noise removal (which needs separate audio analysis), logos, levelled or FLAC
audio, guest-only exports, 4K and hardware decoding or encoding. If an admitted
direct render returns an FFmpeg error, the worker removes its partial outputs and
retries conventionally. The conventional renderer decides which unreadable pieces
to skip. The worker logs a `direct_composition_fallback` JSON line with the reason,
exit code when available, and elapsed milliseconds through direct cleanup.
Cancellation cleans up and ends the render attempt.

## Using your own S3 (R2, AWS, Backblaze…)

Delete the `seaweedfs` service and the `seaweedfs:` entry under `web`'s `depends_on` (Compose
refuses to start with a dependency on a service that's gone), then in the `x-app-env` block at the top of
`docker-compose.yml` (shared by `web` and `worker`) set `S3_ENDPOINT` (your provider's
endpoint), `S3_PUBLIC_ENDPOINT` (remove it if it's the same), `S3_REGION`, `S3_BUCKET` and the
keys. Your provider must accept presigned `PUT`s with a signed `x-amz-checksum-sha256` header;
check with `pnpm --filter @tapry/web test:s3` pointed at it (`S3_E2E_*` variables).
The bucket also needs CORS allowing `PUT` and `GET` from your studio's origin.

For backends that support it, enable a bucket lifecycle rule to abort incomplete multipart
uploads. A worker crash can leave uploaded parts behind before the provider assembles the object.
Set the age threshold above the longest upload the deployment expects to complete.
[AWS incomplete multipart lifecycle](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html)

## Operating

- **Update:** Read the [changelog](../CHANGELOG.md) and build or pull the new image before the
  maintenance window: `docker compose build` for local images or `docker compose pull` for release
  images. Database migrations run when the new app starts. Schedule the window away
  from the backup job and wait for active recordings, uploads, jobs, and database transactions to finish.
  From the Compose directory, stop external traffic with `docker compose stop caddy`, then stop the
  app with `docker compose stop worker web`. Leave PostgreSQL running. Run `./backup.sh` **after**
  the stop, verify the dump, and copy the backup off-host. Start only `web` with
  `docker compose up -d --no-deps web`. Once web is healthy on the updated database, bring up the
  updated worker with `docker compose up -d worker`, then converge the remaining services and restore
  traffic with `docker compose up -d` (including LiveKit). If startup reports a migration lock timeout,
  let the blocking backup or transaction finish; web retries on its next health check from the last
  committed version. Restart the worker if it exited and does not restart automatically.
- **Updating an install made before 0.4:** add `DATA_NAME=opentake` to `.env` first. It names
  the Compose project (so the volumes), the database and the bucket; new installs get
  `DATA_NAME=tapry` from `setup.sh`, and Compose refuses to start without it, so an older install
  can never come up with empty volumes by mistake. `OPENTAKE_IMAGES` and `OPENTAKE_VERSION` are
  no longer read: use `TAPRY_IMAGES` and `TAPRY_VERSION`.
- **Logs:** `docker compose logs -f web worker`. Logs never contain media, only ids and errors.
- **Backups:** two things need keeping, and each is of little use without the other.
  - *The database and `.env`:* `deploy/compose/backup.sh` writes a `pg_dump` of the database
    and a copy of `.env` into `/var/backups/tapry` (root only: they hold personal data and every
    secret), checks the dump can be read back, and removes backups older than 14 days
    (`BACKUP_DIR`, `KEEP_DAYS`). Run it nightly, for example with a line in `/etc/cron.d`:
    `17 3 * * * root /opt/tapry/deploy/compose/backup.sh >> /var/log/tapry-backup.log 2>&1`.
  - *Restoring the database:* Restore into a fresh, empty database. An in-place
    `pg_restore --clean` with a pre-update dump can fail when newer tables depend on backed-up
    tables, leaving a partially restored database. A restore returns data to the time of the
    backup. Stop caddy, web and worker, and take a backup of the stopped install before restoring.
    Set `DATA_NAME` to the install's existing database name and `BACKUP_DUMP` to the chosen dump
    path. Keep the same Compose project and media bucket. From the Compose directory, preserve
    the current database under a spare name and restore a new database under the original name.

    ```sh
    (
      set -eu
      : "${DATA_NAME:?set the existing database name}" "${BACKUP_DUMP:?set the dump path}"
      retained_db="${DATA_NAME}_before_restore"
      docker compose exec -T postgres psql -X --set=ON_ERROR_STOP=1 \
        -U "$DATA_NAME" -d postgres -v current_db="$DATA_NAME" -v retained_db="$retained_db" <<'SQL'
    ALTER DATABASE :"current_db" RENAME TO :"retained_db";
    SQL
      docker compose exec -T postgres createdb -U "$DATA_NAME" --maintenance-db=postgres \
        --template=template0 --owner="$DATA_NAME" "$DATA_NAME"
      docker compose exec -T postgres pg_restore -U "$DATA_NAME" -d "$DATA_NAME" \
        --exit-on-error --single-transaction < "$BACKUP_DUMP"
    )
    ```

    If a command fails, leave the app stopped and resolve the error before proceeding. Verify the
    restored data and migration history before starting the matching release's web service, then
    worker and caddy. Keep the retained database until the restore is verified.
  - *The recordings' media* (the `seaweedfs-data` volume, or your S3 bucket) is not in that
    backup: it is large, and a copy on the same disk protects against nothing. Use your
    provider's server backups or snapshots, or your bucket's replication.
  - A backup on the server's own disk doesn't survive losing the server. Copy
    `/var/backups/tapry` somewhere else too, or rely on whole-server backups for both.
- **Health:** `GET /api/health` returns `{"ok":true,"version":"0.3.0"}` when the app and its database are up.
  Signed in as the admin, **Server health** (link in the sidebar, `/admin/health`)
  checks everything else: storage (it writes, reads and deletes a test file), the workers and
  their ffmpeg, the job queue and recent failures, transcripts, the live call (tested from your
  browser), free working space and the version. Set `UPDATE_CHECK_REPO` to also compare with the latest release;
  unset, the server fetches nothing.
- **Downloads:** single files come straight from storage through short-lived signed links.
  "Download all (.zip)" is put together on the fly by the web container as it streams, so
  it uses no extra disk but does pass through the web container: a 5 GB zip is 5 GB of its
  bandwidth. Zips can't be resumed if the connection drops; single files can.
- **Keeping originals:** raw retention is off by default, so original uploads stay alongside
  the processed files. To enable retention, set `RAW_RETENTION_DAYS` in `.env` to at least 7 days,
  the upload grace period (`UPLOAD_GRACE_DAYS`). The retention period starts when the files are
  ready. Before removing originals, the worker checks that the required combined export and
  the other published media files are present at their recorded sizes and that processing
  has finished. A failed export leaves the originals and any previous exports available for retry.
  Removing originals saves 40–50% of the space ([costs.md](costs.md)). Once they're gone,
  the recording can't be processed again. The server refuses late uploads and the recorder
  keeps any unconfirmed chunks still on the device. Deleting the whole recording tells a
  recorder that reconnects to discard its local track.
  Originals are kept when any non-mask track is unfinished, has a chunk committed at or
  after processing started, or lacks its own matching processed file. This includes rejoined
  or repeated shares merged into one export, empty tracks, and older outputs without track IDs.
  Originals are also kept after a refused or failed processing attempt, or when newer uploads
  are not yet in the files. Retention resumes after successful processing; deleting the whole
  recording also removes them. The originals are the best-quality copies: keep them if you edit from the raw video.
- **When guest video generation expires**. With combined-first exports, hosts can make or retry a
  guest video while the original uploads are available. The recording page shows when the originals
  become eligible for removal under `RAW_RETENTION_DAYS`. Actual removal waits for active work and
  successful verification of the published outputs. Immediate raw purge disables combined-first.
  Once the originals are removed, published guest videos can still be downloaded until the host
  deletes them or the recording expires. **Cancel** stops pending guest work. **Delete** removes
  that guest video from downloads and ZIPs and schedules storage cleanup. To make it again, the
  current revision must still have its original uploads.
- **Rolling back combined-first exports:** If the deployment enabled `DEFERRED_GUEST_VIDEO`,
  set it to `false` in the web and worker environments, then recreate or restart those services
  with the updated environment. Published revisions keep their current files. Guest video controls
  disappear and new generation requests return 404. Raw retention still applies to verified
  combined-first revisions with deferred guest videos. To get the full exports, use **Process
  again** while the original uploads are still available. Once purged, the server cannot regenerate
  those files.
- **Rolling back app binaries:** For a release that can run on the updated schema, stop caddy,
  worker and web and switch back to the older image. Keep the database in place, including all
  `schema_migrations` rows, the new tables and columns, and the widened constraint. Start web
  first, then worker and caddy after web is healthy.
  If the older worker predates processing output reclamation, cleanup of entries in
  `processing_output_cleanup` pauses until a newer worker returns. Keep the table and its entries.
  If the older release predates deferred guest video, skip the reset below. It ignores deferred
  work, pauses its storage cleanup until a newer worker returns, and may show a negative count of
  unapplied migrations on the admin Health page. Restarting does not clear that count. Before later
  enabling deferred guest video, clear `published_guest_video_recipe` and `queued_export_recipe`
  for recordings reprocessed by that older release. Use **Process again** to save a current recipe
  while the originals remain.

  Run this reset only when switching to a build that supports deferred guest video but predates
  cancellation, and run it while the app is stopped. It lets hosts retry cancelled work after
  re-enabling the feature, while the originals are available.

  ```sql
  UPDATE deferred_guest_video_work SET state = 'failed', locked_until = NULL WHERE state = 'cancelled';
  ```

- **Processing recovery:** if a worker loses its lock, another can pick up the job. Processing,
  transcription, notes, and clips are marked failed once the lock expires at the attempt limit
  (three attempts by default). Hosts can try processing again from the original uploads.
  Storage cleanup jobs keep retrying.
  If publication's database commit has an uncertain outcome, newly uploaded output objects are
  retained to protect published files. Unpublished objects from that attempt remain in storage
  until the recording is deleted and its output prefix is purged.
  Media metadata probes have 60 seconds and a 64 KiB output limit. A mask's packet scan has
  15 minutes, 32 MiB of output, and a limit of 2 million frame timestamps. The scan rejects
  rates above 120 packets per second of timestamp span, with one second of headroom.
  Each mask is probed separately. At the recorder's 15 fps and 150 kbps, a three-hour mask
  has 162,000 timestamps (about 2 MiB of probe output) and is about 203 MB on disk.
  If a mask is rejected, the video is kept without that blur and the host is told.
- **Upload-speed check:** `/tools/upload-speed` is a free, public page on your server that tells
  anyone (no account) whether their upload keeps up with recording. Its test data is read and
  thrown away, at most 64 MB a minute per address. Set `SPEED_TEST_ORIGINS` only to let another
  site's pages use it too.
- **Guests' end screen:** guests can download their own recording once it's processed (a studio
  setting, on by default). Set `GUEST_PROMO_URL` in `.env` to also show them a "Record your own,
  free" link; unset, there is none.
- **Several people in one account:** Settings, Members lets an account's owner invite people by
  link. They create their own log-in (even with sign-up closed) and see that account's studios
  and recordings. There is no limit on members on your own server.
- **Each account's own storage:** set `STORAGE_SECRET_KEY` (a long random string; keep it, and
  never change it) and every account gets "Your own storage" on its Storage page, to record into
  its own S3-compatible bucket instead of the server's. Bucket endpoints must be public HTTPS
  addresses; set `OWN_STORAGE_ALLOW_PRIVATE=true` only if you trust every account, since it lets
  them point the server at your private network.
- **Forgotten passwords:** with email set up (next item), the log-in page offers "Forgot it?",
  which emails a link to set a new password. Without email it isn't offered.
- **Recap email:** set `SMTP_HOST`, `SMTP_FROM` and, if needed, `SMTP_PORT`, `SMTP_USER` and
  `SMTP_PASSWORD` in `.env`, then `docker compose up -d`, and guests can ask on their end screen for
  an email with a link to their own recording. Any SMTP server or sending service works. Unset, it
  isn't offered and nothing is ever emailed. Addresses are deleted once the email is sent, and the
  connection must be encrypted unless you set `SMTP_INSECURE=true` (a mail server on your own
  network). Outside Docker, also set `APP_URL`, your server's public address. The health page says
  whether the mail server answers.
- **What a guest's link can do:** upload their own tracks, for up to 7 days after a recording
  stops, up to a sane amount for the recording's length (48 Mbit/s of it, twice what 4K takes). Chunks left on a device
  after that stay there. Failed logins are limited per account and per address.
- **Disk space:** each studio shows how much storage its recordings use (uploaded chunks plus
  processed files). Deleting a recording or a studio removes its files from storage within
  seconds, and once more about 16 minutes later to catch uploads that were already on their way.
  Guests still uploading a deleted recording are told to stop, and their browsers discard their
  copies. Names and timestamps of deleted recordings stay in the database (no media).

## Known limits (v1)

- Very long speaker-layout recordings with roughly 5,000 or more speaker changes can exceed the operating system's command argument limit and fail rendering.
- TURN relays the call through your server: budget bandwidth for guests who need it
  (≈ 1 Mbit/s each way per relayed guest at the call's 360p).
- Run exactly one job runner per deployment. In Docker Compose, keep `WORKER_REPLICAS=1` and
  use the bundled worker service. For other deployments, use either the web process's
  in-process worker or one standalone worker with `WORKER=off` on the web process. Running
  jobs renew their lock and a clean shutdown can return work to the queue. After a crash, work
  becomes eligible for recovery after `WORKER_LOCK_SECONDS` (default 10 min), subject to the
  attempt limit above.
- One web container. Live-session updates and the sign-in lockout are held in memory, so
  scaling to several web containers needs a shared channel first (Redis / Postgres NOTIFY).


At startup and every ten minutes workers sweep old temporary media. A directory from the same
database endpoint is eligible after the job lock or finish time has been stale for ten minutes, or
after its claim was superseded for ten minutes; directories must also be older than the configured
lock duration plus ten minutes. The marker hashes the configured database host, port and database
name, not credentials: different connection aliases can leave old directories behind, and sharing
the same endpoint and database name between unrelated instances is not supported. A missing job is
eligible only with a matching instance marker; unknown markers are retained. Unmarked legacy folders
are eligible after 24 hours, so upgrade processes sharing a temporary directory together.

Cleanup follows queue lock ownership: a worker paused beyond its lock expiry is not protected,
even if its process remains alive. Graceful shutdown waits up to eight seconds for a running job to
clean up before handing it back; on timeout it keeps the lock and attempts to refund the attempt,
guarded by the claim number. If that refund cannot be written, the timeout counts as an attempt.
For an in-process worker under `next start`, set `NEXT_MANUAL_SIG_HANDLE=true` so the worker can
handle SIGTERM; the supplied web image sets it automatically.
Worker downloads are cancelled after two minutes without transfer progress. Uploads allow about
37 minutes without reported progress, sized for a full multipart queue at 256 kbit/s plus a
two-minute margin. The job follows its normal retry policy if a transfer times out; links below
that floor may require attention if uploads repeatedly time out.
