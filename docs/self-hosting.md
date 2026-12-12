# Self-hosting Tapry

One server, Docker, four DNS names. Everything (app, database, storage, live call, HTTPS)
runs from `deploy/compose`.

## Requirements

| | Minimum | Notes |
|---|---|---|
| Server | 2 vCPU, 4 GB RAM | Processing a 1 h 1080p recording uses one core for roughly real time. More cores → faster. |
| Disk | 50 GB+ | 1 h with 4 people at 1080p ≈ 12–16 GB of chunks (docs/costs.md), plus the processed files. |
| OS | any Linux with Docker Engine + Compose v2 | Caddy and LiveKit use host networking (see below). macOS works for trying it out (OrbStack / Docker Desktop). |
| DNS | `studio.example.com`, `s3.`, `livekit.` and `turn.studio.example.com` | All four → the server's IP. |
| Ports open | TCP 80, 443, 7881 · UDP 3478, 7882 | 7881/7882: the call's audio and video. 3478/UDP and 443: TURN relay. |
| Ports closed | everything else, in particular TCP 5349 | 5349 is LiveKit's TURN behind Caddy; it needs TURN credentials but shouldn't face the internet. |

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

The web image and default CPU worker keep Debian Bookworm's FFmpeg. The NVIDIA overlay builds a
separate worker image on Debian Trixie, whose FFmpeg includes `hevc_nvenc`, `av1_nvenc`, and
`libx265`. This affects only the worker image; web and the normal release image stay on
Bookworm. Build and start the NVIDIA worker with Docker Engine and the NVIDIA Container Toolkit
configured:

```bash
docker compose -f docker-compose.yml -f docker-compose.nvidia.yml up -d
```

The overlay defaults to H.264. Select HEVC or AV1 in the studio's recording settings. Build
explicitly with `docker compose -f docker-compose.yml -f docker-compose.nvidia.yml build worker`
before starting the stack if desired. Set `WORKER_RUNTIME_IMAGE` to another Node image only
when it includes a compatible FFmpeg; the default is `node:22-trixie-slim`.

The container runtime and NVIDIA driver must support the selected encoder. The worker performs
a real encode probe, retries a failed hardware render on the CPU, and records the encoder and
fallback in the worker log. For a worker running directly on the host, install FFmpeg with the
selected encoder and set `VIDEO_ENCODER` accordingly.

The NVIDIA Compose override enables CUDA decoding for aligned composite video inputs while
preserving the existing layout filters. Set `VIDEO_HWACCEL=none` to disable it. Without the
override, the default is `none`. If the CUDA composite render fails, the worker retries with
software decoding while keeping NVENC.

## Transcripts

On by default. Each person's audio is transcribed separately with whisper.cpp (language
detected per speaker), then merged into `Transcript.txt`, `.docx`, `.srt` and `.vtt` with speaker names.
They appear on the recording a little after its audio and video files.

- **Model:** the image ships Whisper `base` (multilingual, 148 MB). For better accuracy, build
  with `--build-arg WHISPER_MODEL=small --build-arg WHISPER_MODEL_SHA256=<sha>` (466 MB, ~3x slower).
- **Speed:** CPU only. `WHISPER_THREADS` (default 4) sets how many cores one transcript uses.
- **Off:** set `WHISPER_MODEL=` (empty) in `.env` and `docker compose up -d`.

## Names on the combined video

Each tile of `Combined.mp4` carries the person's name (DejaVu Sans, shipped in the image; set
`TILE_FONT` to another font file to change it). Known limit: ffmpeg's text drawing has no
right-to-left shaping, so Arabic or Hebrew names render with unjoined letters.

## Using your own S3 (R2, AWS, Backblaze…)

Delete the `seaweedfs` service and the `seaweedfs:` entry under `web`'s `depends_on` (Compose
refuses to start with a dependency on a service that's gone), then in the `x-app-env` block at the top of
`docker-compose.yml` (shared by `web` and `worker`) set `S3_ENDPOINT` (your provider's
endpoint), `S3_PUBLIC_ENDPOINT` (remove it if it's the same), `S3_REGION`, `S3_BUCKET` and the
keys. Your provider must accept presigned `PUT`s with a signed `x-amz-checksum-sha256` header;
check with `pnpm --filter @tapry/web test:s3` pointed at it (`S3_E2E_*` variables).
The bucket also needs CORS allowing `PUT` and `GET` from your studio's origin.

## Operating

- **Update:** `git pull && docker compose up -d --build` (or, with release images, set the new
  `TAPRY_VERSION` in `.env` and `docker compose pull && docker compose up -d --no-build`).
  Database migrations run on start. Read the [changelog](../CHANGELOG.md) first.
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
    To restore: `docker compose stop web worker`, then
    `docker compose exec -T postgres pg_restore -U "$DATA_NAME" -d "$DATA_NAME" --clean --if-exists < db-<time>.dump`,
    then `docker compose start web worker`.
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
- **Keeping originals:** by default the original uploads are kept next to the processed files.
  Set `RAW_RETENTION_DAYS=7` in `.env` to remove them 7 days after a recording's files are ready
  (0: right away). Before removing originals, the worker checks that the combined export and
  the other published audio and video files are present at their recorded sizes. A required
  combined export failure leaves the originals and the previous files available for retry.
  Removing originals saves 40–50% of the space ([costs.md](costs.md)). Once they're gone,
  the recording can't be processed again, and a guest's upload arriving after that is turned away.
  Originals are kept when the server cannot verify that every media track has a matching
  processed file, including some recordings with merged tracks or older output metadata.
  The originals are the best-quality copies: keep them if you edit from the raw video.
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

- TURN relays the call through your server: budget bandwidth for guests who need it
  (≈ 1 Mbit/s each way per relayed guest at the call's 360p).
- Processing scales out: `WORKER_REPLICAS=3 docker compose up -d` runs three workers on the
  same queue (each job runs once). A stopped worker hands its job back; a crashed one's job is
  picked up again after `WORKER_LOCK_SECONDS` (default 10 min). Running jobs renew their lock,
  so long transcriptions are never taken over mid-way.
- One web container. Live-session updates and the sign-in lockout are held in memory, so
  scaling to several web containers needs a shared channel first (Redis / Postgres NOTIFY).


## Optional YouTube Live

This self-hosted option sends the LiveKit call to YouTube. Guest cameras use the
call's 360p copies. The LiveKit speaker layout makes the current speaker larger.
The output is 720p30 H.264 and AAC over RTMPS. Guest-local recording files still
use their studio settings.

Add the stream key from YouTube Live Control Room to the Compose `.env` as
`YOUTUBE_STREAM_KEY`. Keep it private. YouTube remains responsible for the event
visibility and whether the incoming feed goes public. The operator's admin-owned
studios can broadcast, one room at a time. Tell everyone the call will go to
YouTube and get their agreement before pressing Start.

```sh
docker compose -f docker-compose.yml -f docker-compose.youtube.yml up -d --build
```

The overlay runs Egress alongside LiveKit and Redis. Redis binds to host loopback
on port 6380 by default. Change `YOUTUBE_REDIS_PORT` if that port is already in use.
The web container connects to LiveKit through its configured public URL. Set
`LIVEKIT_EGRESS_API_URL` if the web container needs a separate trusted URL to
reach the same server, especially when developing with localhost aliases.

The session’s Start/Stop Broadcast actions are independent of Record/Stop.
Ending the session schedules broadcast cleanup. If the web server is down,
it reconciles active broadcasts when it starts serving again. Stop the feed in
YouTube if you need to end it while the studio server is unreachable.

Before changing or removing the stream key or shutting down the overlay, stop
the broadcast in Tapry and verify it has ended in YouTube Live Control Room.
If the key has already been removed while a feed is active, end the feed in
YouTube and restore the previous Tapry configuration long enough for it to
reconcile the existing broadcast.
