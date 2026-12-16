"""Module C: dual-user join, collaborative editing, shared confirmations, permissions, and D integration."""
import json
import sqlite3
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import Store, handler_for

TRANSCRIPT = '小明：我負責前端畫面，週五前完成。\n小華：我負責後端 API。'


class ModuleCTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = Path(self.temp.name) / 'test_c.sqlite3'
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), handler_for(Store(self.db)))
        self.server.RequestHandlerClass.log_message = lambda *args: None
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f'http://127.0.0.1:{self.server.server_port}'

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temp.cleanup()

    def request(self, path, method='GET', data=None, **headers):
        body = json.dumps(data).encode('utf-8') if data is not None else None
        req_headers = dict(headers)
        if body is not None and 'Content-Type' not in req_headers:
            req_headers['Content-Type'] = 'application/json'
        req = Request(self.base + path, data=body, method=method, headers=req_headers)
        try:
            response = urlopen(req)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.loads(response.read().decode('utf-8'))

    def create_meeting_with_summary(self, title='雙人討論', transcript=TRANSCRIPT):
        status, meeting = self.request('/api/meetings', 'POST', {'title': title, 'transcript': transcript})
        self.assertEqual(status, 201)
        status, summary = self.request(f"/api/meetings/{meeting['id']}/summary", 'POST', {'provider': 'heuristic'})
        self.assertEqual(status, 201)
        return meeting, summary

    def test_dual_user_join_and_presence_persistence(self):
        status, meeting = self.request('/api/meetings', 'POST', {'title': '加入測試', 'transcript': TRANSCRIPT})
        self.assertEqual(status, 201)
        mid = meeting['id']

        status, collab1 = self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小明'})
        self.assertEqual(status, 200)
        self.assertEqual([(p['member_name'], p['role']) for p in collab1['participants']], [('小明', 'host')])
        self.assertEqual(collab1['consensus']['status'], 'no_summary')

        status, collab2 = self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小華'})
        self.assertEqual(status, 200)
        self.assertEqual(
            [(p['member_name'], p['role']) for p in collab2['participants']],
            [('小明', 'host'), ('小華', 'member')],
        )

        # Re-opening Store confirms SQLite persistence.
        persisted = Store(self.db).get_collaboration(mid)
        self.assertEqual(len(persisted['participants']), 2)

    def test_shared_confirmation_consensus_lifecycle(self):
        meeting, summary = self.create_meeting_with_summary()
        mid = meeting['id']
        self.assertEqual(summary['summary_revision'], 1)
        self.assertFalse(summary['collaboration']['consensus']['is_confirmed'])

        # First confirmation is not enough for dual-user consensus.
        status, c1 = self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小明',
            'summary_revision': 1,
            'status': 'confirmed',
            'note': '前端部分沒問題',
        })
        self.assertEqual(status, 200)
        self.assertEqual(c1['consensus']['status'], 'unconfirmed')
        self.assertEqual(c1['consensus']['confirmed_count'], 1)
        self.assertFalse(c1['consensus']['is_confirmed'])

        # Second distinct member confirms -> consensus reached.
        status, c2 = self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小華',
            'summary_revision': 1,
            'status': 'confirmed',
        })
        self.assertEqual(status, 200)
        self.assertEqual(c2['consensus']['status'], 'confirmed')
        self.assertEqual(c2['consensus']['confirmed_count'], 2)
        self.assertEqual(c2['consensus']['confirmed_members'], ['小明', '小華'])
        self.assertTrue(c2['consensus']['is_confirmed'])

    def test_needs_revision_and_edit_invalidates_old_confirmations(self):
        meeting, _ = self.create_meeting_with_summary()
        mid = meeting['id']

        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小明'})
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小華'})
        self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小明', 'summary_revision': 1, 'status': 'confirmed',
        })
        status, flagged = self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小華',
            'summary_revision': 1,
            'status': 'needs_revision',
            'note': '後端期限要改成下週三',
        })
        self.assertEqual(status, 200)
        self.assertEqual(flagged['consensus']['status'], 'needs_revision')
        self.assertFalse(flagged['consensus']['is_confirmed'])

        # Collaborative edit bumps summary_revision to 2 and marks old confirmations outdated.
        status, edited = self.request(f'/api/meetings/{mid}/summary', 'PUT', {
            'summary': '已更新期限的共同摘要',
            'decisions': ['共識 1'],
            'action_items': [{'assignee': '小華', 'task': '後端 API', 'due': '下週三'}],
            'provider': '人工微調',
            'summary_revision': 1,
            'updated_by': '小明',
        })
        self.assertEqual(status, 200)
        self.assertEqual(edited['summary_revision'], 2)
        self.assertEqual(edited['updated_by'], '小明')
        self.assertEqual(edited['collaboration']['consensus']['status'], 'unconfirmed')
        self.assertEqual(edited['collaboration']['consensus']['confirmed_count'], 0)
        self.assertTrue(all(c['is_outdated'] for c in edited['collaboration']['confirmations']))

        # Both confirm v2 -> confirmed again.
        self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小明', 'summary_revision': 2, 'status': 'confirmed',
        })
        status, final_collab = self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小華', 'summary_revision': 2, 'status': 'confirmed',
        })
        self.assertEqual(status, 200)
        self.assertTrue(final_collab['consensus']['is_confirmed'])

    def test_collaborative_edit_and_confirmation_conflicts_return_409(self):
        meeting, _ = self.create_meeting_with_summary()
        mid = meeting['id']
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小明'})
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小華'})

        # First member saves edit on v1 -> becomes v2.
        status, _ = self.request(f'/api/meetings/{mid}/summary', 'PUT', {
            'summary': '小明的修改', 'decisions': [], 'action_items': [],
            'summary_revision': 1, 'updated_by': '小明',
        })
        self.assertEqual(status, 200)

        # Second member tries saving based on stale v1 -> 409 Conflict.
        status, conflict_edit = self.request(f'/api/meetings/{mid}/summary', 'PUT', {
            'summary': '小華的覆蓋嘗試', 'decisions': [], 'action_items': [],
            'summary_revision': 1, 'updated_by': '小華',
        })
        self.assertEqual(status, 409)
        self.assertIn('error', conflict_edit)
        self.assertEqual(self.request(f'/api/meetings/{mid}/summary')[1]['summary'], '小明的修改')

        # Confirming stale summary_revision=1 when current is 2 -> 409 Conflict.
        status, conflict_conf = self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小華', 'summary_revision': 1, 'status': 'confirmed',
        })
        self.assertEqual(status, 409)

        # Updating transcript makes summary stale; confirming stale summary -> 409 Conflict.
        status, _ = self.request(f'/api/meetings/{mid}', 'PUT', {
            'title': meeting['title'], 'transcript': TRANSCRIPT + '\n小美：補充測試。', 'revision': 1,
        })
        self.assertEqual(status, 200)
        self.assertEqual(self.request(f'/api/meetings/{mid}/collaboration')[1]['consensus']['status'], 'stale')
        status, stale_conf = self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小華', 'summary_revision': 2, 'status': 'confirmed',
        })
        self.assertEqual(status, 409)

    def test_permissions_for_non_member_edit_revoke_leave_and_delete(self):
        meeting, _ = self.create_meeting_with_summary()
        mid = meeting['id']
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小明'})
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小華'})
        self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小明', 'summary_revision': 1, 'status': 'confirmed',
        })

        # Non-participant trying to edit summary with member identity -> 403.
        status, _ = self.request(f'/api/meetings/{mid}/summary', 'PUT', {
            'summary': '未加入者編輯', 'decisions': [], 'action_items': [],
            'summary_revision': 1, 'updated_by': '路人',
        })
        self.assertEqual(status, 403)

        # Non-host member trying to revoke another member's confirmation -> 403.
        status, _ = self.request(
            f"/api/meetings/{mid}/confirmations/{quote('小明')}",
            'DELETE',
            **{'X-Member-Name': quote('小華')},
        )
        self.assertEqual(status, 403)

        # Member revoking their own confirmation -> 200.
        status, revoked = self.request(
            f"/api/meetings/{mid}/confirmations/{quote('小明')}",
            'DELETE',
            **{'X-Member-Name': quote('小明')},
        )
        self.assertEqual(status, 200)
        self.assertEqual(revoked['confirmations'], [])

        # Non-host member trying to remove host or delete meeting -> 403.
        status, _ = self.request(
            f"/api/meetings/{mid}/participants/{quote('小明')}",
            'DELETE',
            **{'X-Member-Name': quote('小華')},
        )
        self.assertEqual(status, 403)
        status, _ = self.request(
            f'/api/meetings/{mid}',
            'DELETE',
            {'revision': 1},
            **{'X-Member-Name': quote('小華')},
        )
        self.assertEqual(status, 403)

        # Host leaves -> remaining member is promoted to host and can delete meeting.
        status, left = self.request(
            f"/api/meetings/{mid}/participants/{quote('小明')}",
            'DELETE',
            **{'X-Member-Name': quote('小明')},
        )
        self.assertEqual(status, 200)
        self.assertEqual([(p['member_name'], p['role']) for p in left['participants']], [('小華', 'host')])

        status, _ = self.request(
            f'/api/meetings/{mid}',
            'DELETE',
            {'revision': 1},
            **{'X-Member-Name': quote('小華')},
        )
        self.assertEqual(status, 200)

    def test_module_d_overview_integration_and_confirmed_filter(self):
        m1, _ = self.create_meeting_with_summary(title='已確認會議')
        m2, _ = self.create_meeting_with_summary(title='未確認會議', transcript='小美：我負責簡報。')

        # Dual confirmation only on m1.
        self.request(f"/api/meetings/{m1['id']}/confirmations", 'POST', {
            'member_name': '小明', 'summary_revision': 1, 'status': 'confirmed',
        })
        self.request(f"/api/meetings/{m1['id']}/confirmations", 'POST', {
            'member_name': '小華', 'summary_revision': 1, 'status': 'confirmed',
        })

        status, all_items = self.request('/api/action-items')
        self.assertEqual(status, 200)
        self.assertEqual(len(all_items['items']), 3)
        confirmed_items = [i for i in all_items['items'] if i['meeting_confirmed']]
        self.assertEqual({i['task'] for i in confirmed_items}, {'前端畫面', '後端 API'})
        self.assertEqual(confirmed_items[0]['confirmed_count'], 2)
        self.assertEqual(confirmed_items[0]['confirmed_by'], ['小明', '小華'])

        status, only_confirmed = self.request('/api/action-items?confirmed=true')
        self.assertEqual(status, 200)
        self.assertEqual({i['meeting_id'] for i in only_confirmed['items']}, {m1['id']})

        status, only_unconfirmed = self.request('/api/action-items?confirmed=false')
        self.assertEqual(status, 200)
        self.assertEqual({i['meeting_id'] for i in only_unconfirmed['items']}, {m2['id']})

        self.assertEqual(self.request('/api/action-items?confirmed=maybe')[0], 400)

    def test_collaboration_validation_and_error_handling(self):
        status, meeting = self.request('/api/meetings', 'POST', {'title': '驗證測試', 'transcript': TRANSCRIPT})
        mid = meeting['id']

        self.assertEqual(self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '  '})[0], 400)
        self.assertEqual(self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': 'a' * 41})[0], 400)
        self.assertEqual(self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小明', 'role': 'admin'})[0], 400)
        # Confirming before summary exists -> 404.
        self.assertEqual(self.request(f'/api/meetings/{mid}/confirmations', 'POST', {'member_name': '小明'})[0], 404)
        # Cross-origin and missing meeting checks.
        self.assertEqual(self.request('/api/meetings/missing/collaboration')[0], 404)
        self.assertEqual(self.request('/api/meetings/missing/unknown')[0], 404)
        self.assertEqual(
            self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小明'}, Origin='http://evil.example')[0],
            403,
        )

    def test_legacy_db_migrates_for_module_c(self):
        legacy = Path(self.temp.name) / 'legacy_c.sqlite3'
        with sqlite3.connect(legacy) as db:
            db.execute('''CREATE TABLE meetings (id TEXT PRIMARY KEY, title TEXT NOT NULL,
                transcript TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL)''')
            db.execute('''CREATE TABLE summaries (meeting_id TEXT PRIMARY KEY, source_revision INTEGER NOT NULL,
                summary TEXT NOT NULL, decisions TEXT NOT NULL, action_items TEXT NOT NULL,
                provider TEXT NOT NULL DEFAULT 'heuristic', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)''')
            db.execute("INSERT INTO meetings VALUES ('m1','舊會議','原文',1,'2026-11-20','2026-11-20')")
            db.execute("INSERT INTO summaries VALUES ('m1',1,'舊摘要','[]','[]','heuristic','2026-11-20','2026-11-20')")
        db.close()

        store = Store(legacy)
        summary = store.get_summary('m1')
        self.assertEqual(summary['summary_revision'], 1)
        collab = store.confirm_summary('m1', {'member_name': '小明', 'summary_revision': 1})
        self.assertEqual(collab['consensus']['confirmed_count'], 1)

    def test_removing_member_clears_their_confirmation_and_breaks_consensus(self):
        meeting, _ = self.create_meeting_with_summary()
        mid = meeting['id']
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小明'})
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小華'})
        self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小明', 'summary_revision': 1, 'status': 'confirmed',
        })
        status, confirmed = self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小華', 'summary_revision': 1, 'status': 'confirmed',
        })
        self.assertEqual(status, 200)
        self.assertTrue(confirmed['consensus']['is_confirmed'])
        self.assertEqual(len(self.request('/api/action-items?confirmed=true')[1]['items']), 2)

        # Host removes 小華 -> 小華's confirmation must be deleted too, breaking consensus.
        status, after_kick = self.request(
            f"/api/meetings/{mid}/participants/{quote('小華')}",
            'DELETE',
            **{'X-Member-Name': quote('小明')},
        )
        self.assertEqual(status, 200)
        self.assertEqual([p['member_name'] for p in after_kick['participants']], ['小明'])
        self.assertEqual([c['member_name'] for c in after_kick['confirmations']], ['小明'])
        self.assertEqual(after_kick['consensus']['confirmed_count'], 1)
        self.assertEqual(after_kick['consensus']['status'], 'unconfirmed')
        self.assertFalse(after_kick['consensus']['is_confirmed'])
        self.assertEqual(self.request('/api/action-items?confirmed=true')[1]['items'], [])

        # Re-joining later does not restore the old confirmation automatically.
        status, rejoined = self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小華'})
        self.assertEqual(status, 200)
        self.assertEqual(rejoined['consensus']['confirmed_count'], 1)
        self.assertFalse(rejoined['consensus']['is_confirmed'])

    def test_missing_actor_is_rejected_for_collaborative_operations(self):
        meeting, _ = self.create_meeting_with_summary()
        mid = meeting['id']
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小明'})
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小華'})
        self.request(f'/api/meetings/{mid}/confirmations', 'POST', {
            'member_name': '小明', 'summary_revision': 1, 'status': 'confirmed',
        })

        # Missing actor on delete, kick, revoke, edit summary, regenerate summary -> 403.
        self.assertEqual(self.request(f'/api/meetings/{mid}', 'DELETE', {'revision': 1})[0], 403)
        self.assertEqual(self.request(f"/api/meetings/{mid}/participants/{quote('小華')}", 'DELETE')[0], 403)
        self.assertEqual(self.request(f"/api/meetings/{mid}/confirmations/{quote('小明')}", 'DELETE')[0], 403)
        self.assertEqual(self.request(f'/api/meetings/{mid}/summary', 'PUT', {
            'summary': '匿名竄改', 'decisions': [], 'action_items': [], 'summary_revision': 1,
        })[0], 403)
        self.assertEqual(self.request(f'/api/meetings/{mid}/summary', 'POST', {
            'provider': 'heuristic', 'summary_revision': 1,
        })[0], 403)

        # Spoofing another member via mismatched X-Member-Name header -> 403.
        self.assertEqual(self.request(
            f'/api/meetings/{mid}/confirmations', 'POST',
            {'member_name': '小明', 'summary_revision': 1, 'status': 'confirmed'},
            **{'X-Member-Name': quote('小華')},
        )[0], 403)

    def test_collaborative_edit_requires_revision_and_serializes_concurrent_writes(self):
        meeting, _ = self.create_meeting_with_summary()
        mid = meeting['id']
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小明'})
        self.request(f'/api/meetings/{mid}/participants', 'POST', {'member_name': '小華'})

        # Omitting summary_revision when editing/regenerating an existing collaborative summary -> 400.
        self.assertEqual(self.request(f'/api/meetings/{mid}/summary', 'PUT', {
            'summary': '缺少版本', 'decisions': [], 'action_items': [], 'updated_by': '小明',
        })[0], 400)
        self.assertEqual(self.request(f'/api/meetings/{mid}/summary', 'POST', {
            'provider': 'heuristic', 'updated_by': '小明',
        })[0], 400)

        # Concurrent PUT edits on the same summary_revision=1 cannot both succeed.
        barrier = threading.Barrier(2)

        def concurrent_edit(member_name):
            barrier.wait(timeout=5)
            return self.request(f'/api/meetings/{mid}/summary', 'PUT', {
                'summary': f'{member_name} 的並發修改',
                'decisions': [],
                'action_items': [],
                'summary_revision': 1,
                'updated_by': member_name,
            })

        with ThreadPoolExecutor(max_workers=2) as pool:
            res_a = pool.submit(concurrent_edit, '小明')
            res_b = pool.submit(concurrent_edit, '小華')
            status_a, body_a = res_a.result()
            status_b, body_b = res_b.result()

        self.assertEqual(sorted([status_a, status_b]), [200, 409])
        winner = body_a if status_a == 200 else body_b
        current = self.request(f'/api/meetings/{mid}/summary')[1]
        self.assertEqual(current['summary_revision'], 2)
        self.assertEqual(current['summary'], winner['summary'])


if __name__ == '__main__':
    unittest.main()
