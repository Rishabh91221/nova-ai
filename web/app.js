/**
 * Nova AI web workspace. Plain ES module, no build step.
 * Security: all model, user and file text is written with textContent, never innerHTML.
 */
const $ = (sel) => document.querySelector(sel);
const els = {
  list: $('#conversation-list'),
  search: $('#search'),
  newChat: $('#new-chat'),
  model: $('#model'),
  mode: $('#mode'),
  locality: $('#locality-note'),
  messages: $('#messages'),
  composer: $('#composer'),
  input: $('#input'),
  send: $('#send'),
  stop: $('#stop'),
  error: $('#error'),
  fileInput: $('#file-input'),
  fileList: $('#file-list'),
  fileNote: $('#file-note'),
  memoryForm: $('#memory-form'),
  memoryInput: $('#memory-input'),
  memoryList: $('#memory-list'),
  login: $('#login'),
  loginForm: $('#login-form'),
  loginUsername: $('#login-username'),
  loginPassword: $('#login-password'),
  loginHint: $('#login-hint'),
  loginError: $('#login-error'),
  logout: $('#logout'),
  adminPanel: $('#admin-panel'),
  userForm: $('#user-form'),
  newUsername: $('#new-username'),
  newPassword: $('#new-password'),
  newAdmin: $('#new-admin'),
  userList: $('#user-list'),
  backupNow: $('#backup-now'),
  backupList: $('#backup-list'),
  adminNote: $('#admin-note'),
  restoreNote: $('#restore-note'),
  usageList: $('#usage-list'),
  compareForm: $('#compare-form'),
  comparePrompt: $('#compare-prompt'),
  compareSelects: [$('#compare-a'), $('#compare-b'), $('#compare-c')],
  compareResults: $('#compare-results'),
  compareError: $('#compare-error'),
  chatPage: $('#chat-page'),
  providersPage: $('#providers-page'),
  openProviders: $('#open-providers'),
  backToChat: $('#back-to-chat'),
  providerForm: $('#provider-form'),
  providerName: $('#provider-name'),
  providerUrl: $('#provider-url'),
  providerKey: $('#provider-key'),
  discoverArea: $('#discover-area'),
  discoverNote: $('#discover-note'),
  discoverList: $('#discover-list'),
  addProvider: $('#add-provider'),
  providerList: $('#provider-list'),
  providersError: $('#providers-error'),
  usageNote: $('#usage-note'),
  urlForm: $('#url-form'),
  urlInput: $('#url-input'),
  searchForm: $('#search-form'),
  searchInput: $('#search-input'),
  researchNote: $('#research-note'),
  searchResults: $('#search-results'),
  agentForm: $('#agent-form'),
  agentGoal: $('#agent-goal'),
  agentList: $('#agent-list'),
  repoForm: $('#repo-form'),
  repoPath: $('#repo-path'),
  repoNote: $('#repo-note'),
  repoList: $('#repo-list'),
  repoOutput: $('#repo-output'),
  securityNote: $('#security-note'),
};

const TOKEN_KEY = 'nova-token';
const state = {
  conversationId: null,
  streamId: null,
  busy: false,
  currency: 'USD',
  models: [],
  filePollTimer: null,
};

// ----- HTTP with a signed-in session -----

/** fetch() that sends the session token. On 401 it asks the user to sign in again, once. */
async function authedFetch(path, options = {}, retried = false) {
  const headers = new Headers(options.headers ?? {});
  const token = sessionStorage.getItem(TOKEN_KEY);
  if (token) headers.set('authorization', `Bearer ${token}`);
  const res = await fetch(path, { ...options, headers });
  if (res.status === 401 && !retried && path !== '/api/v1/auth/login') {
    sessionStorage.removeItem(TOKEN_KEY);
    const ok = await signIn();
    if (ok) return authedFetch(path, options, true);
  }
  return res;
}

/** Shows the sign-in dialog (or the first-account form). Resolves true once signed in. */
function signIn() {
  return new Promise(async (resolve) => {
    const status = await fetch('/api/v1/auth/status').then((r) => r.json()).catch(() => ({ setupRequired: false }));
    const setup = status.setupRequired;
    els.loginHint.textContent = setup
      ? 'No account exists yet. Create the first administrator account.'
      : 'Enter your username and password.';
    els.loginPassword.autocomplete = setup ? 'new-password' : 'current-password';
    els.loginError.hidden = true;
    els.loginForm.reset();
    els.login.dataset.setup = setup ? '1' : '';
    els.login.showModal();
    els.login.addEventListener('close', async () => {
      if (els.login.returnValue !== 'ok') return resolve(false);
      const body = { username: els.loginUsername.value.trim(), password: els.loginPassword.value };
      const res = await fetch(setup ? '/api/v1/auth/setup' : '/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.loginError.textContent = data.error ?? 'Sign-in failed.';
        els.loginError.hidden = false;
        return resolve(await signIn());
      }
      sessionStorage.setItem(TOKEN_KEY, data.token);
      resolve(true);
    }, { once: true });
  });
}

/** Sign out: revoke the session on the server and show the sign-in dialog again. */
async function signOut() {
  const token = sessionStorage.getItem(TOKEN_KEY);
  if (token) {
    await fetch('/api/v1/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${token}` } }).catch(() => {});
  }
  sessionStorage.removeItem(TOKEN_KEY);
  location.reload();
}

async function api(path, options = {}) {
  const res = await authedFetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = !message;
}

// ----- Models and modes -----

async function loadModels() {
  const { models, currency } = await api('/api/v1/models');
  state.models = models;
  state.currency = currency;
  els.model.replaceChildren();
  els.model.append(new Option('Automatic', ''));
  for (const m of models) {
    const label = `${m.id} (${m.locality === 'local' ? 'on this device' : 'cloud · ' + (m.providerLabel ?? m.provider)})`;
    els.model.append(new Option(label, m.id));
  }
  // Compare: the first two slots need a model, the third is optional.
  for (const [i, select] of els.compareSelects.entries()) {
    select.replaceChildren();
    if (i === 2) select.append(new Option('No third model', ''));
    for (const m of models) select.append(new Option(m.id, m.id));
    // Slots one and two default to the first two models; the optional third slot defaults to "none".
    select.selectedIndex = i === 2 ? 0 : Math.min(i, models.length - 1);
  }
  updateLocalityNote();
}

/** Money for display. Costs are estimates from the operator's NOVA_PRICING. */
function formatCost(cost, currency) {
  if (cost === null || cost === undefined) return 'no price set';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 6 }).format(cost);
  } catch {
    return `${cost.toFixed(6)} ${currency}`;
  }
}

async function runComparison(event) {
  event.preventDefault();
  els.compareError.textContent = '';
  const prompt = els.comparePrompt.value.trim();
  const models = els.compareSelects.map((s) => s.value).filter(Boolean);
  if (!prompt) { els.compareError.textContent = 'Write a prompt to compare.'; return; }
  if (new Set(models).size !== models.length) { els.compareError.textContent = 'Choose each model once.'; return; }
  if (models.length < 2) { els.compareError.textContent = 'Choose at least two models.'; return; }
  const submit = els.compareForm.querySelector('button');
  submit.disabled = true;
  els.compareResults.replaceChildren();
  try {
    const { results, currency } = await api('/api/v1/compare', {
      method: 'POST',
      body: { prompt, models, mode: els.mode.value },
    });
    for (const r of results) {
      const card = document.createElement('article');
      card.className = `msg ${r.status === 'error' ? 'error' : 'assistant'}`;
      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = `${r.model} · ${r.locality === 'cloud' ? 'cloud' : 'on this device'}`;
      const body = document.createElement('div');
      body.className = 'body';
      body.textContent = r.status === 'error' ? `Failed: ${r.error}` : r.text;
      const meta = document.createElement('p');
      meta.className = 'sources';
      const tokens = r.usage ? `${r.usage.inputTokens ?? 0} in / ${r.usage.outputTokens ?? 0} out tokens` : 'tokens not reported';
      meta.textContent = `${r.latencyMs} ms · ${tokens} · ${formatCost(r.cost, currency)}`;
      card.append(label, body, meta);
      els.compareResults.append(card);
    }
  } catch (err) {
    els.compareError.textContent = err.message;
  } finally {
    submit.disabled = false;
  }
}

function updateLocalityNote() {
  const selected = state.models.find((m) => m.id === els.model.value);
  const locality = selected ? selected.locality : null;
  if (locality === 'cloud') {
    els.locality.textContent = 'Messages are sent to a cloud provider.';
  } else if (locality === 'local') {
    els.locality.textContent = 'Processed on this device.';
  } else {
    els.locality.textContent = els.mode.value === 'local'
      ? 'Local only: only on-device models are used.'
      : 'Automatic: prefers on-device models when available.';
  }
}

// ----- Conversations -----

async function refreshList() {
  const q = els.search.value.trim();
  const { conversations } = await api(`/api/v1/conversations${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  els.list.replaceChildren();
  for (const c of conversations) {
    const li = document.createElement('li');
    if (c.id === state.conversationId) li.classList.add('active');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'link';
    btn.textContent = c.title;
    btn.addEventListener('click', () => openConversation(c.id));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'secondary';
    del.textContent = '×';
    del.title = 'Delete conversation';
    del.setAttribute('aria-label', `Delete ${c.title}`);
    del.addEventListener('click', () => deleteConversation(c.id));
    li.append(btn, del);
    els.list.append(li);
  }
}

async function openConversation(id) {
  if (state.busy) return;
  const data = await api(`/api/v1/conversations/${id}`);
  state.conversationId = id;
  els.mode.value = data.conversation.mode ?? 'auto';
  if (data.conversation.model) els.model.value = data.conversation.model;
  updateLocalityNote();
  els.messages.replaceChildren();
  for (const m of data.messages) {
    const bubble = appendBubble(m.role, m.content, { status: m.status, model: m.model, provider: m.provider });
    bubble.wrap.dataset.id = m.id;
    if (m.role === 'assistant' && m.sources) renderSources(bubble.wrap, m.sources);
    addMessageActions(bubble.wrap, m.role);
  }
  showError('');
  await refreshList();
}

async function deleteConversation(id) {
  if (state.busy) return;
  if (!confirm('Delete this conversation? This cannot be undone.')) return;
  await api(`/api/v1/conversations/${id}`, { method: 'DELETE' });
  if (state.conversationId === id) {
    state.conversationId = null;
    els.messages.replaceChildren();
  }
  await refreshList();
}

function newChat() {
  if (state.busy) return;
  state.conversationId = null;
  els.messages.replaceChildren();
  els.input.focus();
  refreshList();
}

// ----- Messages -----

function appendBubble(role, text, extra = {}) {
  const wrap = document.createElement('article');
  wrap.className = `msg ${role}`;
  if (extra.status === 'stopped') wrap.classList.add('stopped');
  if (extra.status === 'error') wrap.classList.add('error');
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = role === 'user' ? 'You' : extra.provider ? `Nova · ${extra.model ?? extra.provider}` : 'Nova';
  const body = document.createElement('div');
  body.className = 'body';
  body.textContent = text;
  wrap.append(label, body);
  els.messages.append(wrap);
  els.messages.scrollTop = els.messages.scrollHeight;
  return { wrap, label, body };
}

/** Show the file excerpts a reply was grounded on, as numbered citations. */
function renderSources(wrap, sources) {
  if (!sources || sources.length === 0) return;
  const box = document.createElement('p');
  box.className = 'sources';
  box.textContent = 'Sources: ' + sources.map((s) => `[${s.n}] ${s.name} (${s.locator})`).join('  ·  ');
  wrap.append(box);
}

function setBusy(busy) {
  state.busy = busy;
  document.querySelectorAll('.msg-actions button').forEach((b) => { b.disabled = busy; });
  els.send.disabled = busy;
  els.stop.hidden = !busy;
  els.input.disabled = busy;
  els.model.disabled = busy;
  els.mode.disabled = busy;
}

async function sendMessage(event) {
  event.preventDefault();
  if (state.busy) return;
  const content = els.input.value.trim();
  if (!content) return;
  showError('');

  try {
    if (!state.conversationId) {
      const conv = await api('/api/v1/conversations', {
        method: 'POST',
        body: { mode: els.mode.value, model: els.model.value || null },
      });
      state.conversationId = conv.id;
    }
    els.input.value = '';
    await runTurn({ content }, content, null);
  } catch (err) {
    showError(err.message);
  }
}

/**
 * Send one turn and stream the reply into the transcript.
 * @param {object} extra  extra request fields: { content } for a new message, or
 *                        { action: 'edit' | 'regenerate', messageId, content? }
 * @param {string} userText  text shown in the user bubble for this turn
 * @param {HTMLElement|null} replaceFrom  when set, this bubble and everything after it
 *                        is removed from the transcript first (the server removes them too)
 */
async function runTurn(extra, userText, replaceFrom) {
  if (state.busy) return;
  if (replaceFrom) {
    for (let node = replaceFrom; node;) {
      const next = node.nextElementSibling;
      node.remove();
      node = next;
    }
  }
  setBusy(true);
  const userBubble = appendBubble('user', userText);
  const assistant = appendBubble('assistant', '');
  assistant.userWrap = userBubble.wrap;
  try {
    await streamReply({
      conversationId: state.conversationId,
      model: els.model.value || undefined,
      mode: els.mode.value,
      ...extra,
    }, assistant);
  } catch (err) {
    showError(err.message);
  } finally {
    state.streamId = null;
    setBusy(false);
    // A turn with no server id was refused before anything was removed, so the
    // transcript must be reloaded to match the server again.
    if (replaceFrom && !assistant.wrap.dataset.id) {
      const message = els.error.textContent;
      await openConversation(state.conversationId);
      showError(message);
    }
    els.input.focus();
    refreshList();
  }
}

async function streamReply(payload, assistant) {
  const res = await authedFetch('/api/v1/chat/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(payload),
  });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf('\n\n')) !== -1) {
      const raw = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const dataLine = raw.split('\n').find((l) => l.startsWith('data:'));
      if (!dataLine) continue;
      const ev = JSON.parse(dataLine.slice(5));
      switch (ev.type) {
        case 'meta':
          state.streamId = ev.streamId;
          // Real ids arrive now, so the new bubbles can be edited, regenerated or branched.
          assistant.wrap.dataset.id = ev.assistantMessageId;
          if (assistant.userWrap) {
            assistant.userWrap.dataset.id = ev.userMessageId;
            addMessageActions(assistant.userWrap, 'user');
          }
          renderSources(assistant.wrap, ev.sources);
          break;
        case 'start':
          assistant.label.textContent = `Nova · ${ev.model}`;
          els.locality.textContent = ev.locality === 'cloud'
            ? `Sent to cloud provider (${ev.provider}).`
            : 'Processed on this device.';
          break;
        case 'delta':
          text += ev.text;
          assistant.body.textContent = text;
          els.messages.scrollTop = els.messages.scrollHeight;
          break;
        case 'error':
          assistant.wrap.classList.add('error');
          showError(ev.message);
          break;
        case 'end':
          if (ev.status === 'stopped') assistant.wrap.classList.add('stopped');
          if (assistant.wrap.dataset.id) addMessageActions(assistant.wrap, 'assistant');
          break;
        default:
          break;
      }
    }
  }
}


// ----- Model providers page (administrators) -----

/** Build an element with text content only (never innerHTML). */
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'text') node.textContent = v;
    else if (k === 'class') node.className = v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    else node.setAttribute(k, v);
  }
  node.append(...children);
  return node;
}

/** Models found by the last "List models" request, not yet saved. */
let pendingDiscovery = [];

function showPage(name) {
  const providers = name === 'providers';
  els.chatPage.hidden = providers;
  els.providersPage.hidden = !providers;
  if (providers) refreshProviders();
}

function providersErrorText(message) {
  els.providersError.textContent = message ?? '';
  els.providersError.hidden = !message;
}

async function listModelsForNewProvider(event) {
  event.preventDefault();
  providersErrorText('');
  els.discoverArea.hidden = true;
  try {
    const { models } = await api('/api/v1/admin/providers/discover', {
      method: 'POST',
      body: { baseUrl: els.providerUrl.value, apiKey: els.providerKey.value },
    });
    pendingDiscovery = models;
    renderDiscovery(models, els.discoverList, { preselect: (m) => m.likelyChat });
    const chat = models.filter((m) => m.likelyChat).length;
    els.discoverNote.textContent = `${models.length} models found, ${chat} look like chat models. Tick the ones to offer.`;
    els.discoverArea.hidden = false;
  } catch (err) {
    providersErrorText(err.message);
  }
}

/** A list of model checkboxes. `getState(model)` says whether each starts ticked. */
function renderDiscovery(models, list, { preselect }) {
  list.replaceChildren();
  for (const m of models) {
    const box = el('input', { type: 'checkbox', value: m.id });
    box.checked = preselect(m);
    list.append(el('li', {}, [
      box,
      el('span', { text: m.id }),
      m.likelyChat ? null : el('span', { class: 'hint', text: 'not a chat model' }),
    ].filter(Boolean)));
  }
}

function ticked(list) {
  return [...list.querySelectorAll('input[type=checkbox]:checked')].map((b) => b.value);
}

async function addProviderFromPage() {
  providersErrorText('');
  const models = ticked(els.discoverList);
  try {
    await api('/api/v1/admin/providers', {
      method: 'POST',
      body: {
        name: els.providerName.value,
        baseUrl: els.providerUrl.value,
        apiKey: els.providerKey.value,
        models,
      },
    });
    // The key was sent once and is not kept on the page.
    els.providerKey.value = '';
    els.providerName.value = '';
    els.discoverArea.hidden = true;
    pendingDiscovery = [];
    await refreshProviders();
    await loadModels();
  } catch (err) {
    providersErrorText(err.message);
  }
}

async function refreshProviders() {
  const { providers } = await api('/api/v1/admin/providers');
  els.providerList.replaceChildren();
  if (providers.length === 0) {
    els.providerList.append(el('p', { class: 'note', text: 'No providers yet.' }));
  }
  for (const p of providers) els.providerList.append(providerCard(p));
}

function providerCard(p) {
  const card = el('section', { class: 'provider-card' });
  const manage = el('div', { class: 'stack' });
  const testOut = el('div', { class: 'stack' });

  const header = el('div', { class: 'row' }, [
    el('h3', { class: 'grow', text: p.name }),
    el('span', { class: 'badge', text: p.local ? 'on this device' : 'cloud' }),
    p.keyHint ? el('span', { class: 'badge', text: `key ${p.keyHint}` }) : el('span', { class: 'badge', text: 'no key' }),
  ]);

  const modelRows = p.models.map((id) => {
    const result = el('span', { class: 'test-result' });
    const test = el('button', { type: 'button', class: 'secondary', text: 'Test' });
    test.addEventListener('click', async () => {
      test.disabled = true;
      result.textContent = 'Testing…';
      result.classList.remove('bad');
      try {
        const r = await api('/api/v1/admin/providers/test', { method: 'POST', body: { model: id } });
        if (r.ok) {
          result.textContent = `answered "${r.reply}" in ${r.latencyMs} ms`;
        } else {
          result.textContent = r.error;
          result.classList.add('bad');
        }
      } catch (err) {
        result.textContent = err.message;
        result.classList.add('bad');
      } finally {
        test.disabled = false;
      }
    });
    return el('li', {}, [el('span', { class: 'grow', text: id }), test, result]);
  });

  const manageBtn = el('button', { type: 'button', class: 'secondary', text: 'Manage models' });
  manageBtn.addEventListener('click', async () => {
    providersErrorText('');
    manage.replaceChildren(el('p', { class: 'note', text: 'Loading the provider’s model list…' }));
    try {
      const { models } = await api(`/api/v1/admin/providers/${p.id}/models`);
      const list = el('ul', { class: 'model-list' });
      renderDiscovery(models, list, { preselect: (m) => m.added });
      const save = el('button', { type: 'button', class: 'primary', text: 'Save models' });
      save.addEventListener('click', async () => {
        const chosen = ticked(list);
        try {
          await api(`/api/v1/admin/providers/${p.id}`, { method: 'PATCH', body: { models: chosen } });
          await refreshProviders();
          await loadModels();
        } catch (err) {
          providersErrorText(err.message);
        }
      });
      const cancel = el('button', { type: 'button', class: 'secondary', text: 'Cancel' });
      cancel.addEventListener('click', () => manage.replaceChildren());
      manage.replaceChildren(
        el('p', { class: 'note', text: 'Tick the models to offer. Unticked models are removed from this provider.' }),
        list,
        el('div', { class: 'row' }, [save, cancel]),
      );
    } catch (err) {
      manage.replaceChildren();
      providersErrorText(err.message);
    }
  });

  const remove = el('button', { type: 'button', class: 'secondary', text: 'Remove provider' });
  remove.addEventListener('click', async () => {
    if (!confirm(`Remove ${p.name}? Its models are removed and its stored key is deleted.`)) return;
    try {
      await api(`/api/v1/admin/providers/${p.id}`, { method: 'DELETE' });
      await refreshProviders();
      await loadModels();
    } catch (err) {
      providersErrorText(err.message);
    }
  });

  card.append(
    header,
    el('p', { class: 'note', text: p.baseUrl }),
    el('ul', { class: 'model-list' }, modelRows),
    testOut,
    el('div', { class: 'row' }, [manageBtn, remove]),
    manage,
  );
  return card;
}

// ----- Message actions: edit, regenerate, branch -----

/** Buttons under a saved message. Only shown once the message has a server id. */
function addMessageActions(wrap, role) {
  if (!wrap.dataset.id || wrap.querySelector('.msg-actions')) return;
  const bar = document.createElement('div');
  bar.className = 'msg-actions';
  const items = role === 'user'
    ? [['Edit', () => startEdit(wrap)], ['Branch', () => branchFrom(wrap)]]
    : [['Regenerate', () => regenerate(wrap)], ['Branch', () => branchFrom(wrap)]];
  for (const [label, action] of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.disabled = state.busy;
    b.addEventListener('click', action);
    bar.append(b);
  }
  wrap.append(bar);
}

/** The user message that prompted this reply (the nearest user bubble above it). */
function previousUserWrap(wrap) {
  let n = wrap.previousElementSibling;
  while (n && !n.classList.contains('user')) n = n.previousElementSibling;
  return n;
}

function startEdit(wrap) {
  if (state.busy || wrap.querySelector('.edit-bar')) return;
  const body = wrap.querySelector('.body');
  const actions = wrap.querySelector('.msg-actions');
  const area = document.createElement('textarea');
  area.className = 'edit-box';
  area.rows = 4;
  area.value = body.textContent;
  const bar = document.createElement('div');
  bar.className = 'edit-bar msg-actions';
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'primary';
  save.textContent = 'Save and resend';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  bar.append(save, cancel);
  body.hidden = true;
  if (actions) actions.hidden = true;
  wrap.append(area, bar);
  area.focus();

  cancel.addEventListener('click', () => {
    area.remove();
    bar.remove();
    body.hidden = false;
    if (actions) actions.hidden = false;
  });
  save.addEventListener('click', async () => {
    const text = area.value.trim();
    if (!text) return;
    if (!confirm('Resend this message? The replies after it will be removed. Branch keeps them instead.')) return;
    await runTurn({ action: 'edit', messageId: wrap.dataset.id, content: text }, text, wrap);
  });
}

async function regenerate(wrap) {
  if (state.busy) return;
  const anchor = previousUserWrap(wrap);
  if (!anchor || !wrap.dataset.id) return;
  if (!confirm('Regenerate this reply? It and any replies after it will be removed. Branch keeps them instead.')) return;
  await runTurn(
    { action: 'regenerate', messageId: wrap.dataset.id },
    anchor.querySelector('.body').textContent,
    anchor,
  );
}

/** Copy the conversation up to this message into a new conversation and open it. */
async function branchFrom(wrap) {
  if (state.busy || !wrap.dataset.id) return;
  try {
    const copy = await api(`/api/v1/conversations/${state.conversationId}/branch`, {
      method: 'POST',
      body: { messageId: wrap.dataset.id },
    });
    await openConversation(copy.id);
  } catch (err) {
    showError(err.message);
  }
}

async function stopStream() {
  if (!state.streamId) return;
  await api(`/api/v1/chat/streams/${state.streamId}/stop`, { method: 'POST' }).catch(() => {});
}

// ----- Files -----

const STATUS_LABEL = {
  pending: 'queued',
  processing: 'reading…',
  ready: 'ready',
  failed: 'failed',
  unsupported: 'not supported',
};

async function uploadFiles(fileList) {
  const notes = [];
  for (const file of fileList) {
    try {
      const res = await authedFetch('/api/v1/files', {
        method: 'POST',
        headers: { 'x-filename': encodeURIComponent(file.name), 'content-type': 'application/octet-stream' },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Upload failed (${res.status})`);
      notes.push(data.created ? `Added ${file.name}.` : `${file.name} was already added.`);
    } catch (err) {
      notes.push(err.message);
    }
  }
  els.fileNote.textContent = notes.join(' ');
  els.fileInput.value = '';
  await refreshFiles();
}

async function refreshFiles() {
  const { files } = await api('/api/v1/files');
  els.fileList.replaceChildren();
  for (const f of files) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'grow';
    name.textContent = f.name;
    name.title = f.error ?? '';
    const status = document.createElement('span');
    status.className = `meta status-${f.status}`;
    status.textContent = f.status === 'ready' ? `${f.chunkCount} passages` : STATUS_LABEL[f.status] ?? f.status;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'secondary';
    del.textContent = '×';
    del.title = 'Remove file';
    del.setAttribute('aria-label', `Remove ${f.name}`);
    del.addEventListener('click', async () => {
      await api(`/api/v1/files/${f.id}`, { method: 'DELETE' });
      refreshFiles();
    });
    li.append(name, status, del);
    if (f.status === 'failed' || f.status === 'unsupported') {
      const why = document.createElement('p');
      why.className = 'why';
      why.textContent = f.error ?? '';
      li.append(why);
    }
    els.fileList.append(li);
  }
  // Keep polling while anything is still being read.
  clearTimeout(state.filePollTimer);
  if (files.some((f) => f.status === 'pending' || f.status === 'processing')) {
    state.filePollTimer = setTimeout(() => refreshFiles().catch(() => {}), 1500);
  }
}

// ----- Memories -----

async function refreshMemories() {
  const { memories } = await api('/api/v1/memories');
  els.memoryList.replaceChildren();
  for (const m of memories) {
    const li = document.createElement('li');
    const text = document.createElement('span');
    text.className = 'grow';
    text.textContent = m.content;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'secondary';
    del.textContent = '×';
    del.title = 'Forget this';
    del.setAttribute('aria-label', `Forget: ${m.content}`);
    del.addEventListener('click', async () => {
      await api(`/api/v1/memories/${m.id}`, { method: 'DELETE' });
      refreshMemories();
    });
    li.append(text, del);
    els.memoryList.append(li);
  }
}

// ----- Research -----

async function addWebPage(event) {
  event.preventDefault();
  const url = els.urlInput.value.trim();
  if (!url) return;
  els.researchNote.textContent = 'Fetching…';
  try {
    const { file, created } = await api('/api/v1/research/sources', { method: 'POST', body: { url } });
    els.researchNote.textContent = created ? `Added ${file.name}. It will be read shortly.` : `${file.name} was already in the library.`;
    els.urlInput.value = '';
    refreshFiles();
  } catch (err) {
    els.researchNote.textContent = err.message;
  }
}

async function searchWeb(event) {
  event.preventDefault();
  const q = els.searchInput.value.trim();
  if (!q) return;
  els.researchNote.textContent = 'Searching…';
  els.searchResults.replaceChildren();
  try {
    const { results } = await api(`/api/v1/research/search?q=${encodeURIComponent(q)}`);
    els.researchNote.textContent = results.length ? '' : 'No results.';
    for (const r of results) {
      const li = document.createElement('li');
      const title = document.createElement('span');
      title.className = 'grow';
      title.textContent = r.title;
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'secondary';
      add.textContent = 'Add';
      add.title = r.url;
      add.setAttribute('aria-label', `Add ${r.title} to the library`);
      add.addEventListener('click', () => {
        els.urlInput.value = r.url;
        els.urlForm.requestSubmit();
      });
      li.append(title, add);
      els.searchResults.append(li);
    }
  } catch (err) {
    els.researchNote.textContent = err.message;
  }
}

// ----- Agent runs -----

const RUN_STATUS = {
  running: 'working…',
  awaiting_approval: 'needs your approval',
  completed: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
};

async function startAgent(event) {
  event.preventDefault();
  const goal = els.agentGoal.value.trim();
  if (!goal) return;
  try {
    await api('/api/v1/agent-runs', { method: 'POST', body: { goal, mode: els.mode.value } });
    els.agentGoal.value = '';
    refreshAgents();
  } catch (err) {
    showError(err.message);
  }
}

async function refreshAgents() {
  const { runs } = await api('/api/v1/agent-runs');
  els.agentList.replaceChildren();
  let working = false;
  for (const run of runs) {
    working ||= run.status === 'running';
    const li = document.createElement('li');
    li.className = 'run';
    const head = document.createElement('span');
    head.className = `grow status-${run.status}`;
    head.textContent = `${run.goal} · ${RUN_STATUS[run.status] ?? run.status}`;
    li.append(head);
    if (run.status === 'awaiting_approval' && run.pending) {
      const what = document.createElement('p');
      what.className = 'why';
      what.textContent = `Wants to ${run.pending.tool}: ${JSON.stringify(run.pending.input)}`;
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'primary';
      ok.textContent = 'Approve';
      ok.addEventListener('click', () => decideRun(run.id, true));
      const no = document.createElement('button');
      no.type = 'button';
      no.className = 'secondary';
      no.textContent = 'Decline';
      no.addEventListener('click', () => decideRun(run.id, false));
      li.append(what, ok, no);
    }
    if (run.final) {
      const answer = document.createElement('p');
      answer.className = 'why';
      answer.textContent = run.final;
      li.append(answer);
    }
    if (run.error) {
      const err = document.createElement('p');
      err.className = 'why';
      err.textContent = run.error;
      li.append(err);
    }
    els.agentList.append(li);
  }
  clearTimeout(state.agentPollTimer);
  if (working) state.agentPollTimer = setTimeout(() => refreshAgents().catch(() => {}), 1500);
}

async function decideRun(id, approve) {
  try {
    await api(`/api/v1/agent-runs/${id}/decision`, { method: 'POST', body: { approve } });
  } catch (err) {
    showError(err.message);
  }
  refreshAgents();
}

// ----- Code workspace -----

async function registerRepo(event) {
  event.preventDefault();
  const path = els.repoPath.value.trim();
  if (!path) return;
  els.repoNote.textContent = 'Indexing…';
  try {
    const repo = await api('/api/v1/code/repos', { method: 'POST', body: { path } });
    els.repoNote.textContent = `Indexed ${repo.indexed.added} new file(s)${repo.indexed.truncated ? ' (limit reached)' : ''}.`;
    els.repoPath.value = '';
    refreshRepos();
    refreshFiles();
  } catch (err) {
    els.repoNote.textContent = err.message;
  }
}

async function refreshRepos() {
  const { repos, enabled } = await api('/api/v1/code/repos');
  els.repoList.replaceChildren();
  if (!enabled) {
    els.repoNote.textContent = 'Code workspace is off. The server needs NOVA_WORKSPACE_ROOT.';
    return;
  }
  for (const r of repos) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'grow';
    name.textContent = r.relativePath;
    const status = document.createElement('button');
    status.type = 'button';
    status.className = 'secondary';
    status.textContent = 'Status';
    status.addEventListener('click', () => showRepo(`/api/v1/code/repos/${r.id}/status`, 'status'));
    const diff = document.createElement('button');
    diff.type = 'button';
    diff.className = 'secondary';
    diff.textContent = 'Diff';
    diff.addEventListener('click', () => showRepo(`/api/v1/code/repos/${r.id}/diff`, 'diff'));
    li.append(name, status, diff);
    els.repoList.append(li);
  }
}

async function showRepo(url, key) {
  const data = await api(url);
  els.repoOutput.hidden = false;
  els.repoOutput.textContent = data[key] || '(no changes)';
}

// ----- Security status and idle lock -----

async function refreshSecurity() {
  const s = await api('/api/v1/security');
  const parts = [
    'Accounts on',
    s.encryptionAtRest ? 'originals encrypted' : 'originals not encrypted',
    'database file not encrypted',
  ];
  els.securityNote.textContent = parts.join(' · ');
}

// ----- Administration (administrators only) -----

async function refreshAdmin(me) {
  els.adminPanel.hidden = me.role !== 'admin';
  if (me.role !== 'admin') return;
  const { users } = await api('/api/v1/admin/users');
  els.userList.replaceChildren();
  for (const u of users) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'grow';
    name.textContent = `${u.username} · ${u.role}`;
    li.append(name);
    els.userList.append(li);
  }
  const { backups } = await api('/api/v1/admin/backups');
  els.backupList.replaceChildren();
  for (const b of backups) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'grow';
    name.textContent = `${b.name} · ${Math.round(b.bytes / 1024)} KB${b.encrypted ? ' · encrypted' : ''}`;
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'secondary';
    restore.textContent = 'Restore';
    restore.addEventListener('click', () => restoreBackup(b.name));
    li.append(name, restore);
    els.backupList.append(li);
  }
  const { pending } = await api('/api/v1/admin/restore');
  els.restoreNote.textContent = pending ? 'A restore is staged. Restart Nova to apply it.' : '';
  await refreshUsage();
}

/** Per-model usage across all accounts. Administrators only. */
async function refreshUsage() {
  const { usage, note, currency } = await api('/api/v1/admin/usage');
  els.usageList.replaceChildren();
  if (usage.length === 0) {
    const li = document.createElement('li');
    li.className = 'note';
    li.textContent = 'No model calls recorded yet.';
    els.usageList.append(li);
  }
  for (const u of usage) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'grow';
    const tokens = u.input_tokens || u.output_tokens
      ? ` · ${u.input_tokens} in / ${u.output_tokens} out tokens`
      : '';
    name.textContent = `${u.model} (${u.provider}) · ${u.calls} call${u.calls === 1 ? '' : 's'}`
      + `${u.failed ? `, ${u.failed} failed` : ''}${tokens} · avg ${u.avg_latency_ms ?? 0} ms`
      + ` · cost ${formatCost(u.cost, currency)}`;
    li.append(name);
    els.usageList.append(li);
  }
  els.usageNote.textContent = note;
}

async function restoreBackup(name) {
  const typed = window.prompt(
    `Restore ${name}?\n\nThis replaces all data with the backup at the next restart. ` +
    'Anything written after the backup is lost (the current database is kept). Type RESTORE to continue.',
  );
  if (typed !== 'RESTORE') return;
  try {
    const out = await api('/api/v1/admin/restore', { method: 'POST', body: { name, confirm: 'RESTORE' } });
    els.restoreNote.textContent = out.message;
  } catch (err) {
    els.restoreNote.textContent = err.message;
  }
}

els.userForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/v1/admin/users', {
      method: 'POST',
      body: { username: els.newUsername.value.trim(), password: els.newPassword.value, role: els.newAdmin.checked ? 'admin' : 'user' },
    });
    els.userForm.reset();
    els.adminNote.textContent = 'Account created.';
    await refreshAdmin(state.me);
  } catch (err) {
    els.adminNote.textContent = err.message;
  }
});
els.backupNow.addEventListener('click', async () => {
  try {
    const b = await api('/api/v1/admin/backup', { method: 'POST' });
    els.adminNote.textContent = `Backup written: ${b.file}`;
    await refreshAdmin(state.me);
  } catch (err) {
    els.adminNote.textContent = err.message;
  }
});
els.logout.addEventListener('click', signOut);

const idle = { minutes: 0, last: Date.now() };
function touch() { idle.last = Date.now(); }
['pointerdown', 'keydown', 'scroll'].forEach((ev) => document.addEventListener(ev, touch, { passive: true }));

/** Lock after the idle period: the session stays on the server, but the screen asks for the password again. */
function startIdleLock(minutes) {
  if (!minutes) return;
  idle.minutes = minutes;
  setInterval(async () => {
    if (els.login.open || !sessionStorage.getItem(TOKEN_KEY)) return;
    if (Date.now() - idle.last < minutes * 60_000) return;
    sessionStorage.removeItem(TOKEN_KEY);
    await signIn();
    touch();
  }, 30_000);
}

// ----- Wiring -----

els.urlForm.addEventListener('submit', addWebPage);
els.searchForm.addEventListener('submit', searchWeb);
els.agentForm.addEventListener('submit', startAgent);
els.repoForm.addEventListener('submit', registerRepo);

els.composer.addEventListener('submit', sendMessage);
els.compareForm.addEventListener('submit', runComparison);
els.openProviders.addEventListener('click', () => showPage('providers'));
els.backToChat.addEventListener('click', () => showPage('chat'));
els.providerForm.addEventListener('submit', listModelsForNewProvider);
els.addProvider.addEventListener('click', addProviderFromPage);
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    els.composer.requestSubmit();
  }
});
els.newChat.addEventListener('click', newChat);
els.stop.addEventListener('click', stopStream);
els.model.addEventListener('change', updateLocalityNote);
els.mode.addEventListener('change', updateLocalityNote);
els.fileInput.addEventListener('change', () => uploadFiles(els.fileInput.files));
els.memoryForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const content = els.memoryInput.value.trim();
  if (!content) return;
  try {
    await api('/api/v1/memories', { method: 'POST', body: { content } });
    els.memoryInput.value = '';
    showError('');
    refreshMemories();
  } catch (err) {
    showError(err.message);
  }
});
let searchTimer;
els.search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => refreshList().catch((e) => showError(e.message)), 250);
});

async function boot() {
  const health = await fetch('/api/v1/health').then((r) => r.json());
  const status = await api('/api/v1/auth/status');
  if (!status.user) {
    if (!(await signIn())) return;
  }
  state.me = status.user ?? (await api('/api/v1/auth/me')).user;
  els.logout.hidden = false;
  startIdleLock(health.idleLockMinutes);
  await refreshAdmin(state.me);
  await Promise.all([
    loadModels(),
    refreshList(),
    refreshFiles(),
    refreshMemories(),
    refreshAgents(),
    refreshRepos(),
    refreshSecurity(),
  ]);
}

boot().catch((e) => showError(e.message));

// Offline app shell. Inline scripts are blocked by the Content-Security-Policy, so registration lives here.
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
