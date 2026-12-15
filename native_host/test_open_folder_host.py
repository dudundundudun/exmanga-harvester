import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

# Импортируем open_folder_host из той же директории native_host/
HOST_DIR = os.path.dirname(os.path.abspath(__file__))
if HOST_DIR not in sys.path:
    sys.path.insert(0, HOST_DIR)

import open_folder_host as host  # noqa: E402


class TestResolveSafeTarget(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mhs_host_test_")
        self.manga_dir = os.path.join(self.tmp, "Manga", "Series A")
        os.makedirs(self.manga_dir, exist_ok=True)
        self.cbz_path = os.path.join(self.manga_dir, "Vol. 1 Ch. 1 [RU] [Team].cbz")
        with open(self.cbz_path, "wb") as f:
            f.write(b"PK\x03\x04test")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_existing_directory(self):
        target, is_file, err = host.resolve_safe_target(self.tmp, "Manga/Series A")
        self.assertIsNone(err)
        self.assertFalse(is_file)
        self.assertEqual(os.path.normcase(target), os.path.normcase(self.manga_dir))

    def test_existing_archive_file(self):
        target, is_file, err = host.resolve_safe_target(
            self.tmp, "Manga/Series A/Vol. 1 Ch. 1 [RU] [Team].cbz"
        )
        self.assertIsNone(err)
        self.assertTrue(is_file)
        self.assertEqual(os.path.normcase(target), os.path.normcase(self.cbz_path))

    def test_missing_file_falls_back_to_nearest_existing_parent(self):
        target, is_file, err = host.resolve_safe_target(
            self.tmp, "Manga/Series A/deleted_archive.cbz"
        )
        self.assertIsNone(err)
        self.assertFalse(is_file)
        self.assertEqual(os.path.normcase(target), os.path.normcase(self.manga_dir))

    def test_missing_nested_dir_falls_back_to_base(self):
        target, is_file, err = host.resolve_safe_target(
            self.tmp, "NonExistentA/NonExistentB"
        )
        self.assertIsNone(err)
        self.assertFalse(is_file)
        self.assertEqual(os.path.normcase(target), os.path.normcase(os.path.abspath(self.tmp)))

    def test_blocks_path_traversal_outside_base(self):
        # ".." фильтруются на уровне сегментов (безопасный фоллбэк внутри base)
        target, is_file, err = host.resolve_safe_target(self.tmp, "../../Windows/System32")
        self.assertIsNone(err)
        base_abs = os.path.normcase(os.path.abspath(self.tmp))
        self.assertTrue(os.path.normcase(target).startswith(base_abs))

    def test_missing_base_dir_returns_error(self):
        missing = os.path.join(self.tmp, "no_such_base_dir")
        target, is_file, err = host.resolve_safe_target(missing, "")
        self.assertIsNone(target)
        self.assertFalse(is_file)
        self.assertIsNotNone(err)


class TestLocateFolderByMarker(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mhs_locate_test_")
        self.root_noise = os.path.join(self.tmp, "RootNoise")
        self.root_target = os.path.join(self.tmp, "RootTarget")
        os.makedirs(self.root_noise, exist_ok=True)
        os.makedirs(self.root_target, exist_ok=True)

        # Заполняем первый корень шумовыми папками
        for i in range(120):
            os.makedirs(os.path.join(self.root_noise, f"noise_{i:03d}"), exist_ok=True)

        # Целевая папка на глубине 4 внутри второго корня (L1/L2/L3/TargetManga)
        self.target_dir = os.path.join(self.root_target, "Media", "Comics", "Library", "TargetManga")
        os.makedirs(self.target_dir, exist_ok=True)
        self.marker_name = ".mhs_marker_test_12345.tmp"
        with open(os.path.join(self.target_dir, self.marker_name), "w", encoding="utf-8") as f:
            f.write("ok")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_finds_depth4_folder_across_multiple_roots(self):
        with mock.patch.object(host.os.path, "expanduser", return_value=os.path.join(self.tmp, "__no_home__")), \
             mock.patch.object(host.os, "name", "posix"):
            found = host.locate_folder_by_marker(
                "TargetManga",
                self.marker_name,
                hint_roots=[self.root_noise, self.root_target],
            )
        self.assertIsNotNone(found)
        self.assertEqual(os.path.normcase(found), os.path.normcase(self.target_dir))

    def test_returns_none_for_wrong_marker(self):
        with mock.patch.object(host.os.path, "expanduser", return_value=os.path.join(self.tmp, "__no_home__")), \
             mock.patch.object(host.os, "name", "posix"):
            found = host.locate_folder_by_marker(
                "TargetManga",
                ".wrong_marker.tmp",
                hint_roots=[self.root_target],
            )
        self.assertIsNone(found)

    def test_rejects_traversal_in_marker_name(self):
        self.assertIsNone(host.locate_folder_by_marker("TargetManga", "../evil.tmp"))
        self.assertIsNone(host.locate_folder_by_marker("TargetManga", "sub\\evil.tmp"))


class TestNativeMessagingStdio(unittest.TestCase):
    def _call_host(self, payload: dict) -> dict:
        raw = json.dumps(payload).encode("utf-8")
        framed = struct.pack("<I", len(raw)) + raw
        proc = subprocess.run(
            [sys.executable, os.path.join(HOST_DIR, "open_folder_host.py")],
            input=framed,
            capture_output=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr.decode("utf-8", "replace"))
        self.assertGreaterEqual(len(proc.stdout), 4)
        resp_len = struct.unpack("<I", proc.stdout[:4])[0]
        resp_bytes = proc.stdout[4 : 4 + resp_len]
        return json.loads(resp_bytes.decode("utf-8"))

    def test_ping_response(self):
        res = self._call_host({"action": "ping"})
        self.assertTrue(res.get("ok"))
        self.assertEqual(res.get("version"), "2.3.0")

    def test_unknown_action_returns_error(self):
        res = self._call_host({"action": "non_existent_action"})
        self.assertFalse(res.get("ok"))
        self.assertIn("Unknown action", res.get("error", ""))

    def test_powershell_fallback_has_topmost_and_dispose(self):
        with open(os.path.join(HOST_DIR, "open_folder_host.py"), "r", encoding="utf-8") as f:
            src = f.read()
        self.assertIn("$f.TopMost = $true", src)
        self.assertIn("$d.ShowDialog($f)", src)
        self.assertIn("$f.Dispose()", src)


if __name__ == "__main__":
    unittest.main()
