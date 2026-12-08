"""Student queue only. No dependency on any document/PDF service.

All cooperating hosts take the same OS lock before SQLite or source access.
An intent containing hashes/IDs only bridges SQLite and atomic file replacement.
"""
import calendar
from collections import defaultdict
import contextlib
import ctypes
import datetime
import hashlib
import json
import os
from pathlib import Path
import secrets
import sqlite3
import time
import uuid

# The packaged host remains inside the bundle, next to gologin-ui-automation.
SOURCE = Path(__file__).resolve().parents[4] / 'Uzebekistan' / 'Student_info.txt'
LEASE_SECONDS = 300  # Exceeds the bounded PDF request timeout plus queue timeout.


class QueueError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def valid_uuid(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value.lower()
    except (ValueError, AttributeError):
        return False


@contextlib.contextmanager
def exclusive_lock(path):
    """A process lock, not merely a thread lock. Never unlinks a live lock file."""
    with open(path, 'a+b') as handle:
        handle.seek(0, 2)
        if handle.tell() == 0:
            handle.write(b'0')
            handle.flush()
        deadline = time.monotonic() + 30
        if os.name == 'nt':
            import msvcrt
            while True:
                try:
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise QueueError('QUEUE_BUSY')
                    time.sleep(.025)
            try:
                yield
            finally:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            while True:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise QueueError('QUEUE_BUSY')
                    time.sleep(.025)
            try:
                yield
            finally:
                fcntl.flock(handle, fcntl.LOCK_UN)


@contextlib.contextmanager
def guarded_source(path):
    """Windows byte-range lock denies concurrent readers/writers during replacement.

External editors must be stopped during queue use. Every replacement is also
checked against the tracked hash; uncooperative external renames cannot form a
transaction with our database and must not be used concurrently.
"""
    if os.name != 'nt':
        with open(path, 'rb') as handle:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX)
            yield handle
        return
    import msvcrt
    from ctypes import wintypes
    api = ctypes.WinDLL('kernel32', use_last_error=True)
    api.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                              ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    api.CreateFileW.restype = wintypes.HANDLE
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    h = api.CreateFileW(str(path), 0x80000000, 0x1 | 0x2 | 0x4, None, 3, 0x80, None)
    if h == ctypes.c_void_p(-1).value:
        raise QueueError('SOURCE_LOCKED')
    try:
        fd = msvcrt.open_osfhandle(h, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        api.CloseHandle(h)
        raise
    with os.fdopen(fd, 'rb') as handle:
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 0x7fffffff)
        except OSError:
            raise QueueError('SOURCE_LOCKED') from None
        try:
            yield handle
        finally:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 0x7fffffff)


def parse_source(data):
    bom = b'\xef\xbb\xbf' if data.startswith(b'\xef\xbb\xbf') else b''
    body = data[len(bom):]
    lines = body.splitlines(keepends=True)
    # The final separator may be implicit at EOF. Never add bytes to the source
    # or relax interior separators/field validation; raw block hashes must still
    # describe the exact original bytes for safe completion and crash recovery.
    if len(lines) % 8 not in (0, 7):
        raise QueueError('SOURCE_FORMAT')
    records = []
    months = {name.lower(): i for i, name in enumerate(calendar.month_name) if i}
    months.update({name.lower(): i for i, name in enumerate(calendar.month_abbr) if i})
    for offset in range(0, len(lines), 8):
        block = lines[offset:offset + 8]
        if len(block) == 7:
            block.append(b'')
        if block[7].strip():
            raise QueueError('SOURCE_FORMAT')
        try:
            values = [line.rstrip(b'\r\n').decode('utf-8').strip() for line in block[:6]]
            if any(not v or len(v) > 500 or any(ord(c) < 32 for c in v) for v in values):
                raise ValueError()
            month = int(values[3]) if values[3].isdigit() else months[values[3].lower()]
            datetime.date(int(values[5]), month, int(values[4]))
        except (ValueError, UnicodeDecodeError, KeyError):
            raise QueueError('SOURCE_FORMAT') from None
        fields = dict(zip(('school', 'first_name', 'last_name', 'birth_month', 'birth_day', 'birth_year'), values))
        raw = b''.join(block)
        records.append((raw, digest(raw), fields))
    return bom, records


class QueueStore:
    def __init__(self, source, data_dir, clock=time.time, fault=None):
        self.source = Path(source).resolve()
        self.data_dir = Path(data_dir).resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / 'queue.sqlite3'
        self.stage_path = self.source.with_name('.' + self.source.name + '.student-queue.tmp')
        self.clock = clock
        self.fault = fault or (lambda stage: None)

    def connect(self):
        db = sqlite3.connect(self.db_path, timeout=30, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('PRAGMA busy_timeout=30000')
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('PRAGMA secure_delete=ON')
        db.execute('PRAGMA synchronous=FULL')
        db.executescript('''
          CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS records(id INTEGER PRIMARY KEY AUTOINCREMENT,hash TEXT NOT NULL,fields TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS profiles(client TEXT PRIMARY KEY,session TEXT NOT NULL,lease REAL NOT NULL);
          CREATE TABLE IF NOT EXISTS assignments(client TEXT PRIMARY KEY REFERENCES profiles(client),
            record_id INTEGER UNIQUE NOT NULL REFERENCES records(id) ON DELETE CASCADE,token TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS operations(operation_id TEXT PRIMARY KEY,client TEXT NOT NULL,session TEXT NOT NULL,
            record_id INTEGER NOT NULL,result_id INTEGER,status TEXT NOT NULL,old_hash TEXT NOT NULL,new_hash TEXT NOT NULL);
          CREATE UNIQUE INDEX IF NOT EXISTS one_intent ON operations(status) WHERE status='pending';
          CREATE TABLE IF NOT EXISTS revoked_assignments(record_id INTEGER NOT NULL,client TEXT NOT NULL,
            token_hash TEXT NOT NULL,PRIMARY KEY(record_id,client));
        ''')
        # Old installations keep their IDs/tokens; order now follows the source,
        # independent of AUTOINCREMENT IDs retained across moves and replacements.
        if 'source_order' not in {row[1] for row in db.execute('PRAGMA table_info(records)')}:
            db.execute('BEGIN IMMEDIATE')
            try:
                db.execute('ALTER TABLE records ADD COLUMN source_order INTEGER')
                db.execute('UPDATE records SET source_order=id')
                db.commit()
            except BaseException:
                db.rollback()
                raise
        db.execute('CREATE INDEX IF NOT EXISTS record_source_order ON records(source_order,id)')
        return db

    def _meta(self, db, key):
        row = db.execute('SELECT value FROM meta WHERE key=?', (key,)).fetchone()
        return row[0] if row else None

    def _initialize(self, db):
        if self._meta(db, 'source') not in (None, str(self.source)):
            raise QueueError('SOURCE_IDENTITY_CHANGED')
        if self._meta(db, 'source') is not None:
            return
        with guarded_source(self.source) as handle:
            data = handle.read(64 * 1024 * 1024 + 1)
            if len(data) > 64 * 1024 * 1024:
                raise QueueError('SOURCE_TOO_LARGE')
            _, records = parse_source(data)
            db.execute('BEGIN IMMEDIATE')
            db.executemany('INSERT INTO records(hash,fields,source_order) VALUES(?,?,?)',
                           [(h, json.dumps(f, ensure_ascii=False), i) for i, (_, h, f) in enumerate(records)])
            db.executemany('INSERT INTO meta VALUES(?,?)', [('source', str(self.source)), ('hash', digest(data))])
            self._verify_snapshot(handle, digest(data))
            db.commit()

    def _read_locked_source(self, handle):
        data = handle.read(64 * 1024 * 1024 + 1)
        if len(data) > 64 * 1024 * 1024:
            raise QueueError('SOURCE_TOO_LARGE')
        return data

    def _verify_snapshot(self, handle, expected_hash):
        handle.seek(0)
        if digest(self._read_locked_source(handle)) != expected_hash or not os.path.samestat(os.fstat(handle.fileno()), self.source.stat()):
            raise QueueError('SOURCE_UPDATING')

    def _reconcile_source(self, db, data):
        """Caller owns locks + transaction. Source is authoritative, never written.

        Preserve uniquely matched six-field records, with unique raw hashes to
        distinguish duplicate field groups when possible. Ambiguous occurrences
        are retired rather than silently moving another profile's capability.
        """
        _, blocks = parse_source(data)
        rows = db.execute('SELECT id,hash,fields FROM records ORDER BY source_order,id').fetchall()
        old_groups, new_groups = defaultdict(list), defaultdict(list)
        key = lambda fields: json.dumps(fields, sort_keys=True, ensure_ascii=False)
        for row in rows:
            old_groups[key(json.loads(row['fields']))].append(row)
        for i, block in enumerate(blocks):
            new_groups[key(block[2])].append(i)
        matches = {}
        for field_key, indices in new_groups.items():
            old = old_groups.get(field_key, [])
            if len(old) == len(indices) == 1:
                matches[indices[0]] = old[0]['id']
            else:
                old_raw, new_raw = defaultdict(list), defaultdict(list)
                for row in old:
                    old_raw[row['hash']].append(row['id'])
                for i in indices:
                    new_raw[blocks[i][1]].append(i)
                for h, positions in new_raw.items():
                    if len(positions) == 1 and len(old_raw[h]) == 1:
                        matches[positions[0]] = old_raw[h][0]
        retained = set(matches.values())
        retired = [row['id'] for row in rows if row['id'] not in retained]
        assigned = db.execute('SELECT client,record_id,token FROM assignments').fetchall()
        revoked = [row for row in assigned if row['record_id'] not in retained]
        db.executemany('INSERT OR IGNORE INTO revoked_assignments VALUES(?,?,?)',
                       [(row['record_id'], row['client'], digest(row['token'].encode())) for row in revoked])
        db.executemany('DELETE FROM records WHERE id=?', [(i,) for i in retired])
        for i, (_, h, fields) in enumerate(blocks):
            if i in matches:
                db.execute('UPDATE records SET hash=?,source_order=? WHERE id=?', (h, i, matches[i]))
            else:
                db.execute('INSERT INTO records(hash,fields,source_order) VALUES(?,?,?)',
                           (h, json.dumps(fields, ensure_ascii=False), i))
        summary = {'preserved': len(matches), 'added': len(blocks) - len(matches),
                   'retired': len(retired), 'revoked_assignments': len(revoked)}
        db.execute("UPDATE meta SET value=? WHERE key='hash'", (digest(data),))
        db.execute("INSERT INTO meta(key,value) VALUES('last_source_sync',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                   (json.dumps(summary, sort_keys=True),))
        return summary

    def synchronize(self, db):
        """Called before every request, under queue.lock, with no claim/complete."""
        if db.execute("SELECT count(*) FROM operations WHERE status='pending'").fetchone()[0]:
            raise QueueError('SOURCE_RECOVERY_REQUIRED')
        with guarded_source(self.source) as handle:
            data = self._read_locked_source(handle)
            if digest(data) == self._meta(db, 'hash'):
                self._verify_snapshot(handle, digest(data))
                return False
            # Reject an incomplete/invalid edit before changing any Queue state.
            parse_source(data)
            db.execute('BEGIN IMMEDIATE')
            try:
                self._reconcile_source(db, data)
                self.fault('before_source_sync_commit')
                self._verify_snapshot(handle, digest(data))
                db.commit()
            except BaseException:
                db.rollback()
                raise
            db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
            return True

    def _remove_bytes(self, db, data, record_id):
        bom, blocks = parse_source(data)
        rows = db.execute('SELECT id,hash FROM records ORDER BY source_order,id').fetchall()
        if len(rows) != len(blocks) or any(row['hash'] != block[1] for row, block in zip(rows, blocks)):
            raise QueueError('SOURCE_CHANGED')
        if not any(row['id'] == record_id for row in rows):
            raise QueueError('ASSIGNMENT_MISMATCH')
        return bom + b''.join(block[0] for row, block in zip(rows, blocks) if row['id'] != record_id)

    def _atomic_replace(self, data, expected_hash, source_handle):
        # The only source-side artifact is a transient atomic-replace file.
        stage = None
        try:
            stage = str(self.stage_path)
            fd = os.open(stage, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_BINARY', 0), 0o600)
            with os.fdopen(fd, 'wb') as out:
                out.write(data)
                out.flush()
                os.fsync(out.fileno())
            source_handle.seek(0)
            if digest(source_handle.read()) != expected_hash or not os.path.samestat(os.fstat(source_handle.fileno()), self.source.stat()):
                raise QueueError('SOURCE_CHANGED')
            if os.name == 'nt':
                api = ctypes.WinDLL('kernel32', use_last_error=True)
                api.ReplaceFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_wchar_p,
                                            ctypes.c_ulong, ctypes.c_void_p, ctypes.c_void_p]
                if not api.ReplaceFileW(str(self.source), stage, None, 0, None, None):
                    raise ctypes.WinError(ctypes.get_last_error())
            else:
                os.replace(stage, self.source)
            stage = None
            if os.name != 'nt':
                fd = os.open(self.source.parent, os.O_RDONLY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
        finally:
            if stage and os.path.exists(stage):
                os.unlink(stage)

    def _claim(self, db, client):
        current = db.execute('SELECT record_id FROM assignments WHERE client=?', (client,)).fetchone()
        if current:
            return current[0]
        row = db.execute('SELECT id FROM records WHERE id NOT IN (SELECT record_id FROM assignments) ORDER BY source_order,id LIMIT 1').fetchone()
        if not row:
            return None
        db.execute('INSERT INTO assignments VALUES(?,?,?)', (client, row[0], secrets.token_urlsafe(32)))
        return row[0]

    def _finalize(self, db, op):
        db.execute('BEGIN IMMEDIATE')
        db.execute('DELETE FROM records WHERE id=?', (op['record_id'],))
        result_id = self._claim(db, op['client'])
        db.execute("UPDATE operations SET status='done',result_id=? WHERE operation_id=?", (result_id, op['operation_id']))
        db.execute("UPDATE meta SET value=? WHERE key='hash'", (op['new_hash'],))
        db.commit()
        # Completed PII is not kept in an archive or retained in a WAL.
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')

    def _recover(self, db):
        op = db.execute("SELECT * FROM operations WHERE status='pending'").fetchone()
        if not op:
            return
        with guarded_source(self.source) as handle:
            data = self._read_locked_source(handle)
            actual = digest(data)
            if actual == op['old_hash']:
                replacement = self._remove_bytes(db, data, op['record_id'])
                if digest(replacement) != op['new_hash']:
                    raise QueueError('RECOVERY_CONFLICT')
                self._atomic_replace(replacement, actual, handle)
            elif actual != op['new_hash']:
                # External edit after a crash: never replay a deletion against
                # a new file. Atomically cancel the intent and import the source.
                parse_source(data)
                db.execute('BEGIN IMMEDIATE')
                try:
                    self._reconcile_source(db, data)
                    db.execute("UPDATE operations SET status='cancelled' WHERE operation_id=?", (op['operation_id'],))
                    self.fault('before_source_sync_commit')
                    self._verify_snapshot(handle, actual)
                    db.commit()
                except BaseException:
                    db.rollback()
                    raise
                db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
                return
            self._finalize(db, op)

    def _identity(self, db, client, session):
        row = db.execute('SELECT session,lease FROM profiles WHERE client=?', (client,)).fetchone()
        now = self.clock()
        if row and row['session'] != session and row['lease'] > now:
            raise QueueError('IDENTITY_COLLISION')
        db.execute('INSERT INTO profiles VALUES(?,?,?) ON CONFLICT(client) DO UPDATE SET session=excluded.session,lease=excluded.lease',
                   (client, session, now + LEASE_SECONDS))

    def _current(self, db, client):
        row = db.execute('SELECT r.id,r.fields,a.token FROM assignments a JOIN records r ON a.record_id=r.id WHERE a.client=?', (client,)).fetchone()
        if not row:
            return {'status': 'empty', 'record': None}
        return {'status': 'ready', 'record': {'record_id': f'STU-{row["id"]:06d}', 'assignment_token': row['token'], **json.loads(row['fields'])}}

    def dispatch(self, request):
        request_id = request.get('request_id') if isinstance(request, dict) else None
        try:
            if not isinstance(request, dict) or not valid_uuid(request_id):
                raise QueueError('INVALID_REQUEST')
            client, session = request.get('profile_client_id'), request.get('session_id')
            if not valid_uuid(client) or not valid_uuid(session):
                raise QueueError('INVALID_IDENTITY')
            action = request.get('action')
            if action not in ('get_or_claim_current', 'complete_and_claim_next', 'heartbeat'):
                raise QueueError('INVALID_ACTION')
            with exclusive_lock(self.data_dir / 'queue.lock'):
                # Exact known staging file only; never scans source directories.
                # A killed writer may leave this replacement (never the deleted
                # record). Recovery reconstructs it from validated source/DB.
                if self.stage_path.exists():
                    self.stage_path.unlink()
                db = self.connect()
                try:
                    self._initialize(db)
                    self._recover(db)
                    source_synced = self.synchronize(db)
                    db.execute('BEGIN IMMEDIATE')
                    self._identity(db, client, session)
                    if action == 'heartbeat':
                        current = self._current(db, client)
                        result = {'status': 'alive', 'lease_seconds': LEASE_SECONDS,
                                  'current_record_id': current['record']['record_id'] if current['record'] else None}
                    elif action == 'get_or_claim_current':
                        self._claim(db, client)
                        result = self._current(db, client)
                    else:
                        result = self._complete(db, request, client, session)
                    if db.in_transaction:
                        db.commit()
                    return {'request_id': request_id, 'ok': True, 'source_synced': source_synced, **result}
                finally:
                    if db.in_transaction:
                        db.rollback()
                    # Also scrubs a WAL left by a crash after the completion commit.
                    db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
                    db.close()
        except QueueError as error:
            return {'request_id': request_id, 'ok': False, 'error': {'code': error.code}}
        except (OSError, sqlite3.Error):
            return {'request_id': request_id, 'ok': False, 'error': {'code': 'QUEUE_IO_ERROR'}}

    def _complete(self, db, req, client, session):
        operation = req.get('operation_id')
        if not valid_uuid(operation):
            raise QueueError('INVALID_OPERATION')
        op = db.execute('SELECT * FROM operations WHERE operation_id=?', (operation,)).fetchone()
        if op:
            # A later browser session may replay a committed operation once it
            # legitimately owns this client's lease; identity was checked first.
            if op['client'] != client or req.get('record_id') != f'STU-{op["record_id"]:06d}':
                raise QueueError('OPERATION_MISMATCH')
            if op['status'] == 'cancelled':
                result_id = self._claim(db, client)
                db.execute("UPDATE operations SET status='reassigned',result_id=? WHERE operation_id=?", (result_id, operation))
                return {**self._current(db, client), 'operation_id': operation, 'completion_status': 'source_reassigned'}
            current = self._current(db, client)
            current_id = current['record']['record_id'] if current['record'] else None
            expected_id = f'STU-{op["result_id"]:06d}' if op['result_id'] else None
            if current_id != expected_id:
                raise QueueError('OPERATION_SUPERSEDED')
            return {**current, 'operation_id': operation,
                    **({'completion_status': 'source_reassigned'} if op['status'] == 'reassigned' else {})}
        assignment = db.execute('SELECT * FROM assignments WHERE client=?', (client,)).fetchone()
        token = req.get('assignment_token')
        record_text = req.get('record_id')
        retired_id = int(record_text[4:]) if isinstance(record_text, str) and record_text.startswith('STU-') and record_text[4:].isascii() and record_text[4:].isdigit() and len(record_text) <= 22 else -1
        if retired_id > 9223372036854775807:
            retired_id = -1
        revoked = db.execute('SELECT record_id,token_hash FROM revoked_assignments WHERE client=? AND record_id=?', (client, retired_id)).fetchone()
        if revoked and isinstance(token, str) and secrets.compare_digest(digest(token.encode()), revoked['token_hash']):
            result_id = self._claim(db, client)
            h = self._meta(db, 'hash')
            db.execute('INSERT INTO operations VALUES(?,?,?,?,?,?,?,?)',
                       (operation, client, session, revoked['record_id'], result_id, 'reassigned', h, h))
            return {**self._current(db, client), 'operation_id': operation, 'completion_status': 'source_reassigned'}
        if not assignment or req.get('record_id') != f'STU-{assignment["record_id"]:06d}' or not isinstance(token, str) or not secrets.compare_digest(token, assignment['token']):
            raise QueueError('ASSIGNMENT_MISMATCH')
        old_hash = self._meta(db, 'hash')
        with guarded_source(self.source) as handle:
            data = handle.read()
            if digest(data) != old_hash:
                raise QueueError('SOURCE_UPDATING')
            replacement = self._remove_bytes(db, data, assignment['record_id'])
            db.execute('INSERT INTO operations VALUES(?,?,?,?,NULL,?,?,?)',
                       (operation, client, session, assignment['record_id'], 'pending', old_hash, digest(replacement)))
            db.commit()
            self.fault('after_intent')
            self._atomic_replace(replacement, old_hash, handle)
            self.fault('after_replace')
            op = db.execute('SELECT * FROM operations WHERE operation_id=?', (operation,)).fetchone()
            self._finalize(db, op)
            self.fault('after_commit')
        return {**self._current(db, client), 'operation_id': operation}


def application_data_dir():
    if os.name == 'nt':
        return Path(os.environ['LOCALAPPDATA']) / 'GoLoginStudentWorkspace' / 'QueueBridge'
    return Path(os.environ.get('XDG_DATA_HOME', Path.home() / '.local' / 'share')) / 'gologin-student-workspace' / 'queue'
