from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch


MODULE_ROOT = Path(__file__).resolve().parents[1]
if str(MODULE_ROOT) not in sys.path:
    sys.path.insert(0, str(MODULE_ROOT))

import portable_paths


class PortablePathTests(unittest.TestCase):
    def test_module_file_is_anchored_to_uzebekistan(self) -> None:
        self.assertEqual(
            portable_paths.module_file("UZBEKISTAN.txt"),
            MODULE_ROOT / "UZBEKISTAN.txt",
        )

    def test_results_file_defaults_to_chkrr_sibling(self) -> None:
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("SAF_RESULTS_CARD_FILE", None)
            self.assertEqual(
                portable_paths.results_card_file(),
                MODULE_ROOT.parent / "chkrr" / "chrome-extension-project" / "results.txt",
            )

    def test_relative_results_override_uses_bundle_root(self) -> None:
        with patch.dict(os.environ, {"SAF_RESULTS_CARD_FILE": "shared data/cards.txt"}):
            self.assertEqual(
                portable_paths.results_card_file(),
                (MODULE_ROOT.parent / "shared data" / "cards.txt").resolve(strict=False),
            )

    def test_absolute_results_override_is_preserved(self) -> None:
        configured = (MODULE_ROOT / "custom-results.txt").resolve(strict=False)
        with patch.dict(os.environ, {"SAF_RESULTS_CARD_FILE": str(configured)}):
            self.assertEqual(portable_paths.results_card_file(), configured)


if __name__ == "__main__":
    unittest.main()
