#!/usr/bin/env python3
"""Compare full decoded frames, PCM and timestamps from two scenario manifests."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

CASES = {'rejoin', 'effects', 'boundaries', 'ties', 'labels', 'gaps', 'camera_aac', 'speaker_labels', 'endpoint_tie', 'timestamp_gap'}
FFMPEG = os.environ.get('FFMPEG_PATH', 'ffmpeg')
FFPROBE = os.environ.get('FFPROBE_PATH', 'ffprobe')


def run(args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout


def digest_stream(args):
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        digest = hashlib.sha256()
        size = 0
        while chunk := process.stdout.read(1024 * 1024):
            size += len(chunk)
            digest.update(chunk)
        status = process.wait()
    if status or not size:
        raise ValueError(f'decoder failed or empty output (exit {status})')
    return (size, digest.hexdigest())


def inspect(path):
    path = str(Path(path).resolve(strict=True))
    probe = json.loads(run([FFPROBE, '-v', 'error', '-show_streams', '-show_frames', '-show_entries',
        'stream=index,codec_type,time_base,width,height,sample_rate,channels:frame=media_type,stream_index,pts,best_effort_timestamp,pkt_duration,nb_samples',
        '-of', 'json', path]))
    streams = probe.get('streams', [])
    if [s.get('codec_type') for s in streams].count('video') != 1 or [s.get('codec_type') for s in streams].count('audio') != 1:
        raise ValueError('expected exactly one audio and one video stream')
    frames = probe.get('frames', [])
    if any(not any(f.get('media_type') == kind for f in frames) for kind in ('audio', 'video')):
        raise ValueError('missing decoded frames')
    common = [FFMPEG, '-v', 'error', '-i', path]
    video = digest_stream(common + ['-map', '0:v:0', '-pix_fmt', 'yuv420p', '-f', 'framemd5', '-'])
    audio = digest_stream(common + ['-map', '0:a:0', '-c:a', 'pcm_s16le', '-f', 's16le', '-'])
    return {'streams': streams, 'frames': frames, 'video': video, 'audio': audio}


def manifest(path):
    result = json.loads(Path(path).read_text())
    if not isinstance(result, dict) or set(result) != CASES or not all(isinstance(p, str) and p for p in result.values()):
        raise ValueError(f'manifest must map exactly {sorted(CASES)} to media paths')
    return result


def main():
    if len(sys.argv) != 3:
        raise ValueError('usage: compare-media.py BASELINE.json CANDIDATE.json')
    left, right = manifest(sys.argv[1]), manifest(sys.argv[2])
    mismatches = []
    for case in sorted(CASES):
        try:
            baseline, candidate = inspect(left[case]), inspect(right[case])
            differences = [key for key in baseline if baseline[key] != candidate[key]]
            if differences:
                mismatches.append(case)
                print(f'MISMATCH {case}: {", ".join(differences)}')
            else:
                print(f'MATCH {case}')
        except (OSError, ValueError, subprocess.SubprocessError, json.JSONDecodeError) as error:
            mismatches.append(case)
            print(f'ERROR {case}: {error}', file=sys.stderr)
    return int(bool(mismatches))


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError, json.JSONDecodeError) as error:
        sys.exit(str(error))
