from __future__ import annotations

import os
from pathlib import Path


MODULE_ROOT = Path(__file__).resolve().parent
BUNDLE_ROOT = MODULE_ROOT.parent


def module_file(name: str) -> Path:
    """Return a file path anchored to the Uzebekistan module."""
    return (MODULE_ROOT / name).resolve(strict=False)


def bundle_file(relative_path: str | Path) -> Path:
    """Return a path anchored to the bundle root."""
    return (BUNDLE_ROOT / relative_path).resolve(strict=False)


def results_card_file() -> Path:
    """Resolve the shared chkrr results file without using the process CWD."""
    configured = os.environ.get("SAF_RESULTS_CARD_FILE", "").strip()
    if configured:
        candidate = Path(configured).expanduser()
        if not candidate.is_absolute():
            candidate = BUNDLE_ROOT / candidate
        return candidate.resolve(strict=False)
    return bundle_file(Path("chkrr") / "chrome-extension-project" / "results.txt")
