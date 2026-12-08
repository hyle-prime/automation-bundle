#!/usr/bin/env python3

import hashlib
import json
import os
import re
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

HOST = os.environ.get('STRIPE_COUNTRY_HELPER_HOST', '127.0.0.1')
PORT = int(os.environ.get('STRIPE_COUNTRY_HELPER_PORT', '8765'))
ADDRESS_LINES_PER_BLOCK = 6
LINES_PER_BLOCK = ADDRESS_LINES_PER_BLOCK + 1
SCRIPT_TIMEOUT_SECONDS = int(os.environ.get('STRIPE_COUNTRY_HELPER_SCRIPT_TIMEOUT', '120'))
BASE_DIR = Path(os.environ.get('STRIPE_COUNTRY_HELPER_DIR', Path(__file__).resolve().parent)).resolve()
LOCK = threading.Lock()
QUEUE_TRANSACTION_JOURNAL = '.address_queue_transaction.json'

COUNTRIES = {
    'uzbekistan': {
        'label': 'Data File',
        'country_value': '',
        'file_name': 'UZBEKISTAN.txt',
        'script_name': 'UZBEKISTAN.py',
        'card_file_name': 'UZBEKISTAN_card.txt',
        'provenance_file_name': 'address_pattern_log.txt',
    },
}


class QueueError(Exception):
    pass


def split_lines(text: str) -> list[str]:
    normalized = text.replace('\r\n', '\n').replace('\r', '\n')
    lines = normalized.split('\n')
    while lines and lines[-1] == '':
        lines.pop()
    return lines


def ensure_country_file(country_key: str) -> Path:
    config = COUNTRIES[country_key]
    path = BASE_DIR / config['file_name']
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        with path.open('w', encoding='utf-8', newline='') as handle:
            handle.write('')
    return path


def read_country_file(country_key: str):
    path = ensure_country_file(country_key)
    with path.open('r', encoding='utf-8-sig', newline='') as handle:
        raw_text = handle.read()
    newline = '\r\n' if '\r\n' in raw_text else '\n'
    lines = split_lines(raw_text)
    return path, newline, lines


def _lines_text(lines: list[str], newline: str) -> str:
    return f"{newline.join(lines)}{newline}" if lines else ''


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = path.with_name(
        f'.{path.name}.{os.getpid()}.{threading.get_ident()}.tmp'
    )
    try:
        with temp_path.open('w', encoding='utf-8', newline='') as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, path)
    finally:
        try:
            temp_path.unlink()
        except FileNotFoundError:
            pass


def write_country_file(path: Path, lines: list[str], newline: str) -> None:
    next_text = f"{newline.join(lines)}{newline}" if lines else ''
    atomic_write_text(path, next_text)


def _read_queue_lines(path: Path) -> list[str]:
    if not path.is_file():
        return []
    with path.open('r', encoding='utf-8-sig', newline='') as handle:
        return split_lines(handle.read())


def _journal_path() -> Path:
    return BASE_DIR / QUEUE_TRANSACTION_JOURNAL


def recover_queue_transaction() -> bool:
    """Finish or roll back an interrupted two-file queue commit."""
    journal_path = _journal_path()
    if not journal_path.is_file():
        return False
    try:
        journal = json.loads(journal_path.read_text(encoding='utf-8-sig'))
    except (OSError, json.JSONDecodeError) as exc:
        raise QueueError(
            f'Address queue transaction journal is unreadable: {journal_path.name}'
        ) from exc

    required = {
        'schema_version', 'billing_file', 'provenance_file',
        'billing_newline', 'provenance_newline',
        'before_billing', 'before_provenance',
        'after_billing', 'after_provenance',
    }
    if not isinstance(journal, dict) or set(journal) != required or journal.get('schema_version') != 1:
        raise QueueError('Address queue transaction journal has an unsupported schema.')
    allowed_pairs = {
        (config['file_name'], config['provenance_file_name'])
        for config in COUNTRIES.values()
    }
    pair = (journal['billing_file'], journal['provenance_file'])
    if pair not in allowed_pairs:
        raise QueueError('Address queue transaction journal targets unexpected files.')
    list_keys = (
        'before_billing', 'before_provenance',
        'after_billing', 'after_provenance',
    )
    if any(
        not isinstance(journal[key], list)
        or any(not isinstance(line, str) for line in journal[key])
        for key in list_keys
    ):
        raise QueueError('Address queue transaction journal contains invalid queue data.')
    if journal['billing_newline'] not in ('\n', '\r\n') or journal['provenance_newline'] not in ('\n', '\r\n'):
        raise QueueError('Address queue transaction journal contains invalid newline metadata.')

    billing_path = BASE_DIR / journal['billing_file']
    provenance_path = BASE_DIR / journal['provenance_file']
    committed = (
        _read_queue_lines(billing_path) == journal['after_billing']
        and _read_queue_lines(provenance_path) == journal['after_provenance']
    )
    if not committed:
        write_country_file(
            billing_path,
            journal['before_billing'],
            journal['billing_newline'],
        )
        write_country_file(
            provenance_path,
            journal['before_provenance'],
            journal['provenance_newline'],
        )
    journal_path.unlink()
    return True


def commit_queue_transaction(
    config: dict,
    billing_path: Path,
    billing_newline: str,
    before_billing: list[str],
    after_billing: list[str],
    provenance_path: Path,
    provenance_newline: str,
    before_provenance: list[str],
    after_provenance: list[str],
) -> None:
    journal = {
        'schema_version': 1,
        'billing_file': config['file_name'],
        'provenance_file': config['provenance_file_name'],
        'billing_newline': billing_newline,
        'provenance_newline': provenance_newline,
        'before_billing': before_billing,
        'before_provenance': before_provenance,
        'after_billing': after_billing,
        'after_provenance': after_provenance,
    }
    atomic_write_text(
        _journal_path(),
        json.dumps(journal, ensure_ascii=False, separators=(',', ':')),
    )
    try:
        write_country_file(provenance_path, after_provenance, provenance_newline)
        write_country_file(billing_path, after_billing, billing_newline)
    except Exception:
        recover_queue_transaction()
        raise
    _journal_path().unlink()


def address_block_sha256(lines: list[str]) -> str:
    if len(lines) != LINES_PER_BLOCK:
        raise QueueError(
            f'Address block must contain exactly {LINES_PER_BLOCK} lines.'
        )
    if any(not line or '\r' in line or '\n' in line for line in lines):
        raise QueueError('Address block contains an empty or multiline field.')
    payload = ('\n'.join(lines) + '\n').encode('utf-8')
    return hashlib.sha256(payload).hexdigest()


def read_and_validate_provenance(
    config: dict,
    billing_lines: list[str],
) -> tuple[Path, str, list[str]]:
    if len(billing_lines) % LINES_PER_BLOCK != 0:
        raise QueueError(
            f"{config['file_name']} has {len(billing_lines)} line(s); "
            f'expected a multiple of {LINES_PER_BLOCK}.'
        )

    provenance_path = BASE_DIR / config['provenance_file_name']
    if not provenance_path.is_file():
        raise QueueError(
            f'Address provenance not found: {provenance_path.name}'
        )
    with provenance_path.open('r', encoding='utf-8-sig', newline='') as handle:
        raw_text = handle.read()
    newline = '\r\n' if '\r\n' in raw_text else '\n'
    provenance_lines = split_lines(raw_text)
    expected_rows = len(billing_lines) // LINES_PER_BLOCK
    if len(provenance_lines) != expected_rows:
        raise QueueError(
            f'Provenance has {len(provenance_lines)} row(s); '
            f'expected {expected_rows} for the address queue.'
        )

    try:
        first = json.loads(provenance_lines[0])
    except (IndexError, json.JSONDecodeError) as exc:
        raise QueueError(
            'First provenance row is not valid JSON. Regenerate the address queue.'
        ) from exc
    if not isinstance(first, dict) or first.get('schema_version') != 2:
        raise QueueError('Unsupported provenance schema_version.')
    if first.get('data_kind') != 'synthetic_consistent':
        raise QueueError('Unsupported provenance data_kind.')
    if re.fullmatch(
        r'syn-[0-9a-f]{16}-[0-9]{5,}',
        str(first.get('record_id', '')),
    ) is None:
        raise QueueError('Provenance record_id is invalid.')
    expected_hash = str(first.get('block_sha256', ''))
    if re.fullmatch(r'[0-9a-f]{64}', expected_hash) is None:
        raise QueueError('Provenance block_sha256 is invalid.')
    if re.fullmatch(r'[0-9]+', str(first.get('seed', ''))) is None:
        raise QueueError('Provenance seed is invalid.')
    if re.fullmatch(r'[UR][0-9]_[A-Z0-9_]+', str(first.get('pattern', ''))) is None:
        raise QueueError('Provenance pattern is invalid.')
    if re.fullmatch(r'[0-9]{6}', str(first.get('location_code', ''))) is None:
        raise QueueError('Provenance location_code is invalid.')
    if re.fullmatch(r'[0-9a-f]{64}', str(first.get('catalog_sha256', ''))) is None:
        raise QueueError('Provenance catalog_sha256 is invalid.')
    sequence = first.get('sequence')
    if isinstance(sequence, bool) or not isinstance(sequence, int) or sequence <= 0:
        raise QueueError('Provenance sequence is invalid.')

    actual_hash = address_block_sha256(billing_lines[:LINES_PER_BLOCK])
    if actual_hash != expected_hash:
        raise QueueError(
            'First provenance row does not match the first seven-line address block.'
        )

    return provenance_path, newline, provenance_lines


def build_country_snapshot(country_key: str) -> dict:
    path, _, lines = read_country_file(country_key)
    config = COUNTRIES[country_key]
    remaining_lines = len(lines)
    return {
        'label': config['label'],
        'countryValue': config['country_value'],
        'fileName': config['file_name'],
        'filePath': str(path),
        'scriptName': config['script_name'],
        'cardFileName': config['card_file_name'],
        'remainingLines': remaining_lines,
        'remainingEntries': remaining_lines // LINES_PER_BLOCK,
    }


def build_all_country_snapshots() -> dict:
    return {country_key: build_country_snapshot(country_key) for country_key in COUNTRIES}


def read_card_file(card_path: Path) -> str:
    if not card_path.exists():
        raise QueueError(f'Card file was not created: {card_path.name}')

    with card_path.open('r', encoding='utf-8-sig', newline='') as handle:
        raw_text = handle.read()

    return raw_text.replace('\r\n', '\n').replace('\r', '\n').rstrip('\n')


def run_country_script(country_key: str) -> dict:
    config = COUNTRIES[country_key]
    script_path = BASE_DIR / config['script_name']
    card_path = BASE_DIR / config['card_file_name']

    if not script_path.exists():
        raise QueueError(f'Python script not found: {config["script_name"]}')

    child_env = os.environ.copy()
    child_env['PYTHONIOENCODING'] = 'utf-8'
    child_env['PYTHONUTF8'] = '1'
    child_env['PYTHONDONTWRITEBYTECODE'] = '1'

    try:
        completed = subprocess.run(
            [sys.executable, str(script_path)],
            cwd=str(BASE_DIR),
            capture_output=True,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=SCRIPT_TIMEOUT_SECONDS,
            check=False,
            env=child_env,
        )
    except subprocess.TimeoutExpired as exc:
        raise QueueError(
            f'{config["script_name"]} timed out after {SCRIPT_TIMEOUT_SECONDS} second(s).'
        ) from exc

    stdout = completed.stdout.strip()
    stderr = completed.stderr.strip()

    if completed.returncode != 0:
        detail = stderr or stdout or f'exit code {completed.returncode}'
        raise QueueError(f'{config["script_name"]} failed: {detail}')

    card_text = read_card_file(card_path)

    return {
        'scriptName': config['script_name'],
        'cardFileName': config['card_file_name'],
        'cardFilePath': str(card_path),
        'cardText': card_text,
        'stdout': stdout,
        'stderr': stderr,
    }


def consume_country(country_key: str) -> dict:
    if country_key not in COUNTRIES:
        raise QueueError(f'Unknown country key: {country_key}')

    with LOCK:
        recover_queue_transaction()
        path, newline, lines = read_country_file(country_key)
        config = COUNTRIES[country_key]
        if len(lines) < LINES_PER_BLOCK:
            raise QueueError(
                f"{config['file_name']} only has {len(lines)} line(s) left. Need at least {LINES_PER_BLOCK} lines: country plus {ADDRESS_LINES_PER_BLOCK} address lines."
            )

        selected_lines = lines[:LINES_PER_BLOCK]
        country_value = selected_lines[0].strip()
        if not country_value:
            raise QueueError(f"{config['file_name']} has an empty country line.")
        provenance_path, provenance_newline, provenance_lines = (
            read_and_validate_provenance(config, lines)
        )
        address_lines = selected_lines[1:]
        remaining_lines = lines[LINES_PER_BLOCK:]
        remaining_provenance_lines = provenance_lines[1:]
        script_result = run_country_script(country_key)
        commit_queue_transaction(
            config,
            path,
            newline,
            lines,
            remaining_lines,
            provenance_path,
            provenance_newline,
            provenance_lines,
            remaining_provenance_lines,
        )
        snapshots = build_all_country_snapshots()
        current = snapshots[country_key]

    return {
        'ok': True,
        'countryKey': country_key,
        'countryLabel': country_value,
        'countryValue': country_value,
        'billingLines': address_lines,
        'billingText': '\n'.join(address_lines),
        'cardText': script_result['cardText'],
        'scriptName': script_result['scriptName'],
        'cardFileName': script_result['cardFileName'],
        'cardFilePath': script_result['cardFilePath'],
        'scriptStdout': script_result['stdout'],
        'scriptStderr': script_result['stderr'],
        'fileName': current['fileName'],
        'remainingLines': current['remainingLines'],
        'remainingEntries': current['remainingEntries'],
        'countryFiles': snapshots,
    }


class CountryQueueHandler(BaseHTTPRequestHandler):
    server_version = 'CountryQueueHelper/1.0'

    def log_message(self, fmt: str, *args) -> None:
        print(f"[country-helper] {self.address_string()} - {fmt % args}")

    def _send_cors_headers(self) -> None:
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Access-Control-Allow-Private-Network', 'true')

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self._send_cors_headers()
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict:
        length = int(self.headers.get('Content-Length', '0'))
        raw_body = self.rfile.read(length) if length > 0 else b''
        if not raw_body:
            return {}

        try:
            return json.loads(raw_body.decode('utf-8'))
        except json.JSONDecodeError as exc:
            raise QueueError(f'Invalid JSON body: {exc.msg}') from exc

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def do_GET(self) -> None:
        path = urlparse(self.path).path

        if path in ('/', '/health', '/status'):
            self._send_json(200, {
                'ok': True,
                'helper': 'country-queue',
                'baseDir': str(BASE_DIR),
                'countryFiles': build_all_country_snapshots(),
            })
            return

        self._send_json(404, {'ok': False, 'error': f'Unknown endpoint: {path}'})

    def do_POST(self) -> None:
        path = urlparse(self.path).path

        try:
            payload = self._read_json_body()
            if path == '/consume':
                country_key = str(payload.get('countryKey', '')).strip().lower()
                if not country_key:
                    raise QueueError('countryKey is required.')
                self._send_json(200, consume_country(country_key))
                return

            self._send_json(404, {'ok': False, 'error': f'Unknown endpoint: {path}'})
        except QueueError as exc:
            self._send_json(400, {'ok': False, 'error': str(exc)})
        except Exception as exc:  # pragma: no cover - defensive runtime guard
            self._send_json(500, {'ok': False, 'error': str(exc)})


def main() -> None:
    print('[country-helper] Starting local queue helper')
    print(f'[country-helper] Base directory: {BASE_DIR}')
    print(f'[country-helper] Listening on http://{HOST}:{PORT}')
    print('[country-helper] Press Ctrl+C to stop')

    server = ThreadingHTTPServer((HOST, PORT), CountryQueueHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\n[country-helper] Stopping helper...')
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
