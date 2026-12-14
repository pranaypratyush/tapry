#!/usr/bin/env python3
"""Exercise the media comparator with real, tiny, lossless synthetic clips."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent
COMPARE = ROOT / 'compare-media.py'
CASES = ('rejoin', 'effects', 'boundaries', 'ties', 'labels', 'gaps', 'camera_aac', 'speaker_labels', 'endpoint_tie', 'timestamp_gap')

class ComparatorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.tmp.name)
        ffmpeg = os.environ.get('FFMPEG_PATH', 'ffmpeg')
        for name, color, freq in [('a', 'red', 440), ('video', 'blue', 440), ('audio', 'red', 880)]:
            subprocess.run([ffmpeg, '-v', 'error', '-y', '-f', 'lavfi', '-i', f'color={color}:s=32x32:r=4:d=1', '-f', 'lavfi', '-i', f'sine=frequency={freq}:sample_rate=8000:duration=1', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', '-shortest', str(cls.root / f'{name}.mkv')], check=True)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def invoke(self, left, right):
        for name, data in [('left', left), ('right', right)]:
            (self.root / f'{name}.json').write_text(json.dumps(data))
        return subprocess.run(['python3', '-I', str(COMPARE), str(self.root / 'left.json'), str(self.root / 'right.json')], capture_output=True, text=True)

    def manifest(self):
        return {case: str(self.root / 'a.mkv') for case in CASES}

    def test_identical(self):
        result = self.invoke(self.manifest(), self.manifest())
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)

    def test_rejects_picture_and_sound_mutations_in_each_case(self):
        for case in CASES:
            for mutation in ('video', 'audio'):
                with self.subTest(case=case, mutation=mutation):
                    right = self.manifest()
                    right[case] = str(self.root / f'{mutation}.mkv')
                    result = self.invoke(self.manifest(), right)
                    self.assertNotEqual(result.returncode, 0, result.stdout)
                    self.assertIn(case, result.stdout + result.stderr)

    def test_refuses_missing_and_invalid_cases(self):
        right = self.manifest()
        del right['ties']
        self.assertNotEqual(self.invoke(self.manifest(), right).returncode, 0)
        right = self.manifest()
        right['gaps'] = str(self.root / 'absent.mkv')
        self.assertNotEqual(self.invoke(self.manifest(), right).returncode, 0)

if __name__ == '__main__':
    unittest.main()
