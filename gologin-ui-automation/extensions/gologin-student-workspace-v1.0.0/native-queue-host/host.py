"""Native Messaging stdio entry point; intentionally prints no diagnostics/PII."""
import json
import os
from pathlib import Path
import re
import struct
import sys

sys.dont_write_bytecode = True
from queue_store import QueueStore, SOURCE, application_data_dir


def exact_read(stream, count):
    data = bytearray()
    while len(data) < count:
        part = stream.read(count - len(data))
        if not part:
            raise EOFError()
        data.extend(part)
    return data


def main(manifest_path=None, store_factory=None):
    if os.name == 'nt':
        import msvcrt
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    try:
        manifest = json.loads((manifest_path or (Path(__file__).parent / 'com.local.student_queue_bridge.json')).read_text(encoding='utf-8-sig'))
        origin = sys.argv[1] if len(sys.argv) > 1 else ''
        if not re.fullmatch(r'chrome-extension://[a-p]{32}/', origin) or manifest['allowed_origins'] != [origin]:
            return 1
        store = store_factory() if store_factory else QueueStore(SOURCE, application_data_dir())
        while True:
            size = struct.unpack('<I', exact_read(sys.stdin.buffer, 4))[0]
            if not 0 < size <= 65536:
                return 1
            try:
                request = json.loads(exact_read(sys.stdin.buffer, size))
                result = store.dispatch(request)
            except (ValueError, UnicodeDecodeError):
                result = {'request_id': None, 'ok': False, 'error': {'code': 'INVALID_JSON'}}
            encoded = json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            if len(encoded) > 1024 * 1024:
                return 1
            sys.stdout.buffer.write(struct.pack('<I', len(encoded)) + encoded)
            sys.stdout.buffer.flush()
    except EOFError:
        return 0
    except Exception:
        # Native host errors remain opaque codes; never emit payloads/tracebacks.
        return 1


if __name__ == '__main__':
    sys.exit(main())
