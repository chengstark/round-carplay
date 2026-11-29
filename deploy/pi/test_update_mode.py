import contextlib
import importlib.util
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('update_mode', Path(__file__).with_name('update.py'))
update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update)


class InternetUpdateTests(unittest.TestCase):
    def test_paused_carplay_is_healthy_and_remains_stopped_after_update(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            previous = root / 'releases/old'; previous.mkdir(parents=True)
            candidate = root / 'releases/new'; candidate.mkdir()
            (root / 'current').symlink_to(previous)
            pending = root / 'pending-update.json'
            pending.write_text(json.dumps({'candidate': str(candidate), 'version': 'v3-new', 'automatic': True}))
            marker = root / 'internet-mode'; marker.touch()
            with patch.object(update, 'INTERNET_MODE', marker), \
                 patch.object(update, 'as_user', side_effect=lambda account: contextlib.nullcontext()), \
                 patch.object(update, 'systemctl') as systemctl, \
                 patch.object(update, 'service_active', return_value=False), \
                 patch.object(update, 'backend_health', return_value=True), \
                 patch.object(update.urllib.request, 'urlopen') as api, \
                 patch.object(update.time, 'sleep'):
                update.apply(root, SimpleNamespace())
            api.assert_not_called()
            self.assertEqual((root / 'current').resolve(), candidate)
            self.assertFalse(pending.exists())
            self.assertEqual(json.loads((root / 'update-result.json').read_text())['state'], 'success')
            checks = [c.args for c in systemctl.call_args_list if c.args[:2] == ('is-active', '--quiet')]
            self.assertEqual(checks, [('is-active', '--quiet', *update.SERVICES[1:])])
