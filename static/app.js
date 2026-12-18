const $ = (id) => document.getElementById(id);
let current = null;
let dirty = false;
let busy = false;
const LEGACY_DRAFT_KEY = 'csic19.meeting-input.draft.v1';
const LLM_SETTINGS_KEY = 'csic19.llm.settings.v1';
const MEMBER_NAME_KEY = 'csic19.member.v1';
let pendingDraft = null;
let storedDraft = null;
let currentSummary = null;
let currentCollaboration = null;
let syncInFlight = false;
let collabCache = null;      // the open meeting's last collaboration state and its ETag, for 304s
let remote = null;           // the open meeting changed elsewhere: {kind: 'updated' | 'deleted', revision}
let summaryRemote = false;   // its summary changed elsewhere
const seen = new Map();      // meeting id -> revision this tab has seen; others are marked in the list

function draftKey() { return `csic19.draft.${current?.id ?? 'new'}`; }
function readDraft(recoverLegacy = false) {
  pendingDraft = null;
  storedDraft = null;
  $('draft-banner').hidden = true;
  $('keep-draft').checked = false;
  try {
    const key = draftKey();
    let source = key;
    let raw = localStorage.getItem(key);
    if (raw === null) {
      source = LEGACY_DRAFT_KEY;
      raw = localStorage.getItem(source);
    }
    if (raw === null) return;
    const draft = JSON.parse(raw);
    if (!draft || typeof draft.title !== 'string' || draft.title.length > 120 ||
        typeof draft.transcript !== 'string' || draft.transcript.length > 100000 ||
        (draft.current !== null && (!draft.current || typeof draft.current.id !== 'string' ||
          !Number.isInteger(draft.current.revision) || draft.current.revision < 1))) {
      throw new Error('invalid draft');
    }
    if (draft.current?.id !== current?.id) {
      if (recoverLegacy && source === LEGACY_DRAFT_KEY && draft.current) render(draft.current);
      return;
    }
    storedDraft = {key: source, raw};
    pendingDraft = draft;
    $('draft-banner').hidden = false;
  } catch { status('瀏覽器草稿無法讀取；你仍可以正常建立與儲存會議。', true); }
}
function clearDraft() {
  try {
    if (storedDraft && localStorage.getItem(storedDraft.key) === storedDraft.raw) {
      localStorage.removeItem(storedDraft.key);
    }
  }
  catch { status('無法清除瀏覽器草稿，請檢查瀏覽器儲存設定。', true); return false; }
  storedDraft = null;
  pendingDraft = null;
  $('draft-banner').hidden = true;
  return true;
}
function saveDraft() {
  if (!$('keep-draft').checked || !dirty) return;
  if (pendingDraft) return;
  try {
    const key = draftKey();
    const previous = storedDraft?.key === key ? storedDraft.raw : null;
    if (localStorage.getItem(key) !== previous) {
      status('另一個分頁已變更這份草稿。目前輸入仍在表單中，可下載或儲存會議。', true);
      return;
    }
    const raw = JSON.stringify({
      title: $('title').value, transcript: $('transcript').value,
      current: current ? {id: current.id, revision: current.revision} : null,
    });
    localStorage.setItem(key, raw);
    if (storedDraft?.key === LEGACY_DRAFT_KEY && localStorage.getItem(LEGACY_DRAFT_KEY) === storedDraft.raw) {
      localStorage.removeItem(LEGACY_DRAFT_KEY);
    }
    storedDraft = {key, raw};
  } catch { status('草稿無法保存在瀏覽器，請手動儲存會議。', true); }
}
function markDirty() { dirty = true; count(); status('尚未儲存', false, { toast: false }); saveDraft(); renderRemote(); }

const activeToasts = new Set();
function showToast(message, error = false) {
  if (!message) return;
  const container = $('toast-container');
  if (!container || typeof container.append !== 'function' || activeToasts.has(message)) return;
  activeToasts.add(message);
  const toast = document.createElement('div');
  toast.className = error ? 'toast toast-error' : 'toast';
  toast.setAttribute?.('role', error ? 'alert' : 'status');
  const text = document.createElement('span');
  text.textContent = message;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.textContent = '×';
  close.setAttribute?.('aria-label', '關閉通知');
  const dismiss = () => {
    activeToasts.delete(message);
    toast.remove?.();
  };
  close.onclick = dismiss;
  toast.append?.(text, close);
  container.append(toast);
  setTimeout(dismiss, error ? 5000 : 3200);
}

function status(message, error = false, { toast = true } = {}) {
  $('status').textContent = message;
  $('status').dataset.error = String(error);
  if (toast && message) showToast(message, error);
}
async function api(path, options) {
  const response = await fetch(path, options);
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error || '操作失敗，請稍後再試。');
    error.status = response.status;
    throw error;
  }
  return body;
}
function count() {
  $('count').textContent = `${$('transcript').value.length.toLocaleString()} / 100,000 字`;
}
function render(meeting) {
  remote = null;
  renderRemote();
  summaryRemote = false;
  renderSummaryRemote();
  current = meeting;
  if (meeting) seen.set(meeting.id, meeting.revision);
  $('title').value = meeting?.title || '';
  $('transcript').value = meeting?.transcript || '';
  $('metadata').textContent = meeting ? `最後儲存：${new Date(meeting.updated_at).toLocaleString()} · 版本 ${meeting.revision}` : '';
  $('save').textContent = meeting ? '儲存變更' : '儲存會議';
  $('delete').hidden = !meeting;
  dirty = false;
  count();
  document.querySelectorAll('#meetings button').forEach(button => {
    button.setAttribute('aria-current', String(button.dataset.id === meeting?.id));
  });
  readDraft();
  refreshMarks();

  if (meeting) {
    $('summary-section').hidden = false;
    currentSummary = undefined;   // not loaded yet: the sync has nothing to compare it with
    loadSummary(meeting.id);
  } else {
    currentSummary = null;
    currentCollaboration = null;
    $('summary-section').hidden = true;
    if ($('summary-edit-form')) $('summary-edit-form').hidden = true;
    if ($('edit-summary')) $('edit-summary').hidden = true;
  }
}
function mayLeave() {
  return !busy && (!dirty || window.confirm('有尚未儲存的內容，確定要離開這份輸入嗎？'));
}
function renderList(meetings) {
  sync.meetings = meetings;
  $('meetings').replaceChildren();
  $('list-status').textContent = meetings.length ? `${meetings.length} 場會議` : '尚無會議，建立第一份紀錄。';
  for (const meeting of meetings) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.id = meeting.id;
    button.setAttribute('aria-current', String(current?.id === meeting.id));
    const title = document.createElement('span');
    title.textContent = meeting.title;
    const date = document.createElement('small');
    date.textContent = new Date(meeting.updated_at).toLocaleString();
    button.dataset.updated = String(updatedElsewhere(meeting));
    if (button.dataset.updated === 'true') {
      const tag = document.createElement('span');
      tag.className = 'updated-tag';   // for screen readers; sighted users see the blue background
      tag.textContent = '（其他裝置已更新）';
      date.append(tag);
    }
    button.append(title, date);
    button.onclick = async () => {
      if (!mayLeave()) return;
      setBusy(true);
      try {
        const saved = await api(`/api/meetings/${meeting.id}`);
        render(saved);
        status('已載入儲存的內容。');
      } catch (error) { status(error.message, true); }
      finally { setBusy(false); }
    };
    $('meetings').append(button);
  }
}
function setBusy(value) {
  busy = value;
  for (const id of ['title', 'transcript', 'save', 'delete', 'new', 'import-file', 'restore', 'discard', 'keep-draft', 'save-copy', 'reload-latest', 'close-meeting', 'download', 'reload-summary', 'generate-summary', 'open-settings', 'edit-summary', 'add-action-item', 'save-summary-edit', 'cancel-summary-edit', 'join-meeting', 'sync-now', 'confirm-summary', 'request-revision', 'revoke-confirmation']) {
    const el = $(id);
    if (el) el.disabled = value;
  }
}
$('title').addEventListener('input', markDirty);
$('transcript').addEventListener('input', markDirty);
async function saveMeeting(asCopy = false) {
  if (busy) return;
  if (!$('title').value.trim() || !$('transcript').value.trim()) return status('標題與會議內容不能只有空白。', true);
  setBusy(true);
  status('正在儲存…', false, { toast: false });
  try {
    const updating = current && !asCopy;
    const suffix = ' (衝突備份)';
    const inputTitle = $('title').value.trim();
    const title = asCopy ? Array.from(inputTitle).slice(0, 120 - suffix.length).join('').trimEnd() + suffix : inputTitle;
    const saved = await api(updating ? `/api/meetings/${current.id}` : '/api/meetings', {
      method: updating ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({title, transcript: $('transcript').value, ...(updating ? {revision: current.revision} : {})}),
    });
    const cleared = pendingDraft || clearDraft();
    render(saved);
    if (cleared) status(asCopy ? '已另存為新會議，原會議未被修改。' : '已儲存。');
    await syncAfterWrite();
  } catch (error) {
    if (current && !asCopy && (error.status === 409 || error.status === 404)) {
      showRemote(error.status === 404 ? 'deleted' : 'updated');
    }
    status(error.message, true);
  }
  finally { setBusy(false); }
}
$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  await saveMeeting();
});
$('save-copy').onclick = () => saveMeeting(true);
$('delete').onclick = async () => {
  if (busy || !current) return;
  if (!window.confirm(`確定永久刪除「${current.title}」？目前未儲存的輸入與此會議的瀏覽器草稿也會清除。`)) return;
  setBusy(true);
  try {
    await api(`/api/meetings/${current.id}`, {
      method: 'DELETE',
      headers: {'Content-Type': 'application/json', ...memberHeaders()},
      body: JSON.stringify({revision: current.revision}),
    });
    seen.delete(current.id);
    const cleared = clearDraft();
    render(null);
    if (cleared) status('已刪除會議。');
    await syncAfterWrite();
    $('title').focus();
  } catch (error) {
    status(error.message, true);
    if (error.status === 404 || error.status === 409) await syncAfterWrite();
  } finally { setBusy(false); }
};
$('reload-latest').onclick = async () => {
  if (busy || !current) return;
  // Ask only when something would be lost: unsaved input, or an open AI 整理 edit form.
  const question = dirty ? '確定捨棄目前輸入並載入最新版？建議先下載文字備份。'
    : isEditingCurrent() ? '確定捨棄編輯中的 AI 整理並載入最新版？' : null;
  if (question && !window.confirm(question)) return;
  setBusy(true);
  try {
    const latest = await api(`/api/meetings/${current.id}`);
    const cleared = pendingDraft || clearDraft();
    render(latest);
    if (cleared) status('已載入最新版。');
  } catch (error) { status(error.message, true); }
  finally { setBusy(false); }
};
$('download').onclick = () => {
  if (busy) return;
  if (!$('transcript').value.trim()) return status('請先輸入要備份的會議文字。', true);
  const filename = ($('title').value.trim() || '會議原文').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 80);
  const url = URL.createObjectURL(new Blob(['\ufeff', $('transcript').value], {type: 'text/plain;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${filename}.txt`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  status('已請求下載目前文字，請確認瀏覽器下載結果；此操作不會儲存到會議資料庫。');
};
$('close-meeting').onclick = () => {
  if (busy || (dirty && !window.confirm('確定捨棄目前輸入？此會議已不存在，建議先下載文字備份。'))) return;
  clearDraft();
  render(null);
  status('');
};
$('new').onclick = () => { if (mayLeave()) { render(null); status(''); $('title').focus(); } };
window.addEventListener('beforeunload', event => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });
$('keep-draft').onchange = () => {
  if ($('keep-draft').checked) saveDraft();
  else if (!clearDraft()) $('keep-draft').checked = true;
};
$('discard').onclick = () => {
  if (window.confirm('確定清除此瀏覽器的草稿？已儲存的會議不受影響。')) clearDraft();
};
$('restore').onclick = () => {
  if (!pendingDraft || !mayLeave()) return;
  const draft = pendingDraft;
  if (current) current = {...current, revision: draft.current.revision};
  $('title').value = draft.title;
  $('transcript').value = draft.transcript;
  pendingDraft = null;
  $('draft-banner').hidden = true;
  $('keep-draft').checked = true;
  markDirty();
  status('已恢復草稿，請確認內容後儲存。');
};
$('import-file').onchange = async () => {
  const file = $('import-file').files[0];
  if (!file || busy) return;
  setBusy(true);
  try {
    if (!/\.txt$/i.test(file.name)) throw new Error('請選擇 .txt 文字檔。');
    if (file.size > 400000) throw new Error('文字檔不得超過 400 KB。');
    const text = new TextDecoder('utf-8', {fatal: true}).decode(await file.arrayBuffer());
    if (!text.trim()) throw new Error('文字檔沒有會議內容。');
    if (text.length > 100000) throw new Error('會議內容最多 100,000 字。');
    if (text.includes('\0')) throw new Error('檔案包含非文字資料。');
    if ($('transcript').value && !window.confirm('匯入將取代目前的會議文字，確定繼續？')) return;
    $('transcript').value = text;
    if (!$('title').value.trim()) $('title').value = file.name.replace(/\.txt$/i, '').slice(0, 120);
    markDirty();
    status('已帶入文字檔，請確認內容後儲存。');
  } catch (error) {
    status(error instanceof TypeError ? '無法讀取文字檔，請使用 UTF-8 編碼的 .txt。' : error.message, true);
  } finally { $('import-file').value = ''; setBusy(false); }
};

// Module B: LLM Settings & Summary Management
function getLLMSettings() {
  try {
    const raw = localStorage.getItem(LLM_SETTINGS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return { provider: 'gemini', api_key: '', model: '' };
}
function saveLLMSettings(settings) {
  try {
    localStorage.setItem(LLM_SETTINGS_KEY, JSON.stringify(settings));
    return true;
  } catch { return false; }
}

const PROVIDER_INFO = {
  gemini: {
    link: 'https://aistudio.google.com/apikey',
    linkText: '👉 免費取得 Gemini 金鑰',
    keyPlaceholder: '貼上你的 Gemini API Key (AIza...)',
    modelPlaceholder: '例如：gemini-3.5-flash',
  },
  claude: {
    link: 'https://console.anthropic.com/settings/keys',
    linkText: '👉 取得 Claude 金鑰 (Anthropic Console)',
    keyPlaceholder: '貼上你的 Claude API Key (sk-ant-...)',
    modelPlaceholder: '例如：claude-3-5-haiku-20241022',
  },
  openai: {
    link: 'https://platform.openai.com/api-keys',
    linkText: '👉 取得 OpenAI 金鑰 (OpenAI Platform)',
    keyPlaceholder: '貼上你的 OpenAI API Key (sk-...)',
    modelPlaceholder: '例如：gpt-4o-mini',
  },
  heuristic: {
    link: '#',
    linkText: '（離線規則抽取無需金鑰）',
    keyPlaceholder: '無需輸入金鑰',
    modelPlaceholder: '本機規則引擎',
  }
};

function updateProviderUI(provider) {
  const info = PROVIDER_INFO[provider] || PROVIDER_INFO.gemini;
  $('get-key-link').href = info.link;
  $('get-key-link').textContent = info.linkText;
  $('api-key-input').placeholder = info.keyPlaceholder;
  $('model-input').placeholder = info.modelPlaceholder;
  $('key-container').hidden = (provider === 'heuristic');
}

$('open-settings').onclick = () => {
  const settings = getLLMSettings();
  $('provider-select').value = settings.provider || 'gemini';
  $('api-key-input').value = settings.api_key || '';
  $('model-input').value = settings.model || '';
  updateProviderUI(settings.provider || 'gemini');
  $('test-status').textContent = '';
  $('settings-dialog').showModal();
};

$('close-settings').onclick = () => $('settings-dialog').close();

$('provider-select').onchange = () => {
  updateProviderUI($('provider-select').value);
  $('test-status').textContent = '';
};

$('toggle-key-visibility').onclick = () => {
  const input = $('api-key-input');
  input.type = input.type === 'password' ? 'text' : 'password';
};

$('test-key-btn').onclick = async () => {
  const provider = $('provider-select').value;
  const api_key = $('api-key-input').value.trim();
  const model = $('model-input').value.trim();
  if (provider === 'heuristic') {
    $('test-status').textContent = '✅ 本機離線規則抽取隨時可用，無需連線。';
    $('test-status').dataset.error = 'false';
    return;
  }
  if (!api_key) {
    $('test-status').textContent = '請先填入 API Key 再測試連線。';
    $('test-status').dataset.error = 'true';
    return;
  }
  $('test-status').textContent = '正在測試連線中…';
  $('test-status').dataset.error = 'false';
  try {
    const res = await api('/api/test-llm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, api_key, model })
    });
    $('test-status').textContent = `✅ ${res.message}`;
    $('test-status').dataset.error = 'false';
  } catch (err) {
    $('test-status').textContent = `❌ ${err.message}`;
    $('test-status').dataset.error = 'true';
  }
};

$('save-settings-btn').onclick = (e) => {
  e.preventDefault();
  const provider = $('provider-select').value;
  const api_key = $('api-key-input').value.trim();
  const model = $('model-input').value.trim();
  saveLLMSettings({ provider, api_key, model });
  $('settings-dialog').close();
  status(`已儲存 AI 模型設定（${provider}）。`);
};

$('clear-settings-btn').onclick = () => {
  if (window.confirm('確定清除已儲存的 API Key？')) {
    saveLLMSettings({ provider: 'gemini', api_key: '', model: '' });
    $('api-key-input').value = '';
    $('model-input').value = '';
    $('test-status').textContent = '已清除金鑰。';
  }
};

async function loadSummary(meetingId) {
  try {
    const data = await api(`/api/meetings/${meetingId}/summary`);
    if (current?.id !== meetingId) return;
    renderSummary(data);
  } catch (error) {
    if (current?.id !== meetingId) return;
    if (error.status === 404) {
      currentSummary = null;
      summaryRemote = false;
      renderSummaryRemote();
      $('summary-content').hidden = true;
      if ($('summary-edit-form')) $('summary-edit-form').hidden = true;
      if ($('edit-summary')) $('edit-summary').hidden = true;
      $('no-summary-hint').hidden = false;
      $('stale-warning').hidden = true;
      $('summary-badge').textContent = '尚未產生';
      $('summary-badge').className = 'badge';
      $('summary-provider').textContent = '';
      $('generate-summary').textContent = '✨ 產生 AI 摘要與待辦';
    } else {
      status(`無法載入 AI 摘要：${error.message}`, true);
    }
    loadCollaboration(meetingId);
  }
}

function renderSummary(data) {
  currentSummary = data;
  summaryRemote = false;
  renderSummaryRemote();
  $('summary-content').hidden = false;
  if ($('summary-edit-form')) $('summary-edit-form').hidden = true;
  if ($('edit-summary')) $('edit-summary').hidden = false;
  $('no-summary-hint').hidden = true;
  $('summary-text').textContent = data.summary;

  $('decisions-list').replaceChildren();
  if (data.decisions && data.decisions.length > 0) {
    for (const dec of data.decisions) {
      const li = document.createElement('li');
      li.textContent = dec;
      $('decisions-list').append(li);
    }
  } else {
    const li = document.createElement('li');
    li.textContent = '本次會議無明確共識決策紀錄。';
    li.className = 'hint';
    $('decisions-list').append(li);
  }

  $('action-items-body').replaceChildren();
  if (data.action_items && data.action_items.length > 0) {
    for (const item of data.action_items) {
      const tr = document.createElement('tr');
      const tdAssignee = document.createElement('td');
      tdAssignee.textContent = item.assignee || '未指派';
      const tdTask = document.createElement('td');
      tdTask.textContent = item.task;
      const tdDue = document.createElement('td');
      tdDue.textContent = item.due || '未指定期限';
      const tdStatus = document.createElement('td');
      tdStatus.textContent = todoStatusLabel(item);
      tr.append(tdAssignee, tdTask, tdDue, tdStatus);
      $('action-items-body').append(tr);
    }
  } else {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.textContent = '無待辦事項紀錄。';
    td.className = 'hint';
    tr.append(td);
    $('action-items-body').append(tr);
  }

  if (data.is_stale) {
    $('stale-warning').hidden = false;
    $('stale-src-rev').textContent = data.source_revision;
    $('stale-curr-rev').textContent = current?.revision || data.source_revision;
    $('summary-badge').textContent = '⚠️ 摘要待更新';
    $('summary-badge').className = 'badge badge-warning';
  } else {
    $('stale-warning').hidden = true;
    $('summary-badge').textContent = `已同步 (v${data.source_revision})`;
    $('summary-badge').className = 'badge badge-success';
  }

  $('summary-provider').textContent = data.provider ? `✨ 由 ${data.provider} 整理` : '';
  const summaryRevLabel = data.summary_revision ? ` · 整理版本 v${data.summary_revision}` : '';
  const updatedByLabel = data.updated_by ? ` · 更新者：${data.updated_by}` : '';
  $('summary-meta').textContent = `最後整理時間：${new Date(data.updated_at).toLocaleString()}${summaryRevLabel}${updatedByLabel}`;
  $('generate-summary').textContent = '🔄 重新產生摘要';
  if (data.collaboration) renderCollaboration(data.collaboration);
}

$('generate-summary').onclick = async () => {
  if (busy || !current) return;
  if (dirty && !window.confirm('目前會議內容有尚未儲存的變更。產生摘要將使用已儲存的內容，是否繼續？')) return;
  setBusy(true);

  const settings = getLLMSettings();
  const providerLabel = settings.provider === 'claude' ? 'Claude' : (settings.provider === 'gemini' ? 'Gemini' : (settings.provider === 'openai' ? 'OpenAI' : '本機離線規則'));
  status(`正在透過 ${providerLabel} 分析並整理會議逐字稿…`, false, { toast: false });

  const targetId = current.id;
  try {
    const payload = (settings.provider !== 'heuristic' && settings.api_key) ? {
      provider: settings.provider,
      api_key: settings.api_key,
      model: settings.model || undefined,
      summary_revision: currentSummary?.summary_revision
    } : {
      provider: settings.provider,
      summary_revision: currentSummary?.summary_revision
    };

    const summary = await api(`/api/meetings/${targetId}/summary`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...memberHeaders() },
      body: JSON.stringify(payload)
    });
    if (current?.id !== targetId) return;
    renderSummary(summary);
    loadTodos();
    status(`已完成 AI 會議整理（${summary.provider || providerLabel}）。`);
  } catch (error) {
    if (current?.id !== targetId) return;
    status(error.message, true);
  } finally {
    setBusy(false);
  }
};

function createActionItemRow(item = { assignee: '', task: '', due: '' }) {
  const tr = document.createElement('tr');
  // Keep the stored id so the server can match this row and preserve its done status.
  if (item.id) tr.dataset.id = item.id;

  const tdAssignee = document.createElement('td');
  const inputAssignee = document.createElement('input');
  inputAssignee.type = 'text';
  inputAssignee.className = 'edit-assignee';
  inputAssignee.placeholder = '例如：小明';
  inputAssignee.value = (item.assignee === '未指派' ? '' : (item.assignee || ''));
  tdAssignee.append(inputAssignee);

  const tdTask = document.createElement('td');
  const inputTask = document.createElement('input');
  inputTask.type = 'text';
  inputTask.className = 'edit-task';
  inputTask.placeholder = '待辦工作項目';
  inputTask.value = item.task || '';
  tdTask.append(inputTask);

  const tdDue = document.createElement('td');
  const inputDue = document.createElement('input');
  inputDue.type = 'text';
  inputDue.className = 'edit-due';
  inputDue.placeholder = '完成期限（無則留空）';
  inputDue.value = item.due || '';
  tdDue.append(inputDue);

  const tdAction = document.createElement('td');
  tdAction.style.textAlign = 'center';
  const btnDel = document.createElement('button');
  btnDel.type = 'button';
  btnDel.className = 'btn-del-row';
  btnDel.textContent = '🗑️';
  btnDel.title = '刪除此項';
  btnDel.onclick = () => tr.remove();
  tdAction.append(btnDel);

  tr.append(tdAssignee, tdTask, tdDue, tdAction);
  return tr;
}

$('edit-summary').onclick = () => {
  if (busy || !currentSummary) return;
  $('edit-summary-text').value = currentSummary.summary || '';
  $('edit-decisions-text').value = (currentSummary.decisions || []).join('\n');

  $('edit-action-items-body').replaceChildren();
  if (currentSummary.action_items && currentSummary.action_items.length > 0) {
    for (const item of currentSummary.action_items) {
      $('edit-action-items-body').append(createActionItemRow(item));
    }
  } else {
    $('edit-action-items-body').append(createActionItemRow());
  }

  $('summary-content').hidden = true;
  $('summary-edit-form').hidden = false;
  renderSummaryRemote();
  renderRemote();
  $('edit-summary-text').focus();
};

$('add-action-item').onclick = () => {
  $('edit-action-items-body').append(createActionItemRow());
};

$('cancel-summary-edit').onclick = () => {
  $('summary-edit-form').hidden = true;
  $('summary-content').hidden = false;
  renderSummaryRemote();
  renderRemote();
};

$('save-summary-edit').onclick = async () => {
  if (busy || !current) return;
  const summary = $('edit-summary-text').value.trim();
  if (!summary) return status('會議摘要內容不能為空。', true);

  const decisions = $('edit-decisions-text').value
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);

  const action_items = [];
  const rows = $('edit-action-items-body').querySelectorAll('tr');
  for (const tr of rows) {
    const assigneeInput = tr.querySelector('.edit-assignee');
    const taskInput = tr.querySelector('.edit-task');
    const dueInput = tr.querySelector('.edit-due');
    if (!taskInput) continue;
    const task = taskInput.value.trim();
    if (!task) continue;
    const assignee = assigneeInput ? assigneeInput.value.trim() || '未指派' : '未指派';
    const due = dueInput && dueInput.value.trim() ? dueInput.value.trim() : null;
    action_items.push(tr.dataset?.id ? { id: tr.dataset.id, assignee, task, due } : { assignee, task, due });
  }

  const targetId = current.id;
  setBusy(true);
  status('正在儲存人工微調的摘要與待辦…', false, { toast: false });
  try {
    const updated = await api(`/api/meetings/${targetId}/summary`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...memberHeaders() },
      body: JSON.stringify({
        summary,
        decisions,
        action_items,
        provider: '人工微調',
        summary_revision: currentSummary?.summary_revision,
        updated_by: currentMemberName() || undefined
      })
    });
    if (current?.id !== targetId) return;
    renderSummary(updated);
    loadTodos();
    status('已成功儲存人工微調的會議摘要與待辦事項。');
  } catch (error) {
    if (current?.id !== targetId) return;
    status(error.message, true);
    if (error.status === 409) collabStatus(error.message, true);
  } finally {
    setBusy(false);
  }
};

// ── Module D: cross-meeting to-do overview ───────────────────────────────
let todoItems = [];
const ALL_ASSIGNEES = '';

function todoStatusLabel(item) {
  if (item.missing_from_source) return '⚠️ 原文已無此項';
  return item.status === 'done' ? '✅ 已完成' : '待辦';
}

function filterTodos(items, { assignee = ALL_ASSIGNEES, showDone = false, onlyConfirmed = false } = {}) {
  return items.filter(item =>
    (!assignee || item.assignee === assignee) &&
    (showDone || item.status !== 'done') &&
    (!onlyConfirmed || item.meeting_confirmed === true));
}

function todoAssignees(items) {
  return [...new Set(items.map(item => item.assignee))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
}

function todoStatus(message, error = false, { toast = false } = {}) {
  $('todo-status').textContent = message;
  $('todo-status').dataset.error = String(error);
  if (toast && message) showToast(message, error);
}

async function loadTodos() {
  try {
    const body = await api('/api/action-items');
    todoItems = Array.isArray(body.items) ? body.items : [];
    renderTodos();
  } catch (error) {
    todoStatus(`無法載入待辦：${error.message}`, true, { toast: true });
  }
}

function renderAssigneeOptions() {
  const select = $('todo-assignee');
  const selected = select.value;
  const names = todoAssignees(todoItems);
  const all = document.createElement('option');
  all.value = ALL_ASSIGNEES;
  all.textContent = '全部';
  select.replaceChildren(all);
  for (const name of names) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    select.append(option);
  }
  select.value = names.includes(selected) ? selected : ALL_ASSIGNEES;
}

function todoButton(label, onclick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary todo-action';
  button.textContent = label;
  button.onclick = onclick;
  return button;
}

function renderTodos() {
  renderAssigneeOptions();
  const openCount = todoItems.filter(item => item.status !== 'done').length;
  $('todo-count').textContent = openCount ? `(${openCount})` : '';
  const visible = filterTodos(todoItems, {
    assignee: $('todo-assignee').value,
    showDone: $('todo-show-done').checked,
    onlyConfirmed: $('todo-only-confirmed')?.checked
  });
  $('todo-list').replaceChildren();
  todoStatus(todoItems.length
    ? `顯示 ${visible.length} 項，共 ${openCount} 項未完成。`
    : '尚無待辦。開啟會議並產生 AI 摘要後，行動項目會出現在這裡。');

  for (const item of visible) {
    const li = document.createElement('li');
    li.className = item.status === 'done' ? 'todo-item todo-done' : 'todo-item';

    const check = document.createElement('input');
    check.type = 'checkbox';
    check.id = `todo-${item.id}`;
    check.checked = item.status === 'done';
    check.onchange = () => setTodoStatus(item, check.checked);
    const label = document.createElement('label');
    label.setAttribute('for', check.id);
    label.textContent = item.task;

    const meta = document.createElement('small');
    meta.textContent = `${item.assignee} · ${item.due || '未指定期限'} · ${item.meeting_title}`;

    const tags = document.createElement('span');
    tags.className = 'todo-tags';
    if (item.meeting_confirmed) {
      tags.append(todoTag('✅ 已共同確認', 'badge badge-success'));
    } else if (item.origin === 'ai' || (item.confirmed_count || 0) > 0) {
      tags.append(todoTag(`⏳ 等待共同確認 (${item.confirmed_count || 0}/2)`, 'badge'));
    }
    if (item.summary_stale) tags.append(todoTag('摘要待更新', 'badge badge-warning'));

    const body = document.createElement('div');
    body.className = 'todo-body';
    body.append(label, meta, tags);
    li.append(check, body, todoButton('開啟會議', () => openMeetingFromTodo(item)));

    if (item.missing_from_source) {
      const flag = document.createElement('div');
      flag.className = 'alert-box alert-warning todo-flag';
      flag.textContent = '重新產生摘要時未在原文找到此項，請確認是否保留。';
      flag.append(todoButton('保留', () => keepTodo(item)), todoButton('移除', () => dismissTodo(item)));
      li.append(flag);
    }
    $('todo-list').append(li);
  }
}

function todoTag(text, className) {
  const tag = document.createElement('span');
  tag.className = className;
  tag.textContent = text;
  return tag;
}

async function changeTodo(item, options, doneMessage) {
  let message = doneMessage;
  let failed = false;
  try {
    await api(`/api/action-items/${item.id}`, options);
  } catch (error) {
    message = error.message;
    failed = true;
  }
  // Reload first (another device may have changed it), then show the outcome so
  // the list summary does not hide an error.
  await loadTodos();
  todoStatus(message, failed, { toast: true });
  if (current?.id === item.meeting_id) loadSummary(item.meeting_id);
}

function setTodoStatus(item, done) {
  return changeTodo(item, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: done ? 'done' : 'open' }),
  }, done ? `已完成：${item.task}` : `已改回待辦：${item.task}`);
}

function keepTodo(item) {
  return changeTodo(item, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keep: true }),
  }, `已保留：${item.task}`);
}

function dismissTodo(item) {
  if (!window.confirm(`確定移除待辦「${item.task}」？`)) return Promise.resolve();
  return changeTodo(item, { method: 'DELETE' }, `已移除：${item.task}`);
}

async function openMeetingFromTodo(item) {
  if (!mayLeave()) return;
  setBusy(true);
  try {
    render(await api(`/api/meetings/${item.meeting_id}`));
    status('已載入儲存的內容。');
    $('summary-section').scrollIntoView?.({ behavior: 'smooth' });
  } catch (error) { status(error.message, true); }
  finally { setBusy(false); }
}

$('todo-assignee').onchange = renderTodos;
$('todo-show-done').onchange = renderTodos;
$('todo-only-confirmed').onchange = renderTodos;
$('todo-refresh').onclick = loadTodos;
$('todo-jump').onclick = () => $('todo-section').scrollIntoView?.({ behavior: 'smooth' });

// ── Module C: dual-user collaboration, confirmations & sync ───────────────
function readMemberName() {
  try {
    const saved = localStorage.getItem(MEMBER_NAME_KEY);
    if (saved && $('member-name-input')) $('member-name-input').value = saved;
  } catch {}
}

function currentMemberName() {
  return ($('member-name-input')?.value || '').trim();
}

function memberHeaders() {
  const name = currentMemberName();
  return name ? { 'X-Member-Name': encodeURIComponent(name) } : {};
}

function collabStatus(message, error = false, { toast = true } = {}) {
  if (!$('collab-status')) return;
  $('collab-status').textContent = message;
  $('collab-status').dataset.error = String(error);
  if (toast && message) showToast(message, error);
}

function requireMemberName() {
  const name = currentMemberName();
  if (!name) {
    collabStatus('請先在上方「我的名稱」填入你的名字（例如：小明）。', true);
    $('member-name-input')?.focus();
    return null;
  }
  if (name.length > 40) {
    collabStatus('成員名稱最多 40 字。', true);
    return null;
  }
  return name;
}

function renderCollaboration(collab) {
  currentCollaboration = collab || null;
  if (!collab) return;
  const me = currentMemberName();
  const participants = Array.isArray(collab.participants) ? collab.participants : [];
  const confirmations = Array.isArray(collab.confirmations) ? collab.confirmations : [];
  const consensus = collab.consensus || { status: 'no_summary', confirmed_count: 0, required_count: 2 };
  const amHost = participants.some(p => p.member_name === me && p.role === 'host');
  const amJoined = participants.some(p => p.member_name === me);

  const badge = $('consensus-badge');
  if (badge) {
    const labels = {
      confirmed: [`✅ 雙人已共同確認 (${consensus.confirmed_count}/${consensus.required_count})`, 'badge badge-success'],
      needs_revision: ['🛠️ 有成員建議修改', 'badge badge-warning'],
      stale: ['⚠️ 摘要待更新後確認', 'badge badge-warning'],
      no_summary: ['尚未產生摘要', 'badge'],
      unconfirmed: [`⏳ 等待共同確認 (${consensus.confirmed_count}/${consensus.required_count})`, 'badge'],
    };
    const [text, cls] = labels[consensus.status] || labels.unconfirmed;
    badge.textContent = text;
    badge.className = cls;
  }

  if ($('join-meeting')) {
    $('join-meeting').textContent = amJoined ? '🔄 更新在線狀態' : '🙋 加入此會議';
  }

  const pList = $('participants-list');
  if (pList) {
    pList.replaceChildren();
    if (!participants.length) {
      const empty = document.createElement('span');
      empty.className = 'hint';
      empty.textContent = '尚無成員加入，請在上方填入名稱後按「加入此會議」。';
      pList.append(empty);
    } else {
      for (const p of participants) {
        const chip = document.createElement('span');
        chip.className = p.member_name === me ? 'participant-chip participant-chip-self' : 'participant-chip';
        chip.textContent = `${p.member_name}${p.role === 'host' ? ' (主持人)' : ''}`;
        if (p.member_name === me || amHost) {
          const removeBtn = document.createElement('button');
          removeBtn.type = 'button';
          removeBtn.className = 'chip-remove';
          removeBtn.textContent = '✕';
          removeBtn.title = p.member_name === me ? '離開會議' : `移除 ${p.member_name}`;
          removeBtn.onclick = () => leaveMeeting(p.member_name);
          chip.append(removeBtn);
        }
        pList.append(chip);
      }
    }
  }

  const hasSummary = Boolean(currentSummary && collab.summary_revision != null);
  if ($('confirm-controls')) $('confirm-controls').hidden = !hasSummary;
  const myConf = confirmations.find(c => c.member_name === me);
  if ($('revoke-confirmation')) $('revoke-confirmation').hidden = !myConf;

  const cList = $('confirmations-list');
  if (cList) {
    cList.replaceChildren();
    for (const c of confirmations) {
      const li = document.createElement('li');
      li.className = c.is_outdated ? 'confirmation-item confirmation-outdated' : 'confirmation-item';
      const left = document.createElement('span');
      const stateLabel = c.status === 'needs_revision' ? '📝 建議修改' : '✅ 已確認';
      const outdatedLabel = c.is_outdated ? '（舊版確認，需重新確認最新版）' : '';
      const noteLabel = c.note ? ` — ${c.note}` : '';
      left.textContent = `${c.member_name}：${stateLabel} (整理 v${c.summary_revision})${outdatedLabel}${noteLabel}`;
      const right = document.createElement('small');
      right.className = 'hint';
      right.textContent = new Date(c.confirmed_at).toLocaleString();
      li.append(left, right);
      cList.append(li);
    }
  }
}

async function loadCollaboration(meetingId) {
  try {
    const collab = await api(`/api/meetings/${meetingId}/collaboration`);
    if (current?.id !== meetingId) return;
    renderCollaboration(collab);
  } catch (error) {
    if (current?.id !== meetingId) return;
    if (error.status !== 404) collabStatus(`無法載入協作狀態：${error.message}`, true);
  }
}

async function joinCurrentMeeting() {
  if (busy || !current) return;
  const name = requireMemberName();
  if (!name) return;
  const targetId = current.id;
  setBusy(true);
  try {
    const collab = await api(`/api/meetings/${targetId}/participants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_name: name }),
    });
    if (current?.id !== targetId) return;
    renderCollaboration(collab);
    collabStatus(`「${name}」已加入此會議協作。`);
  } catch (error) {
    if (current?.id !== targetId) return;
    collabStatus(error.message, true);
  } finally {
    setBusy(false);
  }
}

async function leaveMeeting(targetName) {
  if (busy || !current) return;
  const targetId = current.id;
  setBusy(true);
  try {
    const collab = await api(`/api/meetings/${targetId}/participants/${encodeURIComponent(targetName)}`, {
      method: 'DELETE',
      headers: { ...memberHeaders() },
    });
    if (current?.id !== targetId) return;
    renderCollaboration(collab);
    loadTodos();
    collabStatus(targetName === currentMemberName() ? '你已離開此會議協作。' : `已移除成員「${targetName}」。`);
  } catch (error) {
    if (current?.id !== targetId) return;
    collabStatus(error.message, true);
  } finally {
    setBusy(false);
  }
}

async function submitConfirmation(confStatus) {
  if (busy || !current || !currentSummary) return;
  const name = requireMemberName();
  if (!name) return;
  const targetId = current.id;
  const sentRev = currentSummary.summary_revision;
  const note = $('confirm-note')?.value.trim() || undefined;
  setBusy(true);
  try {
    const collab = await api(`/api/meetings/${targetId}/confirmations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...memberHeaders() },
      body: JSON.stringify({
        member_name: name,
        summary_revision: sentRev,
        status: confStatus,
        note,
      }),
    });
    if (current?.id !== targetId) return;
    if ($('confirm-note')) $('confirm-note').value = '';
    renderCollaboration(collab);
    loadTodos();
    collabStatus(confStatus === 'confirmed'
      ? `✅「${name}」已確認整理結果 (v${sentRev})。`
      : `📝「${name}」已送出修改建議。`);
  } catch (error) {
    if (current?.id !== targetId) return;
    collabStatus(error.message, true);
    if (error.status === 409) await syncMeetingState(true);
  } finally {
    setBusy(false);
  }
}

async function revokeMyConfirmation() {
  if (busy || !current) return;
  const name = requireMemberName();
  if (!name) return;
  const targetId = current.id;
  setBusy(true);
  try {
    const collab = await api(`/api/meetings/${targetId}/confirmations/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: { ...memberHeaders() },
    });
    if (current?.id !== targetId) return;
    renderCollaboration(collab);
    loadTodos();
    collabStatus(`已撤回「${name}」的確認紀錄。`);
  } catch (error) {
    if (current?.id !== targetId) return;
    collabStatus(error.message, true);
  } finally {
    setBusy(false);
  }
}

function isEditingCurrent() {
  return Boolean(dirty || ($('summary-edit-form') && !$('summary-edit-form').hidden));
}

function editSnapshot() {
  return {
    dirty,
    editingSummary: Boolean($('summary-edit-form') && !$('summary-edit-form').hidden),
    title: $('title')?.value || '',
    transcript: $('transcript')?.value || '',
    editSummary: $('edit-summary-text')?.value || '',
    editDecisions: $('edit-decisions-text')?.value || '',
  };
}

function changedDuringFetch(before) {
  const after = editSnapshot();
  return (
    (!before.dirty && after.dirty) ||
    (!before.editingSummary && after.editingSummary) ||
    after.title !== before.title ||
    after.transcript !== before.transcript ||
    (after.editingSummary && (after.editSummary !== before.editSummary || after.editDecisions !== before.editDecisions))
  );
}

// A 304 means nothing changed since the last state, which is compared again: a change held back
// while something was being edited is loaded once editing ends.
async function fetchCollaboration(meetingId, signal) {
  const cached = collabCache?.id === meetingId ? collabCache : null;
  const response = await fetch(`/api/meetings/${meetingId}/collaboration`,
    { headers: cached ? { 'If-None-Match': cached.etag } : {}, signal });
  if (response.status === 304 && cached) return cached.data;
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error || '操作失敗，請稍後再試。');
    error.status = response.status;
    throw error;
  }
  const etag = response.headers?.get?.('ETag');
  collabCache = etag ? { id: meetingId, etag, data: body } : null;
  return body;
}

// Loads the open meeting's changes from other devices only when nothing is unsaved and nothing is
// being edited; otherwise shows notices (showRemote, summaryRemote) and leaves the choice to the user.
async function syncMeetingState(forceReload = false, { signal } = {}) {
  if (!current || syncInFlight) return;
  const targetId = current.id;
  syncInFlight = true;
  try {
    const collab = await fetchCollaboration(targetId, signal);
    if (!current || current.id !== targetId) return;
    const meetingChanged = collab.meeting_revision > current.revision;
    // Until the open meeting's summary has loaded there is nothing to compare it with.
    const summaryChanged = currentSummary !== undefined &&
      (collab.summary_revision ?? 0) > (currentSummary?.summary_revision ?? 0);
    const notice = () => {
      renderCollaboration(collab);
      if (meetingChanged) showRemote('updated', collab.meeting_revision);
      if (summaryChanged) { summaryRemote = true; renderSummaryRemote(); }
    };
    if (meetingChanged || summaryChanged) {
      if (isEditingCurrent()) {
        if (!forceReload || !window.confirm('目前有尚未儲存的原文或整理修改。載入最新版將捨棄未儲存變更，是否繼續？')) {
          notice();
          if (forceReload) collabStatus('⚠️ 其他成員已更新會議原文或整理結果，已保留你的未儲存輸入；請先另存或手動處理衝突。', true);
          return;
        }
      }
      const beforeFetch = editSnapshot();
      const latest = await api(`/api/meetings/${targetId}`, { signal });   // within the poll's timeout
      if (!current || current.id !== targetId) return;
      if (changedDuringFetch(beforeFetch) || (!forceReload && isEditingCurrent())) {
        notice();
        collabStatus('⚠️ 同步期間偵測到未儲存編輯，已保留你的輸入。', true);
        return;
      }
      render(latest);
      collabStatus('🔄 已同步其他成員的最新更新。');
      loadTodos();
      return;
    }
    const prevKey = JSON.stringify(currentCollaboration?.confirmations || []);
    const nextKey = JSON.stringify(collab.confirmations || []);
    renderCollaboration(collab);
    if (prevKey !== nextKey) loadTodos();
    if (forceReload) collabStatus('已與伺服器同步最新狀態。');
    else if ($('collab-status')?.dataset.error === 'true') collabStatus('', false, { toast: false });
  } catch (error) {
    if (!current || current.id !== targetId) return;
    if (error.status === 404) {
      collabCache = null;
      showRemote('deleted');
      return;
    }
    if (forceReload) collabStatus(`同步失敗：${error.message}`, true);
    else collabStatus(`⚠️ 自動同步失敗：${error.message}`, true, { toast: false });
  } finally {
    syncInFlight = false;
  }
}

$('save-member-btn').onclick = () => {
  const name = currentMemberName();
  if (name.length > 40) return status('成員名稱最多 40 字。', true);
  try {
    if (name) localStorage.setItem(MEMBER_NAME_KEY, name);
    else localStorage.removeItem(MEMBER_NAME_KEY);
    status(name ? `已切換目前身分為「${name}」。` : '已清除成員名稱。');
    if (currentCollaboration) renderCollaboration(currentCollaboration);
  } catch {
    status('無法保存成員名稱至瀏覽器。', true);
  }
};
$('join-meeting').onclick = joinCurrentMeeting;
$('auto-sync').onchange = () => {
  if ($('auto-sync').checked) return syncNow();
  window.clearTimeout(sync.timer);
  sync.timer = null;
  renderSyncStatus();
};
$('confirm-summary').onclick = () => submitConfirmation('confirmed');
$('request-revision').onclick = () => submitConfirmation('needs_revision');
$('revoke-confirmation').onclick = revokeMyConfirmation;

// ── Multi-device sync ─────────────────────────────────────────────────────
// One poll: the meeting list, then the open meeting's collaboration state (syncMeetingState); both
// answer an unchanged poll with an empty 304. The list marks meetings changed elsewhere. With 自動同步
// off nothing is polled by itself: only 立即同步 and this tab's own writes refresh.
const SYNC_TIMEOUT_MS = 5000;
const SYNC_DELAYS_MS = [3000, 3000, 6000, 12000, 30000]; // indexed by consecutive failures
const OFFLINE_AFTER_FAILURES = 2;
const sync = {etag: null, timer: null, timeout: null, inFlight: null, failures: 0, offline: false, lastSync: null,
  meetings: null};

function syncDelay() { return SYNC_DELAYS_MS[Math.min(sync.failures, SYNC_DELAYS_MS.length - 1)]; }
function syncHidden() { return document.visibilityState === 'hidden'; }
function autoSync() { return $('auto-sync').checked; }
function scheduleSync() {
  window.clearTimeout(sync.timer);
  sync.timer = syncHidden() || !autoSync() ? null : window.setTimeout(poll, syncDelay());
}
function syncNow(options) {
  window.clearTimeout(sync.timer);
  sync.timer = null;
  return poll(options);
}
// After this tab's own write: refresh the list although the write still holds `busy`, and never
// settle for a poll that started before the write, since its list may predate it.
function syncAfterWrite() {
  window.clearTimeout(sync.timer);
  sync.timer = null;
  const run = () => poll({force: true});
  return sync.inFlight ? sync.inFlight.then(run) : run();
}
function renderSyncStatus() {
  const time = sync.lastSync ? sync.lastSync.toLocaleTimeString() : null;
  const paused = !sync.offline && !autoSync();
  $('sync-status').dataset.offline = String(sync.offline);
  $('sync-status').dataset.paused = String(paused);
  $('sync-label').textContent = sync.offline ? '離線' : paused ? '未自動同步' : '已同步';
  $('sync-time').textContent = sync.offline || paused ? ` · ${time ? `最後同步 ${time}` : '尚未同步'}` : '';
  $('sync-status').title = time ? `最後同步 ${time}` : '';
  $('sync-last').textContent = time ? `最後同步 ${time}` : '尚未同步';
  $('offline-hint').hidden = !sync.offline;
}
function syncSucceeded() {
  sync.failures = 0;
  sync.offline = false;
  sync.lastSync = new Date();
  renderSyncStatus();
}
function syncFailed() {
  sync.failures++;
  if (sync.failures >= OFFLINE_AFTER_FAILURES) sync.offline = true;
  renderSyncStatus();
}
function poll({force = false, meeting = false} = {}) {
  if (sync.inFlight) return sync.inFlight;
  if (busy && !force) { scheduleSync(); return Promise.resolve(); }
  sync.inFlight = (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    sync.timeout = controller ? window.setTimeout(() => controller.abort(), SYNC_TIMEOUT_MS) : null;
    try {
      const response = await fetch('/api/meetings', {
        headers: sync.etag ? {'If-None-Match': sync.etag} : {},
        signal: controller?.signal,
      });
      if (response.status >= 500) throw new Error(`server error ${response.status}`);
      let meetings = null;
      if (response.status === 304) syncSucceeded();
      else {
        const body = await response.json();
        if (!response.ok) {
          // A 4xx is a bug, not a connectivity problem: report it without going offline.
          $('list-status').textContent = `無法載入會議：${body.error || response.status}`;
          return;
        }
        sync.etag = response.headers?.get?.('ETag') || null;
        syncSucceeded();
        meetings = body.meetings;
      }
      // The open meeting: in automatic polls and on request (立即同步), not after this tab's own
      // writes with 自動同步 off. Its own failures are reported in the collaboration area, not as offline.
      if (current && (meeting || autoSync()) && remote?.kind !== 'deleted') {
        await syncMeetingState(false, { signal: controller?.signal });
      }
      // Drawn after the open meeting is checked, so an update loaded at once is never marked.
      if (meetings) applyList(meetings);
    } catch { syncFailed(); }
    finally {
      window.clearTimeout(sync.timeout);
      sync.inFlight = null;
      scheduleSync();
    }
  })();
  return sync.inFlight;
}
function applyList(meetings) {
  if (!sync.meetings) {
    // The first list is the baseline: nothing is "updated elsewhere" yet.
    for (const row of meetings) {
      if (!seen.has(row.id)) seen.set(row.id, row.revision);
    }
  }
  renderList(meetings);
  loadTodos();   // the list changed: a meeting's to-dos may have come or gone with it
}
function updatedElsewhere(row) {
  // Not seen: created on another device after this tab loaded the list. Only a newer revision
  // counts: a list older than what this tab has loaded or saved is not a change elsewhere.
  return !seen.has(row.id) || row.revision > seen.get(row.id);
}
function refreshMarks() { if (sync.meetings) renderList(sync.meetings); }

// The open meeting changed on another device while something is unsaved or being edited. With
// unsaved input the user can save it as a new meeting or discard it; otherwise they can update.
function showRemote(kind, revision) {
  remote = {kind, revision};
  renderRemote();
}
function renderRemote() {
  $('conflict-panel').hidden = !remote;
  if (!remote) return;
  const deleted = remote.kind === 'deleted';
  const what = deleted ? '此會議已在其他裝置刪除。'
    : `此會議已在其他裝置更新${remote.revision ? `（版本 ${remote.revision}）` : ''}。`;
  const choice = !dirty ? '' : deleted ? '你的輸入尚未儲存，可以另存為新會議，或捨棄變更。'
    : '你的輸入尚未儲存，可以另存為新會議，或捨棄變更並載入最新版。';
  $('conflict-text').textContent = what + choice;
  $('save-copy').hidden = !dirty;
  $('reload-latest').hidden = deleted;
  $('reload-latest').textContent = dirty ? '捨棄變更並載入最新版' : '更新';
  $('close-meeting').hidden = !deleted;
  $('close-meeting').textContent = dirty ? '捨棄變更' : '關閉';
}
function renderSummaryRemote() {
  $('summary-remote').hidden = !summaryRemote;
  if (!summaryRemote) return;
  const editing = !$('summary-edit-form').hidden;
  $('summary-remote-text').textContent = editing
    ? 'AI 整理已在其他裝置更新。載入最新版會捨棄你的編輯；直接儲存會因版本不符而失敗。'
    : 'AI 整理已在其他裝置更新。';
  $('reload-summary').textContent = editing ? '捨棄編輯並載入最新版' : '載入最新版';
}
$('reload-summary').onclick = async () => {
  if (busy || !current) return;
  if (!$('summary-edit-form').hidden && !window.confirm('確定捨棄編輯中的 AI 整理並載入最新版？')) return;
  await loadSummary(current.id);
};
// The sync menu (the header's status): close it on a click elsewhere or Escape.
document.addEventListener('click', event => {
  if ($('sync-menu').open && !$('sync-menu').contains(event.target)) $('sync-menu').open = false;
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('sync-menu').open) { $('sync-menu').open = false; $('sync-status').focus(); }
});
// The one manual sync, in the sync menu: the list and the open meeting.
// Changes found are handled as in a poll: loaded, or a notice while something is unsaved or edited.
$('sync-now').onclick = () => syncNow({meeting: true});
function startSync() {
  document.addEventListener('visibilitychange', () => {
    if (syncHidden()) { window.clearTimeout(sync.timer); sync.timer = null; }
    else if (autoSync()) return syncNow();
  });
  window.addEventListener('focus', () => { if (autoSync()) return syncNow(); });
  window.addEventListener('online', () => { if (autoSync()) return syncNow(); });
  window.addEventListener('offline', () => { sync.offline = true; renderSyncStatus(); });
  renderSyncStatus();
  return syncNow();
}

readMemberName();
readDraft(true);
startSync();
