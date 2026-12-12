import hashlib
from io import BytesIO
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from sources import obtain


class SourceTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'sample'
        self.item = {'size': 4, 'sha256': hashlib.sha256(b'data').hexdigest()}

    def fetch(self, check=False):
        obtain(self.path, self.item, 'https://example.invalid/file', check)

    @patch('sources.urllib.request.urlopen')
    def test_offline_never_fetches_or_repairs(self, opening):
        with self.assertRaises(FileNotFoundError):
            self.fetch(True)
        for content in (b'dat', b'fake'):
            self.path.write_bytes(content)
            with self.assertRaises(ValueError):
                self.fetch()
        opening.assert_not_called()

    @patch('sources.urllib.request.urlopen')
    def test_publish_only_after_verification_and_reuse(self, opening):
        for body in (b'junk', b'data'):
            response = BytesIO(body)
            response.status = 200
            response.geturl = lambda: 'https://example.invalid/file'
            opening.return_value = response
            if body == b'junk':
                with self.assertRaises(ValueError):
                    self.fetch()
                self.assertFalse(self.path.exists())
            else:
                self.fetch()
        self.fetch(True)
        self.fetch()
        self.assertEqual(opening.call_count, 2)


if __name__ == '__main__':
    unittest.main()
