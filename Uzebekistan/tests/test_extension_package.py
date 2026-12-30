import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]

class ExtensionPackageTests(unittest.TestCase):
    def test_manifest_references_exist(self):
        m = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8-sig"))
        paths = [m["options_ui"]["page"], m["background"]["service_worker"], m["action"]["default_popup"]]
        for entry in m.get("content_scripts", []):
            paths.extend(entry.get("js", []))
            paths.extend(entry.get("css", []))
        for path in paths:
            with self.subTest(path=path):
                self.assertTrue((ROOT / path).is_file())

    def test_options_page_dependencies_exist(self):
        page = ROOT / "noi-status/index.html"
        refs = re.findall(r'(?:src|href)="([^"]+)"', page.read_text(encoding="utf8"))
        self.assertEqual(set(refs), {"ready.js", "view.js", "view.css"})
        for ref in refs:
            self.assertTrue((page.parent / ref).is_file())

    def test_archive_preserves_nested_files_and_bytes(self):
        m = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8-sig"))
        with zipfile.ZipFile(ROOT / "build" / ("Uzebekistan-" + m["version"] + ".zip")) as z:
            self.assertIn("noi-status/index.html", z.namelist())
            self.assertEqual(len(z.namelist()), len(set(z.namelist())))
            for name in z.namelist():
                self.assertEqual(z.read(name), (ROOT / name).read_bytes(), name)
                self.assertTrue(name.endswith((".js", ".json", ".html", ".css", ".png")))

    def test_missing_options_page_fails_before_touching_output(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            shutil.copy2(ROOT / "build-extension.ps1", root / "build-extension.ps1")
            shutil.copy2(ROOT / "extension-assets.json", root / "extension-assets.json")
            for source in (ROOT / "build/extension").rglob("*"):
                if not source.is_file():
                    continue
                rel = source.relative_to(ROOT / "build/extension")
                if rel.as_posix() == "noi-status/index.html":
                    continue
                dest = root / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, dest)
            output = root / "build/extension"
            output.mkdir(parents=True)
            sentinel = output / "manifest.json"
            sentinel.write_bytes(b"preserve-output")
            archive = root / "build/previous.zip"
            archive.write_bytes(b"preserve-archive")
            result = subprocess.run(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(root / "build-extension.ps1"), "-ArchivePath", str(archive)], capture_output=True, timeout=60)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"Missing browser asset: noi-status/index.html", result.stderr)
            self.assertEqual(sentinel.read_bytes(), b"preserve-output")
            self.assertEqual(archive.read_bytes(), b"preserve-archive")

    def test_packaged_javascript_syntax(self):
        for script in (ROOT / "build/extension").rglob("*.js"):
            with self.subTest(script=script.name):
                result = subprocess.run(["node", "--check", str(script)], capture_output=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))

if __name__ == "__main__":
    unittest.main()
