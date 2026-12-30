r"""
audit_cards.py - kiểm toán file cục bộ, Python >= 3.10 và NumPy >= 1.22.

Chạy mặc định/F5:
    python audit_cards.py

Đổi đường dẫn:
    python audit_cards.py --input "duong_dan/success_card.txt"

Chỉ đọc dữ liệu; không sinh số thẻ hoặc gọi dịch vụ thanh toán.
"""
from __future__ import annotations

import argparse
import codecs
import hashlib
import json
import math
import os
import re
import sys
import tempfile
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import lru_cache
from itertools import pairwise
from pathlib import Path
from typing import NamedTuple

import numpy as np

INPUT_FILE = r"C:\New_folder\Code\python\Uzebekistan\success_card.txt"
M = 10
K = 7
SPACE_SIZE = M ** K
ALPHAS = (1.0, 0.5)
MIN_N = 10

# Fullmatch; ASCII digits; grouped PAN or compact PAN followed by MM/YY.
LINE_RE = re.compile(
    r"(?P<pan>[0-9]{16}|[0-9]{4}(?:[ \t]+[0-9]{4}){3})"
    r"[ \t]+(?P<mm>[0-9]{2})/(?P<yy>[0-9]{2})"
)


class CardRecord(NamedTuple):
    pan: str
    mm: int
    yy: int
    line: int


@dataclass
class ParsedFile:
    cards: list[CardRecord]
    stats: dict
    sha256: str


def parse_file(path: str | Path) -> ParsedFile:
    """Đọc một lượt; không âm thầm bỏ byte lỗi hoặc lưu nội dung dòng hỏng."""
    cards = []
    reasons = Counter()
    examples = []
    total_lines = blank_lines = 0
    digest = hashlib.sha256()

    def reject(number: int, reason: str) -> None:
        reasons[reason] += 1
        if len(examples) < 20:
            examples.append({"line": number, "reason": reason})

    with Path(path).open("rb") as source:
        for number, raw in enumerate(source, start=1):
            total_lines = number
            digest.update(raw)
            if number == 1 and raw.startswith(codecs.BOM_UTF8):
                raw = raw[len(codecs.BOM_UTF8):]
            try:
                text = raw.decode("utf-8", errors="strict").strip()
            except UnicodeDecodeError:
                reject(number, "invalid_utf8")
                continue
            if not text:
                blank_lines += 1
                continue
            match = LINE_RE.fullmatch(text)
            if match is None:
                reject(number, "invalid_format")
                continue
            mm = int(match["mm"])
            if not 1 <= mm <= 12:
                reject(number, "invalid_month")
                continue
            pan = re.sub(r"[ \t]+", "", match["pan"])
            cards.append(CardRecord(pan, mm, int(match["yy"]), number))

    return ParsedFile(
        cards=cards,
        stats={
            "physical_lines": total_lines,
            "blank_lines": blank_lines,
            "parsed_lines": len(cards),
            "rejected_lines": sum(reasons.values()),
            "rejection_reasons": dict(reasons),
            "rejected_examples": examples,
            "example_limit": 20,
        },
        sha256=digest.hexdigest(),
    )


def luhn_ok(pan: str) -> bool:
    """Chỉ kiểm tra chuỗi 16 chữ số ASCII; chuỗi rỗng không hợp lệ."""
    if not isinstance(pan, str) or len(pan) != 16:
        return False
    if any(ch < "0" or ch > "9" for ch in pan):
        return False
    total = 0
    for index, ch in enumerate(reversed(pan)):
        digit = ord(ch) - 48
        if index % 2:
            digit = 2 * digit - (9 if digit >= 5 else 0)
        total += digit
    return total % 10 == 0

