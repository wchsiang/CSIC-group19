// Exercise browser event handlers without external dependencies.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function browser(draft, storage = new Map(draft ? [['csic19.meeting-input.draft.v1', JSON.stringify(draft)]] : [])) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      value: '', checked: false, hidden: true, dataset: {}, textContent: '', files: [],
      addEventListener(name, fn) { this[name] = fn; },
      setAttribute() {}, replaceChildren() {}, append() {}, focus() {}, click() {}, remove() {},
    });
    return elements.get(id);
  };
  const context = vm.createContext({
    document: {getElementById: element, querySelectorAll: () => [], createElement: () => element(Symbol()), body: {append() {}}},
    window: {confirm: () => true, addEventListener() {}},
    localStorage: {getItem: k => storage.get(k) || null, setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k)},
    fetch: async () => ({ok: true, json: async () => ({meetings: []})}),
    TextDecoder, Date, console, Blob, URL, setTimeout: fn => fn(),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8'), context);
  return {element, storage, context};
}
function file(name, text) {
  return {name, size: Buffer.byteLength(text), arrayBuffer: async () => new TextEncoder().encode(text).buffer};
}

test('UTF-8 import fills title and transcript without auto-saving', async () => {
  const {element: e} = browser();
  e('import-file').files = [file('分工.txt', '小明：週五完成。\n小華：收到。')];
  await e('import-file').onchange();
  assert.equal(e('title').value, '分工');
  assert.equal(e('transcript').value, '小明：週五完成。\n小華：收到。');
  assert.match(e('status').textContent, /請確認/);
  assert.equal(e('save').disabled, false);
});
test('invalid or oversized import preserves existing input', async () => {
  const {element: e} = browser();
  e('transcript').value = '原文';
  for (const upload of [file('bad.csv', '內容'), file('empty.txt', '  '), file('long.txt', 'a'.repeat(100001)),
    {name: 'bad.txt', size: 1, arrayBuffer: async () => new Uint8Array([255]).buffer}]) {
    e('import-file').files = [upload];
    await e('import-file').onchange();
    assert.equal(e('transcript').value, '原文');
    assert.equal(e('status').dataset.error, 'true');
  }
});
test('cancel import keeps existing text', async () => {
  const {element: e, context} = browser();
  e('transcript').value = '原文';
  context.window.confirm = () => false;
  e('import-file').files = [file('new.txt', '新文')];
  await e('import-file').onchange();
  assert.equal(e('transcript').value, '原文');
});
test('draft storage is opt-in and can be cleared', () => {
  const {element: e, storage} = browser();
  e('title').value = '草稿';
  e('title').input();
  assert.equal(storage.size, 0);
  e('keep-draft').checked = true;
  e('keep-draft').onchange();
  assert.equal(storage.size, 1);
  e('keep-draft').checked = false;
  e('keep-draft').onchange();
  assert.equal(storage.size, 0);
});
test('restore retains original revision for conflict detection', () => {
  const {element: e, storage} = browser({title: '未完成', transcript: '內容', current: {id: 'meeting-id', revision: 3}});
  assert.equal(e('draft-banner').hidden, false);
  e('restore').onclick();
  assert.equal(e('title').value, '未完成');
  assert.equal(e('transcript').value, '內容');
  assert.equal(JSON.parse([...storage.values()][0]).current.revision, 3);
  assert.deepEqual([...storage.keys()], ['csic19.draft.meeting-id']);
  assert.equal(e('keep-draft').checked, true);
});
test('storage failure keeps form input available', () => {
  const {element: e, context} = browser();
  context.localStorage.setItem = () => {throw new Error('quota');};
  e('title').value = '不可遺失';
  e('keep-draft').checked = true;
  e('title').input();
  assert.equal(e('title').value, '不可遺失');
  assert.equal(e('status').dataset.error, 'true');
});

function existingMeeting() {
  const meeting = {id: 'original', revision: 1, title: '原標題', transcript: '原文'};
  const setup = browser({title: '我的標題', transcript: '我的未儲存文字', current: meeting});
  setup.element('restore').onclick();
  return setup;
}
test('409 exposes recovery without discarding local text or stale revision', async () => {
  const {element: e, context} = existingMeeting();
  context.fetch = async () => ({ok: false, status: 409, json: async () => ({error: '版本衝突'})});
  await e('form').submit({preventDefault() {}});
  assert.equal(e('conflict-panel').hidden, false);
  assert.equal(e('transcript').value, '我的未儲存文字');
  assert.equal(e('save-copy').disabled, false);
});
test('save copy posts a new record without revision and switches to it', async () => {
  const {element: e, context} = existingMeeting();
  e('title').value = '字'.repeat(120);
  let payload;
  context.fetch = async (url, options) => {
    if (!options) return {ok: true, json: async () => ({meetings: []})};
    assert.equal(url, '/api/meetings');
    assert.equal(options.method, 'POST');
    payload = JSON.parse(options.body);
    return {ok: true, json: async () => ({...payload, id: 'copy', revision: 1})};
  };
  await e('save-copy').onclick();
  assert.equal(payload.transcript, '我的未儲存文字');
  assert.equal(payload.title, '字'.repeat(113) + ' (衝突備份)');
  assert.equal('revision' in payload, false);
  assert.equal(e('conflict-panel').hidden, true);
  assert.match(e('status').textContent, /另存/);
});
test('shared storage isolates two meetings and a new draft', () => {
  const first = browser();
  const second = browser(null, first.storage);
  const edit = (tab, id, title) => {
    vm.runInContext(id ? `render({id: '${id}', revision: 1})` : 'render(null)', tab.context);
    tab.element('keep-draft').checked = true;
    tab.element('title').value = title;
    tab.element('title').input();
  };
  edit(first, 'one', '第一場');
  edit(second, 'two', '第二場');
  edit(second, null, '新會議');
  vm.runInContext("render({id: 'one', revision: 2})", second.context);
  second.element('restore').onclick();
  assert.equal(second.element('title').value, '第一場');
  assert.equal(vm.runInContext('current.revision', second.context), 1);
  second.element('discard').onclick();
  assert.deepEqual([...first.storage.keys()], ['csic19.draft.two', 'csic19.draft.new']);
});
test('delete confirms, sends the visible revision and preserves input on conflict', async () => {
  const {element: e, context, storage} = existingMeeting();
  let requests = 0;
  let conflict = true;
  context.fetch = async (url, options) => {
    if (!options) return {ok: true, json: async () => ({meetings: []})};
    requests++;
    assert.equal(url, '/api/meetings/original');
    assert.equal(options.method, 'DELETE');
    assert.deepEqual(JSON.parse(options.body), {revision: 1});
    return conflict
      ? {ok: false, status: 409, json: async () => ({error: '版本衝突'})}
      : {ok: true, json: async () => ({id: 'original'})};
  };
  context.window.confirm = () => false;
  await e('delete').onclick();
  assert.equal(requests, 0);
  context.window.confirm = () => true;
  await e('delete').onclick();
  assert.equal(e('transcript').value, '我的未儲存文字');
  assert.equal(storage.size, 1);
  conflict = false;
  await e('delete').onclick();
  assert.equal(requests, 2);
  assert.equal(e('delete').hidden, true);
  assert.equal(e('transcript').value, '');
  assert.equal(storage.size, 0);
});
test('cancel or failed latest reload preserves local input', async () => {
  const {element: e, context} = existingMeeting();
  context.window.confirm = () => false;
  await e('reload-latest').onclick();
  assert.equal(e('transcript').value, '我的未儲存文字');
  context.window.confirm = () => true;
  context.fetch = async () => {throw new Error('offline');};
  await e('reload-latest').onclick();
  assert.equal(e('transcript').value, '我的未儲存文字');
  assert.equal(e('status').dataset.error, 'true');
});
test('confirmed reload replaces input and clears recovered draft', async () => {
  const {element: e, context, storage} = existingMeeting();
  context.fetch = async () => ({ok: true, json: async () => ({id: 'original', revision: 2, title: '最新', transcript: '新版'})});
  await e('reload-latest').onclick();
  assert.equal(e('transcript').value, '新版');
  assert.equal(storage.size, 0);
});
test('download preserves unsaved text and exports UTF-8 text only', async () => {
  const {element: e, context} = existingMeeting();
  let blob, anchor, revoked;
  context.URL = {createObjectURL: value => {blob = value; return 'blob:test';}, revokeObjectURL: value => {revoked = value;}};
  const createElement = context.document.createElement;
  context.document.createElement = tag => tag === 'a'
    ? (anchor = {click() {}, remove() {}})
    : createElement(tag);
  e('title').value = 'a/b';
  e('download').onclick();
  assert.equal(await blob.text(), '我的未儲存文字');
  assert.equal(anchor.download, 'a_b.txt');
  assert.equal(revoked, 'blob:test');
  assert.equal(e('transcript').value, '我的未儲存文字');
});

// Module D: to-do overview
const todos = [
  {id: 'a', meeting_id: 'm1', meeting_title: '分工', assignee: '小明', task: '前端', due: null, status: 'open', origin: 'ai', missing_from_source: false, summary_stale: false},
  {id: 'b', meeting_id: 'm1', meeting_title: '分工', assignee: '小華', task: '後端', due: '週五前', status: 'done', origin: 'manual', missing_from_source: false, summary_stale: true},
  {id: 'c', meeting_id: 'm2', meeting_title: '第二次', assignee: '小明', task: '測試', due: null, status: 'open', origin: 'ai', missing_from_source: true, summary_stale: false},
];
test('to-do filter hides done items unless requested and filters by assignee', () => {
  const {context} = browser();
  const ids = (options) => [...context.filterTodos(todos, options)].map(item => item.id);
  assert.deepEqual(ids({}), ['a', 'c']);
  assert.deepEqual(ids({showDone: true}), ['a', 'b', 'c']);
  assert.deepEqual(ids({assignee: '小明', showDone: true}), ['a', 'c']);
  assert.deepEqual([...context.todoAssignees(todos)].sort(), ['小明', '小華'].sort());
  assert.equal(context.todoStatusLabel(todos[1]), '✅ 已完成');
  assert.equal(context.todoStatusLabel(todos[2]), '⚠️ 原文已無此項');
});
test('loading the overview tolerates unrelated responses and counts open items', async () => {
  const {element: e, context} = browser();
  await context.loadTodos();
  assert.match(e('todo-status').textContent, /尚無待辦/);
  context.fetch = async () => ({ok: true, json: async () => ({items: todos})});
  await context.loadTodos();
  assert.equal(e('todo-count').textContent, '(2)');
  assert.match(e('todo-status').textContent, /顯示 2 項/);
});
test('checking a to-do sends only its status and reports failures without touching the form', async () => {
  const {element: e, context} = browser();
  e('transcript').value = '未儲存原文';
  const requests = [];
  context.fetch = async (url, options) => {
    if (!options) return {ok: true, json: async () => ({items: todos})};
    requests.push([url, options.method, JSON.parse(options.body)]);
    return {ok: true, json: async () => ({...todos[0], status: 'done'})};
  };
  await context.setTodoStatus(todos[0], true);
  await context.keepTodo(todos[2]);
  assert.deepEqual(requests, [
    ['/api/action-items/a', 'PUT', {status: 'done'}],
    ['/api/action-items/c', 'PUT', {keep: true}],
  ]);
  context.fetch = async (url, options) => options
    ? {ok: false, status: 404, json: async () => ({error: '找不到待辦事項。'})}
    : {ok: true, json: async () => ({items: todos})};
  await context.setTodoStatus(todos[0], false);
  assert.equal(e('todo-status').dataset.error, 'true');
  assert.equal(e('transcript').value, '未儲存原文');
});
test('dismissing a flagged to-do requires confirmation', async () => {
  const {context} = browser();
  let deletes = 0;
  context.fetch = async (url, options) => {
    if (options?.method === 'DELETE') deletes++;
    return {ok: true, json: async () => ({items: []})};
  };
  context.window.confirm = () => false;
  await context.dismissTodo(todos[2]);
  assert.equal(deletes, 0);
  context.window.confirm = () => true;
  await context.dismissTodo(todos[2]);
  assert.equal(deletes, 1);
});

// Module C: collaboration, shared confirmation, sync & confirmed filter
test('member identity saves to localStorage only when applied and joins meeting', async () => {
  const {element: e, context, storage} = browser();
  assert.equal(storage.size, 0);
  e('member-name-input').value = '小明';
  e('save-member-btn').onclick();
  assert.equal(storage.get('csic19.member.v1'), '小明');

  let joinedPayload = null;
  context.fetch = async (url, options) => {
    if (url === '/api/meetings/m1/participants' && options?.method === 'POST') {
      joinedPayload = JSON.parse(options.body);
      return {ok: true, json: async () => ({
        meeting_id: 'm1', meeting_revision: 1, summary_revision: 1,
        participants: [{member_name: '小明', role: 'host'}],
        confirmations: [],
        consensus: {status: 'unconfirmed', confirmed_count: 0, required_count: 2, is_confirmed: false},
      })};
    }
    return {ok: true, json: async () => ({meetings: []})};
  };
  vm.runInContext("current = {id: 'm1', revision: 1, updated_at: '2026-12-15T00:00:00Z'}", context);
  await e('join-meeting').onclick();
  assert.deepEqual(joinedPayload, {member_name: '小明'});
  assert.match(e('consensus-badge').textContent, /等待共同確認/);
  assert.match(e('collab-status').textContent, /已加入/);
});

test('confirming summary sends summary_revision and updates consensus badge', async () => {
  const {element: e, context} = browser();
  e('member-name-input').value = '小華';
  e('confirm-note').value = '同意分工';
  let sent = null;
  context.fetch = async (url, options) => {
    if (url === '/api/meetings/m1/confirmations') {
      sent = JSON.parse(options.body);
      return {ok: true, json: async () => ({
        meeting_id: 'm1', meeting_revision: 1, summary_revision: 2,
        participants: [{member_name: '小明', role: 'host'}, {member_name: '小華', role: 'member'}],
        confirmations: [
          {member_name: '小明', summary_revision: 2, status: 'confirmed', is_outdated: false, confirmed_at: '2026-12-15T00:00:00Z'},
          {member_name: '小華', summary_revision: 2, status: 'confirmed', note: '同意分工', is_outdated: false, confirmed_at: '2026-12-15T00:01:00Z'},
        ],
        consensus: {status: 'confirmed', confirmed_count: 2, required_count: 2, is_confirmed: true},
      })};
    }
    return {ok: true, json: async () => ({items: []})};
  };
  vm.runInContext("current = {id: 'm1', revision: 1}; currentSummary = {summary_revision: 2};", context);
  await e('confirm-summary').onclick();
  assert.deepEqual(sent, {member_name: '小華', summary_revision: 2, status: 'confirmed', note: '同意分工'});
  assert.match(e('consensus-badge').textContent, /雙人已共同確認/);
  assert.equal(e('revoke-confirmation').hidden, false);
});

test('sync warns without overwriting unsaved edits and reloads when clean', async () => {
  const {element: e, context} = browser();
  vm.runInContext("current = {id: 'm1', revision: 1, title: 'T', transcript: '本地未存', updated_at: '2026-12-15T00:00:00Z'}; currentSummary = {summary_revision: 1}; dirty = true;", context);
  e('transcript').value = '本地未存';
  context.fetch = async (url) => {
    if (url === '/api/meetings/m1/collaboration') {
      return {ok: true, json: async () => ({
        meeting_id: 'm1', meeting_revision: 2, summary_revision: 1,
        participants: [], confirmations: [],
        consensus: {status: 'stale', confirmed_count: 0, required_count: 2, is_confirmed: false},
      })};
    }
    return {ok: true, json: async () => ({id: 'm1', revision: 2, title: 'T', transcript: '遠端新版', updated_at: '2026-12-15T00:02:00Z'})};
  };
  await context.syncMeetingState(false);
  assert.equal(e('transcript').value, '本地未存');
  assert.equal(e('collab-status').dataset.error, 'true');

  vm.runInContext('dirty = false;', context);
  await context.syncMeetingState(false);
  assert.equal(e('transcript').value, '遠端新版');
  assert.match(e('collab-status').textContent, /已同步/);
});

test('to-do filter supports onlyConfirmed option', () => {
  const {context} = browser();
  const sample = [
    {...todos[0], meeting_confirmed: true},
    {...todos[2], meeting_confirmed: false},
  ];
  const ids = [...context.filterTodos(sample, {onlyConfirmed: true})].map(i => i.id);
  assert.deepEqual(ids, ['a']);
});

test('toast notifications appear for member switch and skip typing indicators', async () => {
  const {element: e, context} = browser();
  const toasts = [];
  e('toast-container').append = node => toasts.push(node);
  context.setTimeout = () => {};

  e('title').value = '打字中';
  e('title').input();
  assert.equal(toasts.length, 0);

  e('member-name-input').value = '小明';
  e('save-member-btn').onclick();
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].className, 'toast');

  const fetched = [];
  context.fetch = async (url, options) => {
    fetched.push([url, options?.method || 'GET']);
    if (url.includes('/participants/')) {
      return {ok: true, json: async () => ({
        meeting_id: 'm1', meeting_revision: 1, summary_revision: 1,
        participants: [{member_name: '小明', role: 'host'}], confirmations: [],
        consensus: {status: 'unconfirmed', confirmed_count: 1, required_count: 2, is_confirmed: false},
      })};
    }
    return {ok: true, json: async () => ({items: []})};
  };
  vm.runInContext("current = {id: 'm1', revision: 1};", context);
  await context.leaveMeeting('小華');
  assert.ok(fetched.some(([url, method]) => url === '/api/action-items' && method === 'GET'));
  assert.equal(toasts.length, 2);
});

test('manual sync and 409 reload confirm before discarding unsaved edits', async () => {
  const {element: e, context} = browser();
  vm.runInContext("current = {id: 'm1', revision: 1, title: 'T', transcript: '本地未存', updated_at: '2026-12-15T00:00:00Z'}; currentSummary = {summary_revision: 1}; dirty = true;", context);
  e('transcript').value = '本地未存';
  e('member-name-input').value = '小明';
  context.window.confirm = () => false;
  context.fetch = async (url, options) => {
    if (url === '/api/meetings/m1/confirmations' && options?.method === 'POST') {
      return {ok: false, status: 409, json: async () => ({error: '整理結果已更新'})};
    }
    if (url === '/api/meetings/m1/collaboration') {
      return {ok: true, json: async () => ({
        meeting_id: 'm1', meeting_revision: 2, summary_revision: 2,
        participants: [], confirmations: [],
        consensus: {status: 'unconfirmed', confirmed_count: 0, required_count: 2, is_confirmed: false},
      })};
    }
    return {ok: true, json: async () => ({id: 'm1', revision: 2, title: 'T', transcript: '遠端新版', updated_at: '2026-12-15T00:02:00Z'})};
  };

  await context.syncMeetingState(true);
  assert.equal(e('transcript').value, '本地未存');
  assert.equal(e('collab-status').dataset.error, 'true');

  await context.submitConfirmation('confirmed');
  assert.equal(e('transcript').value, '本地未存');

  vm.runInContext('dirty = false;', context);
  e('summary-edit-form').hidden = false;
  e('edit-summary-text').value = '編輯中的摘要';
  await context.syncMeetingState(true);
  assert.equal(e('summary-edit-form').hidden, false);
  assert.equal(e('edit-summary-text').value, '編輯中的摘要');
});

test('stale async responses do not overwrite switched meeting and 404/error sync states are reported', async () => {
  const {element: e, context} = browser();
  vm.runInContext("current = {id: 'm1', revision: 1, title: 'M1', transcript: '一', updated_at: '2026-12-15T00:00:00Z'}; currentSummary = {summary_revision: 1};", context);
  e('transcript').value = '一';
  context.fetch = async (url) => {
    if (url === '/api/meetings/m1/collaboration') {
      return {ok: true, json: async () => ({
        meeting_id: 'm1', meeting_revision: 2, summary_revision: 1,
        participants: [], confirmations: [],
        consensus: {status: 'stale', confirmed_count: 0, required_count: 2, is_confirmed: false},
      })};
    }
    if (url === '/api/meetings/m1') {
      vm.runInContext("current = {id: 'm2', revision: 1, title: 'M2', transcript: '二', updated_at: '2026-12-15T00:01:00Z'};", context);
      e('transcript').value = '二';
      return {ok: true, json: async () => ({id: 'm1', revision: 2, title: 'M1', transcript: '舊會議更新', updated_at: '2026-12-15T00:02:00Z'})};
    }
    return {ok: true, json: async () => ({meetings: []})};
  };
  await context.syncMeetingState(false);
  assert.equal(vm.runInContext('current.id', context), 'm2');
  assert.equal(e('transcript').value, '二');

  context.fetch = async () => ({ok: false, status: 500, json: async () => ({error: '伺服器錯誤'})});
  await context.syncMeetingState(false);
  assert.equal(e('collab-status').dataset.error, 'true');
  assert.match(e('collab-status').textContent, /自動同步失敗/);

  let listed = 0;
  context.fetch = async (url) => {
    if (url === '/api/meetings') listed++;
    if (url === '/api/meetings/m2/collaboration') {
      return {ok: false, status: 404, json: async () => ({error: '找不到會議。'})};
    }
    return {ok: true, json: async () => ({meetings: []})};
  };
  await context.syncMeetingState(false);
  assert.equal(e('collab-status').dataset.error, 'true');
  assert.match(e('collab-status').textContent, /已被其他成員刪除/);
  assert.ok(listed >= 1);
});

test('manual sync protects transcript and summary edits started while fetching latest data', async () => {
  const {element: e, context} = browser();
  vm.runInContext("current = {id: 'm1', revision: 1, title: 'T', transcript: '舊版', updated_at: '2026-12-15T00:00:00Z'}; currentSummary = {summary_revision: 1};", context);
  e('title').value = 'T';
  e('transcript').value = '舊版';

  // Case 1: user starts editing transcript while /api/meetings/m1 is in flight.
  context.fetch = async (url) => {
    if (url === '/api/meetings/m1/collaboration') {
      return {ok: true, json: async () => ({
        meeting_id: 'm1', meeting_revision: 2, summary_revision: 1,
        participants: [], confirmations: [],
        consensus: {status: 'stale', confirmed_count: 0, required_count: 2, is_confirmed: false},
      })};
    }
    if (url === '/api/meetings/m1') {
      e('transcript').value = '同步期間剛輸入的文字';
      e('transcript').input();
      return {ok: true, json: async () => ({id: 'm1', revision: 2, title: 'T', transcript: '遠端覆蓋文字', updated_at: '2026-12-15T00:02:00Z'})};
    }
    return {ok: true, json: async () => ({items: [], meetings: []})};
  };
  await e('sync-now').onclick();
  assert.equal(e('transcript').value, '同步期間剛輸入的文字');
  assert.equal(e('collab-status').dataset.error, 'true');
  assert.equal(e('transcript').disabled, false);

  // Case 2: user opens summary edit form while /api/meetings/m1 is in flight.
  vm.runInContext('dirty = false;', context);
  e('transcript').value = '舊版';
  context.fetch = async (url) => {
    if (url === '/api/meetings/m1/collaboration') {
      return {ok: true, json: async () => ({
        meeting_id: 'm1', meeting_revision: 2, summary_revision: 2,
        participants: [], confirmations: [],
        consensus: {status: 'unconfirmed', confirmed_count: 0, required_count: 2, is_confirmed: false},
      })};
    }
    if (url === '/api/meetings/m1') {
      e('summary-edit-form').hidden = false;
      e('edit-summary-text').value = '同步期間編輯摘要';
      return {ok: true, json: async () => ({id: 'm1', revision: 2, title: 'T', transcript: '遠端新版', updated_at: '2026-12-15T00:03:00Z'})};
    }
    return {ok: true, json: async () => ({items: [], meetings: []})};
  };
  await context.syncMeetingState(true);
  assert.equal(e('summary-edit-form').hidden, false);
  assert.equal(e('edit-summary-text').value, '同步期間編輯摘要');
  assert.equal(e('collab-status').dataset.error, 'true');
});
