"""Integration test for the Windows native host, using an isolated skin folder."""
import datetime as dt
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]

@unittest.skipUnless(os.name == 'nt', 'Windows native messaging host')
class GeminiNativeHost(unittest.TestCase):
    def test_live_cached_and_unavailable_timestamps(self):
        now = int(dt.datetime.now(dt.timezone.utc).timestamp()) - 5
        timestamp = dt.datetime.fromtimestamp(now, dt.timezone.utc).isoformat()
        with tempfile.TemporaryDirectory(prefix='prism-host-test-') as folder:
            base = Path(folder)
            skin = base / 'Skins'
            resource = skin / 'Prism' / '@Resources'
            resource.mkdir(parents=True)
            app = base / 'AppData'
            (app / 'Rainmeter').mkdir(parents=True)
            (app / 'Rainmeter' / 'Rainmeter.ini').write_text(
                '[Rainmeter]\nSkinPath=' + str(skin) + '\n', encoding='utf-16')
            env = {**os.environ, 'APPDATA': str(app), 'USERPROFILE': str(base)}
            powershell = str(Path(os.environ['SystemRoot']) / 'System32' / 'WindowsPowerShell' / 'v1.0' / 'powershell.exe')
            for age, stale, available, error, legacy in [
                (120, 0, 1, None, False),
                (2400, 1, 1, 'Network request failed', False),
                (3700, 0, 0, 'Request timeout', False),
                (840, 1, 1, None, True),
            ]:
                result = {'Connected': 1, 'PlanName': 'Pro', 'HasUsageData': available,
                          'Stale': stale, 'SessionPercent': 9 if available else 0,
                          'WeeklyPercent': 3 if available else 0, 'AgeSeconds': age}
                if not legacy:
                    result['UsageUpdatedEpoch'] = now - age
                if error:
                    result['UsageError'] = error
                payload = {k: {} for k in ('claude', 'chatgpt', 'gemini', 'claudeApi', 'chatgptApi', 'geminiApi')}
                payload.update(timestamp=timestamp, gemini=result)
                body = json.dumps(payload).encode()
                proc = subprocess.run(
                    [powershell, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
                     str(ROOT / 'Setup' / 'NativeHost.ps1')],
                    input=struct.pack('<I', len(body)) + body, capture_output=True,
                    env=env, timeout=20, check=True)
                size = struct.unpack('<I', proc.stdout[:4])[0]
                reply = json.loads(proc.stdout[4:4+size])
                self.assertTrue(reply['ok'], reply)
                values = dict(line.split('=', 1) for line in
                              (resource / 'ConsumerData.inc').read_text(encoding='utf-16').splitlines()
                              if line and not line.startswith((';', '[')) and '=' in line)
                self.assertEqual(values['GeminiUsageUpdatedEpoch'], str(now - age))
                self.assertEqual(values['GeminiUsageStale'], str(stale))
                self.assertEqual(values['GeminiHasUsageData'], str(available))
                self.assertEqual(values['GeminiUsageError'], error or 'Usage unavailable')
                self.assertEqual(values['ConsumerLastUpdatedEpoch'], str(now))

if __name__ == '__main__':
    unittest.main()
