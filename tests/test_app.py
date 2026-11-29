import json
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from http.server import ThreadingHTTPServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import Store, handler_for


class MeetingAPI(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = Path(self.temp.name) / 'test.sqlite3'
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), handler_for(Store(self.db)))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f'http://127.0.0.1:{self.server.server_port}'

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temp.cleanup()

    def request(self, path, method='GET', data=None, **headers):
        body = json.dumps(data).encode() if data is not None else None
        request = Request(self.base + path, data=body, method=method,
                          headers={'Content-Type': 'application/json', **headers})
        try:
            response = urlopen(request)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.loads(response.read())

    def create(self):
        status, meeting = self.request('/api/meetings', 'POST',
                                       {'title': '  CP2 分工  ', 'transcript': '小明：週五交付。\n小華：我負責測試。'})
        self.assertEqual(status, 201)
        return meeting

    def test_create_load_list_and_persist(self):
        meeting = self.create()
        self.assertEqual(meeting['title'], 'CP2 分工')
        self.assertEqual(self.request('/api/meetings/' + meeting['id'])[1], meeting)
        items = self.request('/api/meetings')[1]['meetings']
        self.assertEqual(items[0]['id'], meeting['id'])
        self.assertNotIn('transcript', items[0])
        self.assertEqual(Store(self.db).get(meeting['id']), meeting)

    def test_update_and_reject_stale_write(self):
        meeting = self.create()
        path = '/api/meetings/' + meeting['id']
        update = {**meeting, 'transcript': '新版本內容'}
        status, saved = self.request(path, 'PUT', update)
        self.assertEqual(status, 200)
        self.assertEqual(saved['revision'], 2)
        self.assertEqual(self.request(path, 'PUT', update)[0], 409)
        self.assertEqual(self.request(path)[1]['transcript'], '新版本內容')

    def test_invalid_input_does_not_create_records(self):
        for data in [[], {}, {'title': ' ', 'transcript': '內容'},
                     {'title': '標題', 'transcript': '\n '},
                     {'title': 'a' * 121, 'transcript': '內容'},
                     {'title': '標題', 'transcript': 'a' * 100001}]:
            with self.subTest(data_type=type(data).__name__):
                self.assertEqual(self.request('/api/meetings', 'POST', data)[0], 400)
        self.assertEqual(self.request('/api/meetings')[1]['meetings'], [])

    def test_delete_requires_latest_revision(self):
        meeting = self.create()
        path = '/api/meetings/' + meeting['id']
        self.assertEqual(self.request(path, 'DELETE', {'revision': True})[0], 400)
        self.assertEqual(self.request(path, 'DELETE', {'revision': 1}, Origin='https://example.com')[0], 403)
        self.assertEqual(self.request(path, 'PUT', {**meeting, 'transcript': '最新內容'})[0], 200)
        self.assertEqual(self.request(path, 'DELETE', {'revision': 1})[0], 409)
        self.assertEqual(self.request(path)[1]['transcript'], '最新內容')
        self.assertEqual(self.request(path, 'DELETE', {'revision': 2}), (200, {'id': meeting['id']}))
        self.assertEqual(self.request(path)[0], 404)
        self.assertEqual(self.request(path, 'DELETE', {'revision': 2})[0], 404)
        self.assertEqual(self.request('/api/meetings')[1]['meetings'], [])

    def test_parallel_update_and_delete_cannot_both_win(self):
        meeting = self.create()
        path = '/api/meetings/' + meeting['id']
        start = threading.Barrier(2)

        def write(method, data):
            start.wait(timeout=5)
            return self.request(path, method, data)[0]

        with ThreadPoolExecutor(max_workers=2) as pool:
            update = pool.submit(write, 'PUT', {**meeting, 'transcript': '並行更新'})
            delete = pool.submit(write, 'DELETE', {'revision': meeting['revision']})
            statuses = update.result(), delete.result()
        self.assertIn(statuses, [(200, 409), (404, 200)])
        self.assertEqual(self.request(path)[0], 200 if statuses[0] == 200 else 404)

    def test_missing_record_and_cross_origin(self):
        self.assertEqual(self.request('/api/meetings/missing')[0], 404)
        self.assertEqual(self.request('/api/meetings/missing', 'PUT',
                                     {'title': '標題', 'transcript': '內容', 'revision': 1})[0], 404)
        self.assertEqual(self.request('/api/meetings', 'POST',
                                     {'title': '標題', 'transcript': '內容'}, Origin='https://example.com')[0], 403)

    def test_ui_assets_are_served(self):
        for path, expected in [('/', b'<!doctype html>'), ('/app.js', b'renderList'), ('/style.css', b':root')]:
            with urlopen(self.base + path) as response:
                self.assertEqual(response.status, 200)
                self.assertIn(expected, response.read())


    # --- Meeting list as the sync poll target ---

    def poll(self, etag=None):
        headers = {'If-None-Match': etag} if etag else {}
        try:
            response = urlopen(Request(self.base + '/api/meetings', headers=headers))
        except HTTPError as error:
            response = error
        with response:
            return response.status, response.headers.get('ETag'), response.read()

    def test_unchanged_list_returns_304(self):
        self.create()
        status, etag, body = self.poll()
        self.assertEqual(status, 200)
        self.assertTrue(etag)
        status, again, body = self.poll(etag)
        self.assertEqual((status, body), (304, b''))
        self.assertEqual(again, etag)
        # A list of tags, as browsers may send, also matches.
        self.assertEqual(self.poll(f'"other", {etag}')[0], 304)
        self.assertEqual(self.poll('"stale"')[0], 200)

    def test_list_etag_changes_on_every_kind_of_change(self):
        _, empty_tag, _ = self.poll()
        meeting = self.create()                                     # added
        _, tag1, _ = self.poll(empty_tag)
        self.assertNotEqual(tag1, empty_tag)
        path = f"/api/meetings/{meeting['id']}"
        text = meeting['transcript']
        updated = self.request(path, 'PUT', {'title': meeting['title'], 'transcript': text + '\n新增一行',
                                             'revision': 1})[1]
        status, tag2, _ = self.poll(tag1)                           # transcript line added
        self.assertEqual(status, 200)
        updated = self.request(path, 'PUT', {'title': meeting['title'], 'transcript': text.split('\n')[0],
                                             'revision': updated['revision']})[1]
        status, tag3, _ = self.poll(tag2)                           # line removed
        self.assertEqual(status, 200)
        self.request(path, 'DELETE', {'revision': updated['revision']})
        status, tag5, body = self.poll(tag3)                        # meeting removed
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)['meetings'], [])
        self.assertEqual(len({empty_tag, tag1, tag2, tag3}), 4)
        self.assertEqual(tag5, empty_tag)

    # --- The open meeting's summary is polled by its content hash (summaries have no versions) ---

    def poll_summary(self, meeting_id, etag=None):
        headers = {'If-None-Match': etag} if etag else {}
        try:
            response = urlopen(Request(f'{self.base}/api/meetings/{meeting_id}/summary', headers=headers))
        except HTTPError as error:
            response = error
        with response:
            return response.status, response.headers.get('ETag'), response.read()

    def edit_summary(self, meeting_id, text):
        return self.request(f'/api/meetings/{meeting_id}/summary', 'PUT',
                            {'summary': text, 'decisions': ['決定'], 'action_items': []})

    def test_summary_etag_is_its_content_hash(self):
        meeting = self.create()
        self.assertEqual(self.poll_summary(meeting['id'])[0], 404)
        status, generated = self.request(f"/api/meetings/{meeting['id']}/summary", 'POST')
        self.assertEqual(status, 201)
        self.assertTrue(generated['hash'])
        status, tag, body = self.poll_summary(meeting['id'])
        self.assertEqual((status, tag), (200, f'"{generated["hash"]}"'))
        self.assertEqual(self.poll_summary(meeting['id'], tag)[:2], (304, tag))
        status, edited = self.edit_summary(meeting['id'], '人工修改的摘要')
        self.assertEqual(status, 200)
        self.assertNotEqual(edited['hash'], generated['hash'])
        status, tag2, body = self.poll_summary(meeting['id'], tag)
        self.assertEqual((status, tag2), (200, f'"{edited["hash"]}"'))
        self.assertEqual(json.loads(body)['summary'], '人工修改的摘要')
        # Saving the same content again keeps the hash, so other tabs see nothing new.
        self.assertEqual(self.edit_summary(meeting['id'], '人工修改的摘要')[1]['hash'], edited['hash'])
        self.assertEqual(self.poll_summary(meeting['id'], tag2)[0], 304)

    def test_list_has_no_summary_fields(self):
        self.create()
        row = self.request('/api/meetings')[1]['meetings'][0]
        self.assertEqual(set(row), {'id', 'title', 'revision', 'created_at', 'updated_at'})


if __name__ == '__main__':
    unittest.main()
