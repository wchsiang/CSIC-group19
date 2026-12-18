"""A module: meeting text capture. Python standard library only."""
import argparse
import hashlib
import json
import re
import socket
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from difflib import SequenceMatcher
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
from summarizer import analyze_transcript, test_llm_connection

ROOT = Path(__file__).resolve().parent
MAX_BODY = 1_000_000


class Store:
    def __init__(self, path):
        self.path = str(path)
        with self.connect() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS meetings (
                id TEXT PRIMARY KEY, title TEXT NOT NULL, transcript TEXT NOT NULL,
                revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)''')
            db.execute('''CREATE TABLE IF NOT EXISTS summaries (
                meeting_id TEXT PRIMARY KEY,
                source_revision INTEGER NOT NULL,
                summary TEXT NOT NULL,
                decisions TEXT NOT NULL,
                action_items TEXT NOT NULL,
                provider TEXT NOT NULL DEFAULT 'heuristic',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE)''')
            try:
                db.execute("ALTER TABLE summaries ADD COLUMN provider TEXT DEFAULT 'heuristic'")
            except sqlite3.OperationalError:
                pass
            try:
                db.execute('ALTER TABLE summaries ADD COLUMN summary_revision INTEGER NOT NULL DEFAULT 1')
            except sqlite3.OperationalError:
                pass
            try:
                db.execute('ALTER TABLE summaries ADD COLUMN updated_by TEXT')
            except sqlite3.OperationalError:
                pass
            # Module C: meeting participants and shared summary confirmations.
            db.execute('''CREATE TABLE IF NOT EXISTS meeting_participants (
                meeting_id TEXT NOT NULL,
                member_name TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'member',
                joined_at TEXT NOT NULL,
                last_seen_at TEXT NOT NULL,
                PRIMARY KEY (meeting_id, member_name),
                FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE)''')
            db.execute('''CREATE TABLE IF NOT EXISTS summary_confirmations (
                meeting_id TEXT NOT NULL,
                member_name TEXT NOT NULL,
                summary_revision INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'confirmed',
                note TEXT,
                confirmed_at TEXT NOT NULL,
                PRIMARY KEY (meeting_id, member_name),
                FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE)''')
            # Module D: to-dos get stable ids so status survives summary regeneration.
            db.execute('''CREATE TABLE IF NOT EXISTS action_items (
                id TEXT PRIMARY KEY,
                meeting_id TEXT NOT NULL,
                assignee TEXT NOT NULL,
                task TEXT NOT NULL,
                due TEXT,
                status TEXT NOT NULL DEFAULT 'open',
                origin TEXT NOT NULL DEFAULT 'ai',
                missing_from_source INTEGER NOT NULL DEFAULT 0,
                position INTEGER NOT NULL DEFAULT 0,
                done_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE)''')
            self._backfill_action_items(db)

    def _backfill_action_items(self, db):
        """Copy to-dos from summaries saved before the action_items table existed."""
        rows = db.execute('''SELECT meeting_id, action_items, provider, updated_at FROM summaries
            WHERE meeting_id NOT IN (SELECT DISTINCT meeting_id FROM action_items)''').fetchall()
        for row in rows:
            try:
                items = json.loads(row['action_items'])
            except (TypeError, ValueError):
                continue
            origin = 'manual' if row['provider'] in ('manual', '人工微調') else 'ai'
            for position, item in enumerate(_clean_items(items)):
                db.execute('''INSERT INTO action_items (id, meeting_id, assignee, task, due, origin,
                    position, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)''',
                    (str(uuid.uuid4()), row['meeting_id'], item['assignee'], item['task'], item['due'],
                     origin, position, row['updated_at'], row['updated_at']))

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def list(self):
        with self.connect() as db:
            return [dict(row) for row in db.execute(
                'SELECT id,title,revision,created_at,updated_at FROM meetings ORDER BY updated_at DESC,id')]

    def get(self, meeting_id):
        with self.connect() as db:
            row = db.execute('SELECT * FROM meetings WHERE id=?', (meeting_id,)).fetchone()
        return dict(row) if row else None

    def save(self, data, meeting_id=None):
        if not isinstance(data, dict):
            raise ValueError('請提供 JSON 物件。')
        title, transcript = data.get('title'), data.get('transcript')
        if not isinstance(title, str) or not title.strip():
            raise ValueError('請填寫會議標題。')
        if len(title.strip()) > 120:
            raise ValueError('標題最多 120 字。')
        if not isinstance(transcript, str) or not transcript.strip():
            raise ValueError('請貼上會議內容。')
        if len(transcript) > 100_000:
            raise ValueError('會議內容最多 100,000 字。')
        now = datetime.now(timezone.utc).isoformat()
        with self.connect() as db:
            if meeting_id:
                revision = data.get('revision')
                if type(revision) is not int or revision < 1:
                    raise ValueError('更新會議時需提供正確的 revision。')
                result = db.execute('''UPDATE meetings SET title=?,transcript=?,revision=revision+1,
                    updated_at=? WHERE id=? AND revision=?''',
                    (title.strip(), transcript, now, meeting_id, revision))
                if result.rowcount == 0:
                    exists = db.execute('SELECT 1 FROM meetings WHERE id=?', (meeting_id,)).fetchone()
                    if not exists:
                        raise KeyError(meeting_id)
                    raise Conflict('此會議已被更新。請先另存輸入內容，再重新載入最新版本。')
            else:
                meeting_id = str(uuid.uuid4())
                db.execute('INSERT INTO meetings VALUES (?,?,?,?,?,?)',
                           (meeting_id, title.strip(), transcript, 1, now, now))
            row = db.execute('SELECT * FROM meetings WHERE id=?', (meeting_id,)).fetchone()
            return dict(row)

    def _participants_map(self, db, meeting_id):
        return {r['member_name']: r['role'] for r in db.execute(
            'SELECT member_name, role FROM meeting_participants WHERE meeting_id=?', (meeting_id,))}

    def delete(self, meeting_id, data, acting_member=None):
        revision = data.get('revision') if isinstance(data, dict) else None
        if type(revision) is not int or revision < 1:
            raise ValueError('刪除會議時需提供正確的 revision。')
        actor = _clean_member_name(acting_member) if acting_member else None
        with self.connect() as db:
            participants = self._participants_map(db, meeting_id)
            if participants and (not actor or participants.get(actor) != 'host'):
                raise PermissionError('此會議已啟用協作，只有會議主持人可以刪除此會議。')
            result = db.execute('DELETE FROM meetings WHERE id=? AND revision=?', (meeting_id, revision))
            if result.rowcount:
                db.execute('DELETE FROM summaries WHERE meeting_id=?', (meeting_id,))
                db.execute('DELETE FROM action_items WHERE meeting_id=?', (meeting_id,))
                db.execute('DELETE FROM meeting_participants WHERE meeting_id=?', (meeting_id,))
                db.execute('DELETE FROM summary_confirmations WHERE meeting_id=?', (meeting_id,))
                return
            if db.execute('SELECT 1 FROM meetings WHERE id=?', (meeting_id,)).fetchone():
                raise Conflict('此會議已被更新。請載入最新版後再確認是否刪除。')
            raise KeyError(meeting_id)

    def get_summary(self, meeting_id):
        with self.connect() as db:
            meeting = db.execute('SELECT revision FROM meetings WHERE id=?', (meeting_id,)).fetchone()
            if not meeting:
                return None
            row = db.execute('SELECT * FROM summaries WHERE meeting_id=?', (meeting_id,)).fetchone()
            if not row:
                return None
            return self._summary_response(db, row, meeting)

    def _summary_response(self, db, row, meeting):
        data = dict(row)
        data['is_stale'] = (data['source_revision'] < meeting['revision'])
        data['summary_revision'] = data.get('summary_revision') or 1
        data['updated_by'] = data.get('updated_by')
        data['decisions'] = json.loads(data['decisions'])
        data['action_items'] = [_item_response(r) for r in db.execute(
            'SELECT * FROM action_items WHERE meeting_id=? ORDER BY position, created_at',
            (data['meeting_id'],))]
        data['provider'] = data.get('provider') or 'heuristic'
        data['collaboration'] = self._collaboration_payload(db, data['meeting_id'], meeting, row)
        return data

    def _collaboration_payload(self, db, meeting_id, meeting, summary_row):
        participants = [dict(r) for r in db.execute(
            'SELECT member_name, role, joined_at, last_seen_at FROM meeting_participants WHERE meeting_id=? ORDER BY joined_at, member_name',
            (meeting_id,))]
        summary_rev = (summary_row['summary_revision'] or 1) if summary_row else None
        is_stale = bool(summary_row and summary_row['source_revision'] < meeting['revision'])
        raw_confirmations = [dict(r) for r in db.execute(
            'SELECT member_name, summary_revision, status, note, confirmed_at FROM summary_confirmations WHERE meeting_id=? ORDER BY confirmed_at, member_name',
            (meeting_id,))]
        confirmations = []
        confirmed_members = []
        needs_revision_members = []
        for row in raw_confirmations:
            is_outdated = (summary_rev is None) or (row['summary_revision'] != summary_rev)
            item = {**row, 'is_outdated': is_outdated}
            confirmations.append(item)
            if not is_outdated:
                if row['status'] == 'confirmed':
                    confirmed_members.append(row['member_name'])
                elif row['status'] == 'needs_revision':
                    needs_revision_members.append(row['member_name'])

        if summary_row is None:
            consensus_status = 'no_summary'
            is_confirmed = False
        elif needs_revision_members:
            consensus_status = 'needs_revision'
            is_confirmed = False
        elif is_stale:
            consensus_status = 'stale'
            is_confirmed = False
        elif len(confirmed_members) >= REQUIRED_CONFIRMATIONS:
            consensus_status = 'confirmed'
            is_confirmed = True
        else:
            consensus_status = 'unconfirmed'
            is_confirmed = False

        return {
            'meeting_id': meeting_id,
            'meeting_revision': meeting['revision'],
            'summary_revision': summary_rev,
            'summary_stale': is_stale,
            'updated_by': summary_row['updated_by'] if summary_row else None,
            'participants': participants,
            'confirmations': confirmations,
            'consensus': {
                'status': consensus_status,
                'confirmed_count': len(confirmed_members),
                'required_count': REQUIRED_CONFIRMATIONS,
                'confirmed_members': confirmed_members,
                'needs_revision_members': needs_revision_members,
                'is_confirmed': is_confirmed,
            },
        }

    def get_collaboration(self, meeting_id):
        with self.connect() as db:
            meeting = db.execute('SELECT * FROM meetings WHERE id=?', (meeting_id,)).fetchone()
            if not meeting:
                raise KeyError(meeting_id)
            summary_row = db.execute('SELECT * FROM summaries WHERE meeting_id=?', (meeting_id,)).fetchone()
            return self._collaboration_payload(db, meeting_id, meeting, summary_row)

    def join_meeting(self, meeting_id, data):
        if not isinstance(data, dict):
            raise ValueError('請提供 JSON 物件。')
        member_name = _clean_member_name(data.get('member_name'))
        requested_role = data.get('role')
        if requested_role is not None and requested_role not in PARTICIPANT_ROLES:
            raise ValueError('role 只能是 host 或 member。')
        now = datetime.now(timezone.utc).isoformat()
        with self.connect() as db:
            meeting = db.execute('SELECT * FROM meetings WHERE id=?', (meeting_id,)).fetchone()
            if not meeting:
                raise KeyError(meeting_id)
            existing = db.execute(
                'SELECT role FROM meeting_participants WHERE meeting_id=? AND member_name=?',
                (meeting_id, member_name)).fetchone()
            if existing:
                role = requested_role or existing['role']
                db.execute(
                    'UPDATE meeting_participants SET role=?, last_seen_at=? WHERE meeting_id=? AND member_name=?',
                    (role, now, meeting_id, member_name))
            else:
                has_host = db.execute(
                    "SELECT 1 FROM meeting_participants WHERE meeting_id=? AND role='host'",
                    (meeting_id,)).fetchone()
                role = requested_role or ('member' if has_host else 'host')
                db.execute(
                    '''INSERT INTO meeting_participants (meeting_id, member_name, role, joined_at, last_seen_at)
                       VALUES (?, ?, ?, ?, ?)''',
                    (meeting_id, member_name, role, now, now))
            summary_row = db.execute('SELECT * FROM summaries WHERE meeting_id=?', (meeting_id,)).fetchone()
            return self._collaboration_payload(db, meeting_id, meeting, summary_row)

    def leave_meeting(self, meeting_id, target_member, acting_member=None):
        target = _clean_member_name(target_member)
        actor = _clean_member_name(acting_member) if acting_member else None
        with self.connect() as db:
            meeting = db.execute('SELECT * FROM meetings WHERE id=?', (meeting_id,)).fetchone()
            if not meeting:
                raise KeyError(meeting_id)
            if not actor:
                raise PermissionError('請提供操作成員身分（X-Member-Name）。')
            participants = self._participants_map(db, meeting_id)
            if actor != target and participants.get(actor) != 'host':
                raise PermissionError('只有本人或會議主持人可以移除其他成員。')
            if target not in participants:
                raise KeyError(target)
            target_role = participants[target]
            db.execute('DELETE FROM meeting_participants WHERE meeting_id=? AND member_name=?',
                       (meeting_id, target))
            db.execute('DELETE FROM summary_confirmations WHERE meeting_id=? AND member_name=?',
                       (meeting_id, target))
            if target_role == 'host':
                next_host = db.execute(
                    'SELECT member_name FROM meeting_participants WHERE meeting_id=? ORDER BY joined_at, member_name LIMIT 1',
                    (meeting_id,)).fetchone()
                if next_host:
                    db.execute(
                        "UPDATE meeting_participants SET role='host' WHERE meeting_id=? AND member_name=?",
                        (meeting_id, next_host['member_name']))
            summary_row = db.execute('SELECT * FROM summaries WHERE meeting_id=?', (meeting_id,)).fetchone()
            return self._collaboration_payload(db, meeting_id, meeting, summary_row)

    def confirm_summary(self, meeting_id, data, acting_member=None):
        if not isinstance(data, dict):
            raise ValueError('請提供 JSON 物件。')
        member_name = _clean_member_name(data.get('member_name'))
        if acting_member:
            actor = _clean_member_name(acting_member)
            if actor != member_name:
                raise PermissionError('不可代表其他成員送出確認。')
        status = data.get('status', 'confirmed')
        if status not in CONFIRMATION_STATUSES:
            raise ValueError('確認狀態只能是 confirmed 或 needs_revision。')
        note = data.get('note')
        if note is not None:
            if not isinstance(note, str):
                raise ValueError('備註必須為文字。')
            note = note.strip() or None
            if note and len(note) > 200:
                raise ValueError('備註最多 200 字。')
        expected_rev = data.get('summary_revision')
        if expected_rev is not None and (type(expected_rev) is not int or expected_rev < 1):
            raise ValueError('summary_revision 格式不正確。')

        now = datetime.now(timezone.utc).isoformat()
        with self.connect() as db:
            meeting = db.execute('SELECT * FROM meetings WHERE id=?', (meeting_id,)).fetchone()
            if not meeting:
                raise KeyError(meeting_id)
            summary_row = db.execute('SELECT * FROM summaries WHERE meeting_id=?', (meeting_id,)).fetchone()
            if not summary_row:
                raise LookupError('此會議尚未產生 AI 摘要，無法進行共同確認。')
            curr_rev = summary_row['summary_revision'] or 1
            if expected_rev is not None and expected_rev != curr_rev:
                raise Conflict('整理結果已更新，請先檢視最新版後再送出確認。')
            if status == 'confirmed' and summary_row['source_revision'] < meeting['revision']:
                raise Conflict('會議原文已更新，請先重新產生或同步摘要後再確認。')

            existing_participant = db.execute(
                'SELECT 1 FROM meeting_participants WHERE meeting_id=? AND member_name=?',
                (meeting_id, member_name)).fetchone()
            if existing_participant:
                db.execute(
                    'UPDATE meeting_participants SET last_seen_at=? WHERE meeting_id=? AND member_name=?',
                    (now, meeting_id, member_name))
            else:
                has_host = db.execute(
                    "SELECT 1 FROM meeting_participants WHERE meeting_id=? AND role='host'",
                    (meeting_id,)).fetchone()
                role = 'member' if has_host else 'host'
                db.execute(
                    '''INSERT INTO meeting_participants (meeting_id, member_name, role, joined_at, last_seen_at)
                       VALUES (?, ?, ?, ?, ?)''',
                    (meeting_id, member_name, role, now, now))

            db.execute('''INSERT INTO summary_confirmations
                (meeting_id, member_name, summary_revision, status, note, confirmed_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(meeting_id, member_name) DO UPDATE SET
                    summary_revision=excluded.summary_revision,
                    status=excluded.status,
                    note=excluded.note,
                    confirmed_at=excluded.confirmed_at''',
                (meeting_id, member_name, curr_rev, status, note, now))
            return self._collaboration_payload(db, meeting_id, meeting, summary_row)

    def revoke_confirmation(self, meeting_id, target_member, acting_member=None):
        target = _clean_member_name(target_member)
        actor = _clean_member_name(acting_member) if acting_member else None
        with self.connect() as db:
            meeting = db.execute('SELECT * FROM meetings WHERE id=?', (meeting_id,)).fetchone()
            if not meeting:
                raise KeyError(meeting_id)
            if not actor:
                raise PermissionError('請提供操作成員身分（X-Member-Name）。')
            participants = self._participants_map(db, meeting_id)
            if actor != target and participants.get(actor) != 'host':
                raise PermissionError('只有本人或會議主持人可以撤回其他成員的確認。')
            result = db.execute(
                'DELETE FROM summary_confirmations WHERE meeting_id=? AND member_name=?',
                (meeting_id, target))
            if not result.rowcount:
                raise KeyError(target)
            summary_row = db.execute('SELECT * FROM summaries WHERE meeting_id=?', (meeting_id,)).fetchone()
            return self._collaboration_payload(db, meeting_id, meeting, summary_row)

    def _reconcile_action_items(self, db, meeting_id, new_items, manual, now):
        """Merge a freshly generated or edited list into stored to-dos.

        Matching order: explicit id (manual edits), then same assignee + task after
        normalisation, then same assignee + similar task. Matched items keep their id
        and status. AI output never overwrites a manually edited item, and items the
        AI no longer finds are flagged for a person to keep or remove, not deleted.
        A manual edit is a human decision, so items left out of it are deleted.
        """
        existing = [dict(r) for r in db.execute(
            'SELECT * FROM action_items WHERE meeting_id=?', (meeting_id,))]
        unclaimed = {row['id']: row for row in existing}
        for position, item in enumerate(_clean_items(new_items)):
            match = _find_match(item, unclaimed)
            if match is None:
                db.execute('''INSERT INTO action_items (id, meeting_id, assignee, task, due, origin,
                    position, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)''',
                    (str(uuid.uuid4()), meeting_id, item['assignee'], item['task'], item['due'],
                     'manual' if manual else 'ai', position, now, now))
                continue
            del unclaimed[match['id']]
            content = (item['assignee'], item['task'], item['due'])
            changed = content != (match['assignee'], match['task'], match['due'])
            if manual:
                origin = 'manual' if changed else match['origin']
            elif match['origin'] == 'manual':
                content, origin = (match['assignee'], match['task'], match['due']), 'manual'
            else:
                origin = 'ai'
            db.execute('''UPDATE action_items SET assignee=?, task=?, due=?, origin=?,
                missing_from_source=0, position=?, updated_at=? WHERE id=?''',
                (*content, origin, position, now, match['id']))
        for row in unclaimed.values():
            if manual:
                db.execute('DELETE FROM action_items WHERE id=?', (row['id'],))
            else:
                db.execute('UPDATE action_items SET missing_from_source=1, updated_at=? WHERE id=?',
                           (now, row['id']))

    def list_action_items(self, assignee=None, status=None, confirmed=None):
        if confirmed is not None and confirmed not in ('true', 'false'):
            raise ValueError('confirmed 只能是 true 或 false。')
        query = '''SELECT a.*, m.title AS meeting_title,
                (s.source_revision < m.revision) AS summary_stale
            FROM action_items a
            JOIN meetings m ON m.id = a.meeting_id
            LEFT JOIN summaries s ON s.meeting_id = a.meeting_id'''
        clauses, params = [], []
        if assignee:
            clauses.append('a.assignee = ?')
            params.append(assignee)
        if status:
            if status not in ACTION_STATUSES:
                raise ValueError('status 只能是 open 或 done。')
            clauses.append('a.status = ?')
            params.append(status)
        if clauses:
            query += ' WHERE ' + ' AND '.join(clauses)
        query += " ORDER BY a.status = 'done', m.updated_at DESC, a.position, a.created_at"
        with self.connect() as db:
            rows = db.execute(query, params).fetchall()
            consensus_map = self._consensus_map(db, {row['meeting_id'] for row in rows})
            items = []
            for row in rows:
                info = consensus_map.get(row['meeting_id'], _EMPTY_CONSENSUS)
                item = _item_response(row, with_meeting=True, consensus=info)
                if confirmed == 'true' and not item['meeting_confirmed']:
                    continue
                if confirmed == 'false' and item['meeting_confirmed']:
                    continue
                items.append(item)
            return items

    def _consensus_map(self, db, meeting_ids):
        if not meeting_ids:
            return {}
        placeholders = ','.join('?' for _ in meeting_ids)
        ids = tuple(meeting_ids)
        meetings = {r['id']: r['revision'] for r in db.execute(
            f'SELECT id, revision FROM meetings WHERE id IN ({placeholders})', ids)}
        summaries = {r['meeting_id']: r for r in db.execute(
            f'SELECT meeting_id, source_revision, summary_revision FROM summaries WHERE meeting_id IN ({placeholders})', ids)}
        conf_rows = {}
        for r in db.execute(
            f'''SELECT meeting_id, member_name, summary_revision, status
                FROM summary_confirmations WHERE meeting_id IN ({placeholders})
                ORDER BY confirmed_at, member_name''', ids):
            conf_rows.setdefault(r['meeting_id'], []).append(r)

        result = {}
        for mid in ids:
            s = summaries.get(mid)
            if not s or mid not in meetings:
                result[mid] = _EMPTY_CONSENSUS
                continue
            curr_rev = s['summary_revision'] or 1
            is_stale = s['source_revision'] < meetings[mid]
            active = [r for r in conf_rows.get(mid, []) if r['summary_revision'] == curr_rev]
            confirmed_by = [r['member_name'] for r in active if r['status'] == 'confirmed']
            has_needs_revision = any(r['status'] == 'needs_revision' for r in active)
            result[mid] = {
                'meeting_confirmed': (not is_stale and not has_needs_revision and len(confirmed_by) >= REQUIRED_CONFIRMATIONS),
                'confirmed_count': len(confirmed_by),
                'confirmed_by': confirmed_by,
            }
        return result

    def update_action_item(self, item_id, data):
        if not isinstance(data, dict):
            raise ValueError('請提供 JSON 物件。')
        status, keep = data.get('status'), data.get('keep')
        if status is None and keep is None:
            raise ValueError('請提供 status 或 keep。')
        if status is not None and status not in ACTION_STATUSES:
            raise ValueError('status 只能是 open 或 done。')
        if keep is not None and keep is not True:
            raise ValueError('keep 只能是 true；要移除請使用 DELETE。')
        now = datetime.now(timezone.utc).isoformat()
        with self.connect() as db:
            row = db.execute('SELECT * FROM action_items WHERE id=?', (item_id,)).fetchone()
            if not row:
                raise KeyError(item_id)
            if status is not None and status != row['status']:
                db.execute('UPDATE action_items SET status=?, done_at=?, updated_at=? WHERE id=?',
                           (status, now if status == 'done' else None, now, item_id))
            if keep:
                db.execute('UPDATE action_items SET missing_from_source=0, updated_at=? WHERE id=?',
                           (now, item_id))
            return _item_response(db.execute('SELECT * FROM action_items WHERE id=?', (item_id,)).fetchone())

    def delete_action_item(self, item_id):
        with self.connect() as db:
            if not db.execute('DELETE FROM action_items WHERE id=?', (item_id,)).rowcount:
                raise KeyError(item_id)

    def save_summary(self, meeting_id, source_revision, summary, decisions, action_items,
                     provider='heuristic', manual=False, expected_summary_revision=None, updated_by=None):
        if not isinstance(summary, str) or not summary.strip():
            raise ValueError('摘要內容不能為空。')
        if not isinstance(decisions, list):
            raise ValueError('決策事項需為列表。')
        if not isinstance(action_items, list):
            raise ValueError('行動項目需為列表。')
        if expected_summary_revision is not None and (
                type(expected_summary_revision) is not int or expected_summary_revision < 1):
            raise ValueError('summary_revision 格式不正確。')
        actor = _clean_member_name(updated_by) if updated_by else None
        now = datetime.now(timezone.utc).isoformat()
        with self.connect() as db:
            meeting = db.execute('SELECT revision FROM meetings WHERE id=?', (meeting_id,)).fetchone()
            if not meeting:
                raise KeyError(meeting_id)
            participants = self._participants_map(db, meeting_id)
            if participants and actor not in participants:
                raise PermissionError('請先加入此會議，再產生或編輯整理結果。')
            existing = db.execute(
                'SELECT summary_revision FROM summaries WHERE meeting_id=?',
                (meeting_id,)).fetchone()
            curr_rev = (existing['summary_revision'] or 1) if existing else None
            if curr_rev is not None and (participants or actor) and expected_summary_revision is None:
                raise ValueError('協作編輯既有摘要時需提供 summary_revision。')
            if expected_summary_revision is not None:
                if curr_rev is None or curr_rev != expected_summary_revision:
                    raise Conflict('整理結果已被其他成員更新，請重新載入最新版後再儲存。')
            decisions_json = json.dumps(decisions, ensure_ascii=False)
            items_json = json.dumps(action_items, ensure_ascii=False)
            if curr_rev is None:
                try:
                    db.execute('''INSERT INTO summaries
                        (meeting_id, source_revision, summary, decisions, action_items, provider,
                         summary_revision, updated_by, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)''', (
                        meeting_id, source_revision, summary.strip(), decisions_json,
                        items_json, provider, actor, now, now
                    ))
                except sqlite3.IntegrityError:
                    raise Conflict('整理結果已被其他成員建立，請重新載入最新版。')
            else:
                target_rev = expected_summary_revision if expected_summary_revision is not None else curr_rev
                result = db.execute('''UPDATE summaries SET
                    source_revision=?, summary=?, decisions=?, action_items=?, provider=?,
                    summary_revision=COALESCE(summary_revision, 1)+1, updated_by=?, updated_at=?
                    WHERE meeting_id=? AND COALESCE(summary_revision, 1)=?''', (
                    source_revision, summary.strip(), decisions_json, items_json,
                    provider, actor, now, meeting_id, target_rev
                ))
                if result.rowcount == 0:
                    raise Conflict('整理結果已被其他成員更新，請重新載入最新版後再儲存。')
            self._reconcile_action_items(db, meeting_id, action_items, manual, now)
            row = db.execute('SELECT * FROM summaries WHERE meeting_id=?', (meeting_id,)).fetchone()
            return self._summary_response(db, row, meeting)


class Conflict(Exception):
    pass


class _MediaTypeError(Exception):
    pass


class _PayloadSizeError(Exception):
    pass


ACTION_STATUSES = ('open', 'done')
CONFIRMATION_STATUSES = ('confirmed', 'needs_revision')
PARTICIPANT_ROLES = ('host', 'member')
REQUIRED_CONFIRMATIONS = 2
MATCH_THRESHOLD = 0.6
_EMPTY_CONSENSUS = {'meeting_confirmed': False, 'confirmed_count': 0, 'confirmed_by': []}


def _clean_member_name(name):
    if not isinstance(name, str) or not name.strip():
        raise ValueError('成員名稱不能為空。')
    cleaned = name.strip()
    if len(cleaned) > 40:
        raise ValueError('成員名稱最多 40 字。')
    return cleaned


def _clean_items(items):
    """Normalise raw action items from B (AI output or the edit form)."""
    cleaned = []
    for item in items:
        if not isinstance(item, dict):
            continue
        task = str(item.get('task') or '').strip()
        if not task:
            continue
        assignee = str(item.get('assignee') or '').strip() or '未指派'
        due = item.get('due')
        due = str(due).strip() if due is not None and str(due).strip() else None
        cleaned.append({'id': item.get('id'), 'assignee': assignee, 'task': task, 'due': due})
    return cleaned


def _norm(text):
    return re.sub(r'[\s，。、；：,.;:!?！？「」"\'()（）]+', '', text or '').lower()


def _find_match(item, unclaimed):
    if item['id'] and item['id'] in unclaimed:
        return unclaimed[item['id']]
    assignee, task = _norm(item['assignee']), _norm(item['task'])
    same_person = [row for row in unclaimed.values() if _norm(row['assignee']) == assignee]
    for row in same_person:
        if _norm(row['task']) == task:
            return row
    best, best_score = None, MATCH_THRESHOLD
    for row in same_person:
        score = SequenceMatcher(None, task, _norm(row['task'])).ratio()
        if score >= best_score:
            best, best_score = row, score
    return best


def _item_response(row, with_meeting=False, consensus=None):
    data = {key: row[key] for key in ('id', 'meeting_id', 'assignee', 'task', 'due', 'status',
                                      'origin', 'done_at', 'created_at', 'updated_at')}
    data['missing_from_source'] = bool(row['missing_from_source'])
    if with_meeting:
        data['meeting_title'] = row['meeting_title']
        data['summary_stale'] = bool(row['summary_stale'])
        info = consensus or _EMPTY_CONSENSUS
        data['meeting_confirmed'] = info['meeting_confirmed']
        data['confirmed_count'] = info['confirmed_count']
        data['confirmed_by'] = list(info['confirmed_by'])
    return data


def _parse_meeting_subpath(path):
    """Parse /api/meetings/{id}[/resource[/sub]] into (meeting_id, resource, sub)."""
    if not path.startswith('/api/meetings/'):
        return None, None, None
    rest = path.removeprefix('/api/meetings/')
    parts = rest.split('/')
    if len(parts) == 1 and parts[0]:
        return parts[0], None, None
    if len(parts) == 2 and parts[0] and parts[1] in ('summary', 'collaboration', 'participants', 'confirmations'):
        return parts[0], parts[1], None
    if len(parts) == 3 and parts[0] and parts[1] in ('participants', 'confirmations') and parts[2]:
        return parts[0], parts[1], unquote(parts[2])
    return '', None, None


def handler_for(store):
    class Handler(BaseHTTPRequestHandler):
        def reply(self, status, data, etag=False):
            """etag=True tags the body with its hash; a matching If-None-Match gets an empty 304."""
            body = json.dumps(data, ensure_ascii=False).encode('utf-8')
            tag = f'"{hashlib.sha256(body).hexdigest()[:32]}"' if etag else None
            if tag and tag in [t.strip() for t in self.headers.get('If-None-Match', '').split(',')]:
                status, body = 304, b''
            self.send_response(status)
            if status != 304:
                self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            if tag:
                self.send_header('ETag', tag)
            self.end_headers()
            self.wfile.write(body)

        def cross_origin(self):
            origin = self.headers.get('Origin')
            return bool(origin) and origin != 'http://' + self.headers.get('Host', '')

        def action_item(self):
            """PUT / DELETE /api/action-items/{id} (module D)."""
            item_id = self.path.split('?', 1)[0].removeprefix('/api/action-items/')
            if not item_id or '/' in item_id:
                return self.reply(404, {'error': '找不到 API。'})
            if self.cross_origin():
                return self.reply(403, {'error': '不接受跨來源請求。'})
            try:
                if self.command == 'DELETE':
                    store.delete_action_item(item_id)
                    return self.reply(200, {'id': item_id})
                if self.headers.get('Content-Type', '').split(';')[0].strip() != 'application/json':
                    return self.reply(415, {'error': '請使用 application/json。'})
                length = int(self.headers.get('Content-Length', '0'))
                if length < 1 or length > MAX_BODY:
                    return self.reply(413, {'error': '請求內容過大或為空。'})
                data = json.loads(self.rfile.read(length).decode('utf-8'))
                return self.reply(200, store.update_action_item(item_id, data))
            except KeyError:
                return self.reply(404, {'error': '找不到待辦事項。'})
            except (ValueError, UnicodeDecodeError) as error:
                return self.reply(400, {'error': str(error)})

        def _acting_member(self, data=None):
            header = self.headers.get('X-Member-Name')
            if header:
                return unquote(header).strip() or None
            if isinstance(data, dict):
                raw = data.get('updated_by') or data.get('acting_member')
                if isinstance(raw, str) and raw.strip():
                    return raw.strip()
            return None

        def _read_json(self, require_body=True):
            if self.headers.get('Content-Type', '').split(';')[0].strip() != 'application/json':
                if require_body or int(self.headers.get('Content-Length', '0') or 0) > 0:
                    raise _MediaTypeError('請使用 application/json。')
            length = int(self.headers.get('Content-Length', '0') or 0)
            if require_body and (length < 1 or length > MAX_BODY):
                raise _PayloadSizeError('請求內容過大或為空。')
            if not require_body and length == 0:
                return {}
            if length > MAX_BODY:
                raise _PayloadSizeError('請求內容過大或為空。')
            return json.loads(self.rfile.read(length).decode('utf-8'))

        def do_GET(self):
            path = self.path.split('?', 1)[0]
            if path == '/api/action-items':
                query = parse_qs(urlsplit(self.path).query)
                try:
                    items = store.list_action_items(
                        assignee=query.get('assignee', [None])[0],
                        status=query.get('status', [None])[0],
                        confirmed=query.get('confirmed', [None])[0])
                except ValueError as error:
                    return self.reply(400, {'error': str(error)})
                return self.reply(200, {'items': items})
            if path == '/api/meetings':
                # Polled by every open tab; the ETag lets unchanged polls return an empty 304.
                return self.reply(200, {'meetings': store.list()}, etag=True)
            meeting_id, resource, sub = _parse_meeting_subpath(path)
            if meeting_id == '':
                return self.reply(404, {'error': '找不到 API。'})
            if meeting_id is not None:
                if resource == 'summary' and sub is None:
                    meeting = store.get(meeting_id)
                    if not meeting:
                        return self.reply(404, {'error': '找不到會議。'})
                    summary = store.get_summary(meeting_id)
                    if not summary:
                        return self.reply(404, {'error': '此會議尚未產生 AI 摘要。'})
                    return self.reply(200, summary)
                if resource == 'collaboration' and sub is None:
                    try:
                        # Polled by the tab that has this meeting open; unchanged polls are an empty 304.
                        return self.reply(200, store.get_collaboration(meeting_id), etag=True)
                    except KeyError:
                        return self.reply(404, {'error': '找不到會議。'})
                if resource is None:
                    meeting = store.get(meeting_id)
                    return self.reply(200, meeting) if meeting else self.reply(404, {'error': '找不到會議。'})
                return self.reply(404, {'error': '找不到 API。'})
            files = {'/': ('index.html', 'text/html; charset=utf-8'),
                     '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
                     '/style.css': ('style.css', 'text/css; charset=utf-8')}
            if path not in files:
                return self.reply(404, {'error': '找不到頁面。'})
            filename, content_type = files[path]
            body = (ROOT / 'static' / filename).read_bytes()
            self.send_response(200)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def write_meeting(self):
            update = self.command != 'POST'
            path = self.path.split('?', 1)[0]
            expected = '/api/meetings/' if update else '/api/meetings'
            if (update and not path.startswith(expected)) or (not update and path != expected):
                return self.reply(404, {'error': '找不到 API。'})
            origin = self.headers.get('Origin')
            if origin and origin != 'http://' + self.headers.get('Host', ''):
                return self.reply(403, {'error': '不接受跨來源請求。'})
            if self.headers.get('Content-Type', '').split(';')[0].strip() != 'application/json':
                return self.reply(415, {'error': '請使用 application/json。'})
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if length < 1 or length > MAX_BODY:
                    return self.reply(413, {'error': '請求內容過大或為空。'})
                data = json.loads(self.rfile.read(length).decode('utf-8'))
                meeting_id = path.removeprefix(expected) if update else None
                if update and not meeting_id:
                    return self.reply(404, {'error': '找不到會議。'})
                if self.command == 'DELETE':
                    store.delete(meeting_id, data, acting_member=self._acting_member(data))
                    return self.reply(200, {'id': meeting_id})
                meeting = store.save(data, meeting_id)
                return self.reply(200 if update else 201, meeting)
            except PermissionError as error:
                return self.reply(403, {'error': str(error)})
            except Conflict as error:
                return self.reply(409, {'error': str(error)})
            except KeyError:
                return self.reply(404, {'error': '找不到會議。'})
            except (ValueError, UnicodeDecodeError) as error:
                return self.reply(400, {'error': str(error)})

        def do_POST(self):
            path = self.path.split('?', 1)[0]
            origin = self.headers.get('Origin')
            if origin and origin != 'http://' + self.headers.get('Host', ''):
                return self.reply(403, {'error': '不接受跨來源請求。'})

            if path == '/api/test-llm':
                length = int(self.headers.get('Content-Length', '0'))
                try:
                    data = json.loads(self.rfile.read(length).decode('utf-8')) if length > 0 else {}
                    res = test_llm_connection(data.get('provider'), data.get('api_key'), data.get('model'))
                    return self.reply(200, res)
                except Exception as err:
                    return self.reply(400, {'error': str(err)})

            meeting_id, resource, sub = _parse_meeting_subpath(path)
            if meeting_id == '':
                return self.reply(404, {'error': '找不到 API。'})

            if meeting_id and resource in ('participants', 'confirmations') and sub is None:
                try:
                    data = self._read_json(require_body=True)
                    header_actor = self.headers.get('X-Member-Name')
                    acting = unquote(header_actor).strip() or None if header_actor else None
                    result = (store.join_meeting(meeting_id, data) if resource == 'participants'
                              else store.confirm_summary(meeting_id, data, acting_member=acting))
                    return self.reply(200, result)
                except _MediaTypeError as error:
                    return self.reply(415, {'error': str(error)})
                except _PayloadSizeError as error:
                    return self.reply(413, {'error': str(error)})
                except PermissionError as error:
                    return self.reply(403, {'error': str(error)})
                except Conflict as error:
                    return self.reply(409, {'error': str(error)})
                except KeyError:
                    return self.reply(404, {'error': '找不到會議。'})
                except LookupError as error:
                    return self.reply(404, {'error': str(error)})
                except (ValueError, UnicodeDecodeError) as error:
                    return self.reply(400, {'error': str(error)})

            if meeting_id and resource == 'summary' and sub is None:
                meeting = store.get(meeting_id)
                if not meeting:
                    return self.reply(404, {'error': '找不到會議。'})
                if not meeting['transcript'].strip():
                    return self.reply(400, {'error': '會議內容為空，無法產生摘要。'})

                req_data = {}
                length = int(self.headers.get('Content-Length', '0'))
                if length > 0 and 'application/json' in self.headers.get('Content-Type', ''):
                    try:
                        req_data = json.loads(self.rfile.read(length).decode('utf-8'))
                    except Exception:
                        req_data = {}

                provider = req_data.get('provider') or self.headers.get('X-Provider')
                api_key = req_data.get('api_key') or self.headers.get('X-API-Key')
                model = req_data.get('model') or self.headers.get('X-Model')

                try:
                    analysis = analyze_transcript(
                        meeting['transcript'],
                        meeting['title'],
                        provider=provider,
                        api_key=api_key,
                        model=model
                    )
                    saved = store.save_summary(
                        meeting_id,
                        meeting['revision'],
                        analysis['summary'],
                        analysis['decisions'],
                        analysis['action_items'],
                        provider=analysis.get('provider', 'heuristic'),
                        expected_summary_revision=req_data.get('summary_revision'),
                        updated_by=self._acting_member(req_data)
                    )
                    return self.reply(201, saved)
                except PermissionError as error:
                    return self.reply(403, {'error': str(error)})
                except Conflict as error:
                    return self.reply(409, {'error': str(error)})
                except Exception as error:
                    return self.reply(400, {'error': str(error)})

            self.write_meeting()

        def do_PUT(self):
            path = self.path.split('?', 1)[0]
            if path.startswith('/api/action-items/'):
                return self.action_item()
            meeting_id, resource, sub = _parse_meeting_subpath(path)
            if meeting_id == '':
                return self.reply(404, {'error': '找不到 API。'})
            if meeting_id and resource == 'summary' and sub is None:
                origin = self.headers.get('Origin')
                if origin and origin != 'http://' + self.headers.get('Host', ''):
                    return self.reply(403, {'error': '不接受跨來源請求。'})
                meeting = store.get(meeting_id)
                if not meeting:
                    return self.reply(404, {'error': '找不到會議。'})
                try:
                    data = self._read_json(require_body=True)
                    if not isinstance(data, dict):
                        return self.reply(400, {'error': '請提供 JSON 物件。'})
                    saved = store.save_summary(
                        meeting_id,
                        meeting['revision'],
                        data.get('summary', ''),
                        data.get('decisions', []),
                        data.get('action_items', []),
                        provider=data.get('provider', 'manual'),
                        manual=True,
                        expected_summary_revision=data.get('summary_revision'),
                        updated_by=self._acting_member(data)
                    )
                    return self.reply(200, saved)
                except _MediaTypeError as error:
                    return self.reply(415, {'error': str(error)})
                except _PayloadSizeError as error:
                    return self.reply(413, {'error': str(error)})
                except PermissionError as error:
                    return self.reply(403, {'error': str(error)})
                except Conflict as error:
                    return self.reply(409, {'error': str(error)})
                except (ValueError, KeyError, UnicodeDecodeError) as error:
                    return self.reply(400, {'error': str(error)})
            self.write_meeting()

        def do_DELETE(self):
            path = self.path.split('?', 1)[0]
            if path.startswith('/api/action-items/'):
                return self.action_item()
            meeting_id, resource, sub = _parse_meeting_subpath(path)
            if meeting_id == '':
                return self.reply(404, {'error': '找不到 API。'})
            if meeting_id and resource in ('participants', 'confirmations') and sub is not None:
                if self.cross_origin():
                    return self.reply(403, {'error': '不接受跨來源請求。'})
                try:
                    data = self._read_json(require_body=False)
                    actor = self._acting_member(data)
                    result = (store.leave_meeting(meeting_id, sub, acting_member=actor)
                              if resource == 'participants'
                              else store.revoke_confirmation(meeting_id, sub, acting_member=actor))
                    return self.reply(200, result)
                except _MediaTypeError as error:
                    return self.reply(415, {'error': str(error)})
                except _PayloadSizeError as error:
                    return self.reply(413, {'error': str(error)})
                except PermissionError as error:
                    return self.reply(403, {'error': str(error)})
                except KeyError:
                    return self.reply(404, {'error': '找不到會議或目標成員。'})
                except (ValueError, UnicodeDecodeError) as error:
                    return self.reply(400, {'error': str(error)})
            self.write_meeting()

    return Handler


def parse_args(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=8000)
    parser.add_argument('--db', type=Path, default=ROOT / 'data' / 'meetings.sqlite3')
    parser.add_argument('--lan', action='store_true',
                        help='listen on 0.0.0.0 so other devices on the local network can connect; '
                             'no authentication, use only on trusted networks')
    return parser.parse_args(argv)


def lan_ip():
    """Best-effort local network IPv4 address; connecting a UDP socket sends no packets."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(('10.255.255.255', 1))
            return sock.getsockname()[0]
    except OSError:
        return None


def main(argv=None):
    args = parse_args(argv)
    args.db.parent.mkdir(parents=True, exist_ok=True)
    host = '0.0.0.0' if args.lan else '127.0.0.1'
    server = ThreadingHTTPServer((host, args.port), handler_for(Store(args.db)))
    port = server.server_port
    print(f'會議輸入：http://127.0.0.1:{port}', flush=True)
    if args.lan:
        ip = lan_ip()
        if ip:
            print(f'區域網路：http://{ip}:{port}', flush=True)
        else:
            print(f'區域網路：請使用本機 IP 位址，連接埠 {port}', flush=True)
        print('警告：未設定登入驗證，同一網路上的任何人都能讀取、修改、刪除會議；僅在信任的網路使用。', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
