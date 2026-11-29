// Exercise browser event handlers without external dependencies.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function browser(draft, storage = new Map(draft ? [['csic19.meeting-input.draft.v1', JSON.stringify(draft)]] : []),
  fetch = async () => ({ok: true, json: async () => ({meetings: []})})) {
  const elements = new Map();
  // Minimal elements: children are tracked so code can read rows back with querySelector('.x' | 'tag').
  const make = (props = {}) => ({
    value: '', checked: false, hidden: true, dataset: {}, textContent: '', files: [], style: {}, children: [],
    parent: null, className: '', tagName: '',
    addEventListener(name, fn) { this[name] = fn; },
    setAttribute(name, value) { (this.attributes ||= {})[name] = value; }, focus() {}, click() {},
    append(...nodes) { for (const n of nodes) if (n && typeof n === 'object') { n.parent?.removeChild(n); n.parent = this; this.children.push(n); } },
    prepend(...nodes) { const rest = this.children; this.children = []; this.append(...nodes); this.children.push(...rest); },
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
    removeChild(n) { this.children = this.children.filter(c => c !== n); },
    remove() { this.parent?.removeChild(this); this.parent = null; },
    querySelectorAll(selector) {
      const match = n => (selector.startsWith('.') ? String(n.className).split(/\s+/).includes(selector.slice(1))
        : n.tagName === selector.toUpperCase());
      const out = [];
      const walk = n => { for (const c of n.children || []) { if (match(c)) out.push(c); walk(c); } };
      walk(this);
      return out;
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    ...props,
  });
  const element = id => {
    if (!elements.has(id)) elements.set(id, make());
    return elements.get(id);
  };
  // Sync timers are recorded, not run, so tests can step the poll loop by hand.
  const timers = new Map();
  let nextTimer = 1;
  const listeners = {};
  const on = target => (name, fn) => { (listeners[`${target}:${name}`] ||= []).push(fn); };
  const context = vm.createContext({
    document: {getElementById: element, querySelectorAll: () => [], createElement: tag => make({tagName: tag.toUpperCase(), hidden: false}), body: {append() {}},
      visibilityState: 'visible', addEventListener: on('document')},
    window: {confirm: () => true, addEventListener: on('window'),
      setTimeout: (fn, ms) => { timers.set(nextTimer, {fn, ms}); return nextTimer++; },
      clearTimeout: id => timers.delete(id)},
    localStorage: {getItem: k => storage.get(k) || null, setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k)},
    fetch,
    TextDecoder, Date, console, Blob, URL, AbortController, setTimeout: fn => fn(),
  });
  for (const script of ['app.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../static', script), 'utf8'), context);
  }
  const fire = async (name, target = 'window') => { for (const fn of listeners[`${target}:${name}`] || []) await fn(); };
  return {element, storage, context, timers, fire};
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
    if (options?.method !== 'DELETE') return {ok: true, json: async () => ({meetings: []})};   // list polls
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
  context.document.createElement = () => (anchor = {click() {}, remove() {}});
  e('title').value = 'a/b';
  e('download').onclick();
  assert.equal(await blob.text(), '我的未儲存文字');
  assert.equal(anchor.download, 'a_b.txt');
  assert.equal(revoked, 'blob:test');
  assert.equal(e('transcript').value, '我的未儲存文字');
});

// --- Background sync (static/app.js) ---
const json = (status, body, etag) => ({status, ok: status >= 200 && status < 300,
  headers: {get: name => (name === 'ETag' ? etag : null)}, json: async () => body});
const meetingRow = m => ({id: m.id, title: m.title, revision: m.revision,
  created_at: m.updated_at, updated_at: m.updated_at});
// A fake server: the list's ETag is derived from its content, like app.py.
function fakeServer(state) {
  const requests = [];
  const fetch = async (url, options = {}) => {
    requests.push({url, options});
    if (state.fail) { const f = state.fail; state.fail = typeof f === 'number' ? f - 1 || null : f; throw new Error('network'); }
    if (url === '/api/meetings') {
      if (state.listStatus) return json(state.listStatus, {error: 'boom'});
      const body = {meetings: state.meetings.map(meetingRow)};
      const etag = JSON.stringify(body);
      return options.headers?.['If-None-Match'] === etag ? json(304, null, etag) : json(200, body, etag);
    }
    const id = url.split('/')[3];
    if (url.endsWith('/summary')) {
      const summary = state.summaries[id];
      if (!summary) return json(404, {error: 'none'});
      const etag = `"${summary.hash}"`;   // like app.py: the content hash
      return options.headers?.['If-None-Match'] === etag ? json(304, null, etag) : json(200, summary, etag);
    }
    const meeting = state.meetings.find(m => m.id === id);
    return meeting ? json(200, meeting) : json(404, {error: 'gone'});
  };
  return {fetch, requests};
}
const MEETING = {id: 'm1', title: '會議', transcript: '一\n二\n三', revision: 1, updated_at: '2026-11-24T00:00:00Z'};
async function syncing(state = {}) {
  const s = {meetings: [MEETING], summaries: {}, ...state};
  const server = fakeServer(s);
  const b = browser(undefined, undefined, server.fetch);
  await b.context.syncNow(); // let the startup poll finish: its list is the baseline
  b.context.render({...MEETING});
  await b.context.syncNow();
  server.requests.length = 0;
  const pollTimers = () => [...b.timers.values()].filter(t => t.ms !== 5000);
  return {...b, e: b.element, state: s, server, pollTimers};
}
const listPolls = server => server.requests.filter(r => r.url === '/api/meetings');
const update = (state, changes) => {
  const m = state.meetings[0];
  state.meetings[0] = {...m, ...changes, revision: m.revision + 1, updated_at: '2026-11-24T01:00:00Z'};
};

test('poll sends the ETag back; an unchanged list is a 304 and stays synced', async () => {
  const {context, server, e} = await syncing();
  await context.syncNow();
  assert.equal(listPolls(server).length, 1);
  assert.ok(listPolls(server)[0].options.headers['If-None-Match']);
  assert.equal(e('sync-status').dataset.offline, 'false');
  assert.equal(e('sync-label').textContent, '已同步');
  assert.equal(e('sync-time').textContent, '');
});
test('offline only after two consecutive failures, with back-off, then recovers', async () => {
  const {context, state, e, pollTimers} = await syncing();
  state.fail = true;
  await context.syncNow();
  assert.equal(e('sync-status').dataset.offline, 'false');      // one failure is just retried
  assert.deepEqual(pollTimers().map(t => t.ms), [3000]);
  await context.syncNow();
  assert.equal(e('sync-status').dataset.offline, 'true');
  assert.equal(e('sync-label').textContent, '離線');
  assert.match(e('sync-time').textContent, /最後同步/);
  assert.match(e('sync-status').title, /最後同步/);
  assert.equal(e('offline-hint').hidden, false);               // warning next to the save button
  assert.deepEqual(pollTimers().map(t => t.ms), [6000]);
  await context.syncNow();
  await context.syncNow();
  await context.syncNow();
  assert.deepEqual(pollTimers().map(t => t.ms), [30000]);       // capped
  state.fail = null;
  await context.syncNow();
  assert.equal(e('sync-status').dataset.offline, 'false');
  assert.equal(e('offline-hint').hidden, true);
  assert.deepEqual(pollTimers().map(t => t.ms), [3000]);
});
test('server errors count as offline; client errors are reported but not offline', async () => {
  const {context, state, e} = await syncing();
  state.listStatus = 503;
  await context.syncNow();
  await context.syncNow();
  assert.equal(e('sync-status').dataset.offline, 'true');
  state.listStatus = null;
  await context.syncNow();
  state.listStatus = 400;
  await context.syncNow();
  await context.syncNow();
  assert.equal(e('sync-status').dataset.offline, 'false');
  assert.match(e('list-status').textContent, /boom/);
});
test('a hung poll is aborted by the timeout and counts as a failure', async () => {
  const {context, timers, e} = await syncing();
  context.fetch = (url, {signal}) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const pending = context.syncNow();
  const timeout = [...timers.values()].find(t => t.ms === 5000);
  assert.ok(timeout);
  timeout.fn();
  await pending;
  assert.equal(e('sync-status').dataset.offline, 'false');
  const second = context.syncNow();
  [...timers.values()].find(t => t.ms === 5000).fn();
  await second;
  assert.equal(e('sync-status').dataset.offline, 'true');
});
test('the browser offline event marks offline at once; online polls immediately', async () => {
  const {context, server, e, fire} = await syncing();
  await fire('offline');
  assert.equal(e('sync-status').dataset.offline, 'true');
  await fire('online');
  assert.equal(listPolls(server).length, 1);
  assert.equal(e('sync-status').dataset.offline, 'false');
});
test('a hidden tab stops polling; becoming visible or focused polls at once', async () => {
  const {context, server, fire, pollTimers} = await syncing();
  assert.equal(pollTimers().length, 1);
  context.document.visibilityState = 'hidden';
  await fire('visibilitychange', 'document');
  assert.equal(pollTimers().length, 0);
  context.document.visibilityState = 'visible';
  await fire('visibilitychange', 'document');
  assert.equal(listPolls(server).length, 1);
  assert.equal(pollTimers().length, 1);
  await fire('focus');
  assert.equal(listPolls(server).length, 2);
});
test('a busy tab skips the poll but keeps the schedule', async () => {
  const {context, server, pollTimers} = await syncing();
  context.setBusy(true);
  await context.syncNow();
  assert.equal(server.requests.length, 0);
  assert.equal(pollTimers().length, 1);
  context.setBusy(false);
});
// --- The meeting list follows this tab's own writes at once ---
const typeInto = (e, id, value) => { e(id).value = value; e(id).input(); };
const listTitles = b => b.e('meetings').children.map(button => button.children[0].textContent);
// Answers meeting PUT and DELETE like app.py, so the next list reflects the write.
function meetingWrites(b) {
  const fetch = b.context.fetch;
  b.context.fetch = async (url, options = {}) => {
    if (url === '/api/meetings/m1' && options.method === 'PUT') {
      update(b.state, JSON.parse(options.body));
      return json(200, b.state.meetings[0]);
    }
    if (url === '/api/meetings/m1' && options.method === 'DELETE') {
      b.state.meetings = [];
      return json(200, {id: 'm1'});
    }
    return fetch(url, options);
  };
}

test('saving updates the meeting list at once, not at the next poll', async () => {
  const b = await syncing();
  meetingWrites(b);
  typeInto(b.e, 'title', '新標題');
  await b.e('form').submit({preventDefault() {}});
  assert.deepEqual(listTitles(b), ['新標題']);
});
test('deleting removes the meeting from the list at once', async () => {
  const b = await syncing();
  meetingWrites(b);
  await b.e('delete').onclick();
  assert.deepEqual(listTitles(b), []);
});
test('a poll already in flight before a save does not leave the list stale', async () => {
  const b = await syncing();
  meetingWrites(b);
  const fetch = b.context.fetch;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let held = false;
  b.context.fetch = async (url, options = {}) => {
    if (url === '/api/meetings' && !options.method && !held) {
      held = true;
      const stale = await fetch(url, options);   // the list as it was before the save
      await gate;
      return stale;
    }
    return fetch(url, options);
  };
  const pending = b.context.syncNow();
  await new Promise(resolve => setImmediate(resolve));
  typeInto(b.e, 'title', '新標題');
  const saving = b.e('form').submit({preventDefault() {}});
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([pending, saving]);
  assert.deepEqual(listTitles(b), ['新標題']);
});

// --- Changes from other devices are shown, never applied by themselves ---
const marked = b => b.e('meetings').children.filter(button => button.dataset.updated === 'true')
  .map(button => button.dataset.id);
const panel = e => ({
  shown: !e('conflict-panel').hidden, text: e('conflict-text').textContent,
  buttons: ['save-copy', 'reload-latest', 'close-meeting'].filter(id => !e(id).hidden)
    .map(id => (id === 'save-copy' ? '另存為新會議' : e(id).textContent)),   // its label is static HTML
});

test('a remote update with nothing unsaved is shown, not applied, until 更新', async () => {
  const {context, state, e} = await syncing();
  update(state, {transcript: '他的版本'});
  await context.syncNow();
  assert.equal(e('transcript').value, '一\n二\n三');
  assert.match(panel(e).text, /其他裝置更新（版本 2）/);
  assert.deepEqual(panel(e).buttons, ['更新']);
  context.window.confirm = () => assert.fail('nothing unsaved: no confirmation');
  await e('reload-latest').onclick();
  assert.equal(e('transcript').value, '他的版本');
  assert.equal(panel(e).shown, false);
});
test('a remote update over unsaved input offers save as new or discard; typing switches the notice', async () => {
  const {context, state, e} = await syncing();
  update(state, {transcript: '他的版本'});
  await context.syncNow();
  typeInto(e, 'transcript', '我還沒儲存');
  assert.deepEqual(panel(e).buttons, ['另存為新會議', '捨棄變更並載入最新版']);
  assert.match(panel(e).text, /尚未儲存/);
  await context.syncNow();                            // later polls keep my input
  assert.equal(e('transcript').value, '我還沒儲存');
  let asked = 0;
  context.window.confirm = () => { asked++; return false; };
  await e('reload-latest').onclick();
  assert.equal(asked, 1);
  assert.equal(e('transcript').value, '我還沒儲存');
  context.window.confirm = () => true;
  await e('reload-latest').onclick();
  assert.equal(e('transcript').value, '他的版本');
});
test('a save that hits a newer version shows the same choices', async () => {
  const {context, state, e} = await syncing();
  update(state, {transcript: '他的版本'});
  typeInto(e, 'transcript', '我的版本');
  const fetch = context.fetch;
  context.fetch = async (url, options = {}) => (options.method === 'PUT' ? json(409, {error: '此會議已被更新。'}) : fetch(url, options));
  await e('form').submit({preventDefault() {}});
  assert.deepEqual(panel(e).buttons, ['另存為新會議', '捨棄變更並載入最新版']);
  assert.equal(e('transcript').value, '我的版本');
});
test('deleted elsewhere: closing asks only when something is unsaved; saving as new keeps the input', async () => {
  const {context, state, e} = await syncing();
  state.meetings = [];
  await context.syncNow();
  assert.match(panel(e).text, /其他裝置刪除/);
  assert.deepEqual(panel(e).buttons, ['關閉']);
  typeInto(e, 'title', '我的標題');
  assert.deepEqual(panel(e).buttons, ['另存為新會議', '捨棄變更']);
  const posted = [];
  const fetch = context.fetch;
  context.fetch = async (url, options = {}) => {
    if (options.method === 'POST') {
      posted.push(JSON.parse(options.body));
      const saved = {...JSON.parse(options.body), id: 'm2', revision: 1, updated_at: '2026-11-24T02:00:00Z'};
      state.meetings.push(saved);
      return json(201, saved);
    }
    return fetch(url, options);
  };
  await e('save-copy').onclick();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].transcript, '一\n二\n三');
  assert.equal(vm.runInContext('current', context).id, 'm2');
  assert.equal(panel(e).shown, false);
});
test('deleted elsewhere with nothing unsaved: 關閉 clears the form without asking', async () => {
  const {context, state, e} = await syncing();
  state.meetings = [];
  await context.syncNow();
  context.window.confirm = () => assert.fail('nothing unsaved: no confirmation');
  e('close-meeting').onclick();
  assert.equal(vm.runInContext('current', context), null);
  assert.equal(panel(e).shown, false);
});

test('the list marks meetings changed on other devices, not this tab\'s own saves', async () => {
  const other = {...MEETING, id: 'm2', title: '另一場'};
  const b = await syncing({meetings: [MEETING, other]});
  meetingWrites(b);
  assert.deepEqual(marked(b), []);                    // the first list is the baseline
  typeInto(b.e, 'title', '我改的');
  await b.e('form').submit({preventDefault() {}});
  assert.deepEqual(marked(b), []);
  b.state.meetings[1] = {...other, title: '他改的', revision: 2};
  b.state.meetings.push({...MEETING, id: 'm3', title: '新的會議'});
  await b.context.syncNow();
  assert.deepEqual(marked(b).sort(), ['m2', 'm3']);
  const m2 = b.e('meetings').children.find(button => button.dataset.id === 'm2');
  assert.match(m2.children[1].children[0].textContent, /其他裝置已更新/);
  await m2.onclick();                                  // opening it clears the mark
  assert.deepEqual(marked(b), ['m3']);
});
test('the open meeting stays marked until its update is loaded', async () => {
  const {context, state, e, ...b} = await syncing();
  update(state, {title: '他改的'});
  await context.syncNow();
  assert.deepEqual(marked({e}), ['m1']);
  await e('reload-latest').onclick();
  assert.deepEqual(marked({e}), []);
});

// --- The open meeting's summary is polled on its own, by content hash ---
const SUMMARY = {meeting_id: 'm1', summary: '摘要', decisions: [], action_items: [], provider: 'heuristic', hash: 'h1'};
test('a summary changed elsewhere is noticed by hash and loaded only on request', async () => {
  const {context, state, e} = await syncing({summaries: {m1: SUMMARY}});
  await context.loadSummary('m1');
  await context.syncNow();
  assert.equal(e('summary-remote').hidden, true);
  state.summaries.m1 = {...SUMMARY, summary: '他改的摘要', hash: 'h2'};
  await context.syncNow();
  assert.equal(e('summary-remote').hidden, false);
  assert.equal(e('summary-text').textContent, '摘要');
  assert.deepEqual(marked({e}), []);                  // the list covers title and transcript only
  await e('reload-summary').onclick();
  assert.equal(e('summary-text').textContent, '他改的摘要');
  assert.equal(e('summary-remote').hidden, true);
});
test('while editing the summary, the notice warns that saving overwrites the other version', async () => {
  const {context, state, e} = await syncing({summaries: {m1: SUMMARY}});
  await context.loadSummary('m1');
  e('edit-summary').onclick();
  state.summaries.m1 = {...SUMMARY, summary: '他改的摘要', hash: 'h2'};
  await context.syncNow();
  assert.match(e('summary-remote-text').textContent, /覆蓋/);
  assert.equal(e('reload-summary').textContent, '捨棄編輯並載入最新版');
  context.window.confirm = () => false;
  await e('reload-summary').onclick();
  assert.equal(e('summary-edit-form').hidden, false);   // still editing
});
test('this tab\'s own summary save raises no notice and no mark', async () => {
  const {context, state, e} = await syncing({summaries: {m1: SUMMARY}});
  await context.loadSummary('m1');
  const fetch = context.fetch;
  context.fetch = async (url, options = {}) => {
    if (url === '/api/meetings/m1/summary' && options.method === 'PUT') {
      state.summaries.m1 = {...SUMMARY, ...JSON.parse(options.body), hash: 'h3'};
      return json(200, state.summaries.m1);
    }
    return fetch(url, options);
  };
  e('edit-summary').onclick();
  e('edit-summary-text').value = '我改的摘要';
  await e('save-summary-edit').onclick();
  await context.syncNow();
  assert.equal(e('summary-remote').hidden, true);
  assert.deepEqual(marked({e}), []);
});
test('the summary poll sends the shown hash and notices a summary generated elsewhere', async () => {
  const {context, state, server, e} = await syncing();
  await context.loadSummary('m1');                     // none yet
  server.requests.length = 0;
  await context.syncNow();
  const summaryPolls = () => server.requests.filter(r => r.url === '/api/meetings/m1/summary');
  assert.equal(summaryPolls().length, 1);
  assert.equal(e('summary-remote').hidden, true);
  state.summaries.m1 = SUMMARY;
  await context.syncNow();
  assert.equal(e('summary-remote').hidden, false);
  await e('reload-summary').onclick();
  server.requests.length = 0;
  await context.syncNow();
  assert.equal(summaryPolls()[0].options.headers['If-None-Match'], '"h1"');
  assert.equal(e('summary-remote').hidden, true);
});
test('no summary poll without an open meeting', async () => {
  const {context, server} = await syncing();
  context.render(null);
  server.requests.length = 0;
  await context.syncNow();
  assert.deepEqual(server.requests.map(r => r.url), ['/api/meetings']);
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
