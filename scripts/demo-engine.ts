import { MESSAGE_REQUEST_HEADER } from '../shared/contracts/messages.ts';
import { emptyComposerReferences, type ComposerRefKind, type ComposerReferences } from '../shared/composer-references.ts';

const referenceGroups: Record<ComposerRefKind, keyof ComposerReferences> = {
  skill: 'skills', knowledge: 'knowledge', wiki: 'wiki_pages', task: 'tasks', machine: 'machines', pool: 'pools',
};

export function buildDemoEngineSource(): string {
  return `// Tycho Interactive Static Demo Engine (runs the real React Console in-browser with zero backend)
export default function activateDemo(INITIAL, locale) {
  const english = locale === 'en';
  const demoBase = new URL('./', document.baseURI);
  {
    // Console reads the locale directory at bootstrap and the host state on subscription.
    const selected = locale === 'zh' ? 'zh-CN' : 'en';
    INITIAL.seedMap['/api/locales'].active = selected;
    INITIAL.seedMap['/api/state'].locale = selected;
    try {
      const theme = localStorage.getItem('starlight-theme');
      if (theme === 'light' || theme === 'dark') localStorage.setItem('tycho.theme', theme);
      else localStorage.removeItem('tycho.theme');
    } catch {}
  }
  function unsupported() {
    return jsonRes({ error: 'This action is unavailable in the offline demo', code: 'demo_unsupported' }, 501);
  }
  const deepClone = (v) => JSON.parse(JSON.stringify(v));
  // Keep the demo's spot check inside the 72-hour window on older static builds.
  for (const card of INITIAL.seedMap['/api/approvals']?.approvals ?? []) {
    if (card.answered_via === 'advisory') card.decided_at = new Date().toISOString();
  }
  let db = deepClone(INITIAL.seedMap);
  // Native download links bypass the demo's fetch handler.
  document.addEventListener('click', event => {
    const link = event.target.closest?.('a[download]');
    if (link?.origin === demoBase.origin && link.pathname.endsWith('/raw') && typeof db[link.pathname] === 'string') {
      link.href = 'data:text/plain;charset=utf-8,' + encodeURIComponent(db[link.pathname]);
    }
  });
  const inboxReviewBatches = new Map();
  const DEFAULT_PROJECT = INITIAL.projectId;
  const DEFAULT_WORK = INITIAL.workId;

  // Prevent /sw.js 404 console error when running as a static sub-path Demo
  try {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      navigator.serviceWorker.register = () => Promise.resolve({ scope: './', update: () => Promise.resolve() });
    }
  } catch {}

  const routes = {
    overview: '#/dispatch',
    dispatch: '#/dispatch',
    decisions: '#/inbox',
    inbox: '#/inbox',
    performance: '#/compute?tab=usage',
    schedule: '#/schedule',
    timeline: '#/dispatch?view=timeline',
    compute: '#/compute',
    project: '#/agents/' + DEFAULT_PROJECT + '/chat',
    work: '#/agents/' + DEFAULT_PROJECT + '/work',
    files: '#/agents/' + DEFAULT_PROJECT + '/files',
    collab: '#/agents/' + DEFAULT_PROJECT + '/wiki',
    triggers: '#/agents/' + DEFAULT_PROJECT + '/schedule',
    wiki: '#/wiki',
    skills: '#/skills',
    accounts: '#/compute',
    machines: '#/compute?tab=machines',
    inbound: '#/system/channels',
    system: '#/system',
  };
  function syncMetaScheme(theme) {
    let meta = document.querySelector('meta[name="color-scheme"]');
    if (!meta && document.head) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'color-scheme');
      document.head.appendChild(meta);
    }
    if (meta) meta.setAttribute('content', theme === 'dark' || theme === 'light' ? theme : 'light dark');
  }
  let pendingSelection;
  function navigate(route) {
    pendingSelection?.disconnect();
    if (!Object.hasOwn(routes, route)) return;
    window.location.hash = routes[route];
    // The usage subview is a radio group with local state in the real Console.
    if (route === 'performance') {
      const selectDiagnostics = () => {
        const control = document.querySelector('main input[type="radio"][value="performance"]');
        if (window.location.hash === routes.performance && control) {
          pendingSelection.disconnect();
          control.click();
        }
      };
      pendingSelection = new MutationObserver(selectDiagnostics);
      pendingSelection.observe(document.documentElement, { childList: true, subtree: true });
      selectDiagnostics();
    }
  }
  if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
    navigate(new URLSearchParams(window.location.search).get('go') || 'overview');
  }
  window.addEventListener('message', (ev) => {
    if (ev.origin !== window.location.origin || ev.source !== window.parent) return;
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'tycho-demo-nav') {
      navigate(d.route);
    } else if (d.type === 'tycho-demo-theme') {
      document.documentElement.setAttribute('data-ui', 'v1');
      if (d.theme === 'dark' || d.theme === 'light') {
        document.documentElement.setAttribute('data-theme', d.theme);
        syncMetaScheme(d.theme);
        try { localStorage.setItem('tycho.theme', d.theme); } catch {}
      } else {
        document.documentElement.removeAttribute('data-theme');
        syncMetaScheme('system');
        try { localStorage.removeItem('tycho.theme'); } catch {}
      }
    }
  });

  // Virtual EventSource('/api/stream') bus for real-time SSE updates
  const streams = new Set();
  function emitSSE(type, payload) {
    const data = JSON.stringify(payload);
    for (const s of streams) s._dispatch(type, data);
  }

  class DemoEventSource {
    constructor(url) {
      const stream = new URL(url, document.baseURI);
      if (stream.origin !== demoBase.origin || stream.pathname !== '/api/stream' ||
          [...stream.searchParams.keys()].some(key => key !== 'runs')) throw new Error('Unsupported offline event stream');
      this.url = url;
      this.onopen = null;
      this.onerror = null;
      this._listeners = new Map();
      streams.add(this);
      setTimeout(() => { if (this.onopen) this.onopen(); }, 25);
    }
    addEventListener(type, fn) {
      const set = this._listeners.get(type) || new Set();
      set.add(fn);
      this._listeners.set(type, set);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    _dispatch(type, data) {
      const set = this._listeners.get(type);
      if (set) for (const fn of set) fn({ data });
    }
    close() { streams.delete(this); }
  }
  window.EventSource = DemoEventSource;
  setInterval(() => emitSSE('ping', {}), 15000);

  function jsonRes(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  let seq = 1;
  const uid = (prefix) => prefix + '_' + String(Date.now()).slice(-6) + '_' + (seq++);

  function findTaskListing(taskId) {
    const listing = db['/api/tasks?top=1'];
    if (!listing) return null;
    const all = [...(listing.tasks || []), ...(listing.children || [])];
    return all.find(t => t.id === taskId) || null;
  }

  // Simulated changes reach the same two reads as real task notifications.
  function settleDemoTask(task, state) {
    const ready = state === 'ready';
    const facts = {
      state, updated_at: new Date().toISOString(), attention_owner: ready ? 'owner' : 'none',
      acceptance_handoff: ready ? 'owner' : null, display_bucket: ready ? 'attention_owner' : 'ended',
    };
    const detail = db['/api/tasks/' + task.id];
    for (const row of new Set([task, detail?.task])) {
      if (!row) continue;
      Object.assign(row, facts);
      if (!ready) delete row.thread_lifecycle;
      if (row.summary?.leaf !== false) row.summary = { dot: state, leaf: true, counts: { [state]: 1 }, text: '' };
    }
    for (const run of detail?.runs ?? []) {
      if (run.state === 'running') Object.assign(run, { state: 'ended', ended_at: facts.updated_at });
    }
  }

  function appendMessage(projectId, msg) {
    const scope = msg.lead_id ? '&lead=' + encodeURIComponent(msg.lead_id) : '';
    const keys = ['/api/messages?project=' + projectId + scope + '&limit=50', '/api/messages?limit=50'];
    if (msg.segment_id) keys.push('/api/messages?segment=' + msg.segment_id + '&limit=50');
    for (const k of keys) {
      if (!db[k]) db[k] = { messages: [], changes: {} };
      const arr = db[k].messages || [];
      const idx = arr.findIndex(m => m.id === msg.id);
      if (idx >= 0) arr[idx] = msg;
      else arr.push(msg);
    }
    emitSSE('message', msg);
  }

  function handleSendMessage(body, externalId) {
    const projectId = body.project_id || DEFAULT_PROJECT;
    const text = String(body.text || '').trim();
    const leadId = body.lead_id || null;
    const scope = leadId ? '&lead=' + encodeURIComponent(leadId) : '';
    const conv = db['/api/projects/' + projectId + '/conversation?meta_only=1' + scope];
    if (!conv || !text) return unsupported();
    const segId = conv.segment || null;
    const view = db['/api/projects/'+projectId+'/chat-model'+(leadId?'?lead='+encodeURIComponent(leadId):'')];
    const receipt = view && {executor:view.executor,requested:view.requested,confirmed:{}};
    const now = new Date().toISOString();
    const inId = uid('msg_in');
    const inMsg = {
      id: inId, created_at: now, direction: 'in', channel: 'console',
      external_id: externalId || ('demo:' + inId), actor: 'owner', text, state: 'processing', final: 1,
      project_id: projectId, lead_id: leadId, segment_id: segId,
    };
    // POST takes a flat list. Conversation rows omit empty references and group the rest.
    if (body.references?.length) {
      const groups = ${JSON.stringify(referenceGroups)};
      inMsg.references = ${JSON.stringify(emptyComposerReferences())};
      for (const ref of body.references) {
        if (!Object.hasOwn(groups, ref.kind)) return unsupported();
        inMsg.references[groups[ref.kind]].push(ref);
      }
    }
    appendMessage(projectId, inMsg);

    const outId = uid('msg_out');
    function draft(text) {
      emitSSE('delta', { message_id: outId, reply_to: inId, project_id: projectId, lead_id: leadId, segment_id: segId, text });
    }
    function finish(text) {
      inMsg.state = 'processed';
      if (receipt) inMsg.router_receipt = receipt;
      appendMessage(projectId, inMsg);
      appendMessage(projectId, {
        id: outId, created_at: new Date().toISOString(), direction: 'out', channel: 'console',
        external_id: 'reply:' + inId, actor: 'router', text, state: 'processed', final: 1,
        project_id: projectId, lead_id: leadId, segment_id: segId,
      });
    }
    if (!body.task_intent && text === (english ? 'Retry formula' : '重试公式')) {
      db['/api/messages/' + inId + '/changes'] = { changes: [], tasks: [] };
      const start = (english ? 'Total delay over six retries' : '六次重试的总等待时间') + '\\n\\\\[T_6=';
      const end = '\\\\sum_{i=1}^{6}2^{i-1}d_1=d_1+2d_1+4d_1+8d_1+16d_1+32d_1=63d_1\\\\]\\n\\n'
        + (english ? 'An incomplete fraction stays readable as source' : '分式缺少参数时保留源码') + ' \\\\(\\\\frac{\\\\)';
      setTimeout(() => draft(start), 260);
      setTimeout(() => finish(start + end), 2000);
      return jsonRes({ id: inId }, 201);
    }

    const newTaskId = uid('task_demo');
    const shortTitle = text.length > 26 ? text.slice(0, 26) + '…' : text;
    const replySteps = english ? [
      'Creating a sample task for “' + shortTitle + '”…',
      'Created “' + shortTitle + '”. Follow its progress and deliverables in the task list.',
    ] : [
      '正在为「' + shortTitle + '」创建示例任务…',
      '已创建示例任务「' + shortTitle + '」。在项目任务列表查看进展和交付。需要独立复核时，可在任务中指定关注点。',
    ];

    setTimeout(() => draft(replySteps[0]), 260);

    setTimeout(() => {
      const listing = db['/api/tasks?top=1'] || { tasks: [], children: [] };
      const templateChild = (listing.children || [])[0] || (listing.tasks || [])[0] || {};
      const newTask = {
        ...deepClone(templateChild),
        id: newTaskId,
        parent_id: projectId === DEFAULT_PROJECT ? DEFAULT_WORK : null,
        project_id: projectId,
        lead_id: leadId, lead_name: null,
        thread_pinned: false, thread_archived_at: null, thread_lifecycle: 'active',
        attention_owner: 'none', acceptance_handoff: null, display_bucket: 'running',
        active_review: null, review_gate: null, accept_blocked: null,
        title: shortTitle,
        goal: text,
        tier: body.task_intent?.tier || 'standard',
        independent_review: body.task_intent?.independent_review ? 1 : 0,
        review_focus: body.task_intent?.review_focus || null,
        owner_accept_required: body.task_intent?.owner_accept_required ? 1 : 0,
        state: 'running',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        summary: { dot: 'running', leaf: true, counts: { running: 1 }, text: '' },
      };
      const group = newTask.parent_id ? 'children' : 'tasks';
      listing[group] = [...(listing[group] || []), newTask];
      const templateDetailKey = Object.keys(db).find((k) => /^\\/api\\/tasks\\/[^/?]+$/.test(k) && db[k]?.task);
      const templateDetail = templateDetailKey ? deepClone(db[templateDetailKey]) : { task: newTask, work: findTaskListing(DEFAULT_WORK) || newTask, children: [], runs: [], approvals: [] };
      const newRunId = uid('run');
      templateDetail.task = newTask;
      templateDetail.work = newTask.parent_id ? findTaskListing(newTask.parent_id) : newTask;
      templateDetail.children = [];
      templateDetail.approvals = [];
      if (Array.isArray(templateDetail.runs) && templateDetail.runs.length) {
        templateDetail.runs = [{ ...templateDetail.runs[0], id: newRunId, task_id: newTaskId, state: 'running', created_at: new Date().toISOString() }];
      } else {
        templateDetail.runs = [];
      }
      db['/api/tasks/' + newTaskId] = templateDetail;
      db['/api/messages/' + inId + '/changes'] = {
        changes: [{ id: uid('chg'), kind: 'create_task', title: shortTitle }],
        tasks: [{ id: newTaskId, title: shortTitle, state: 'running', tier: newTask.tier }],
      };
      finish(replySteps[1]);
      emitSSE('task', { id: newTaskId, state: 'running' });
      emitSSE('changed', { at: Date.now() });
    }, 900);

    // Settle the task after 3.2s. Knowledge lives in the Git Wiki served by the /api/wiki
    // snapshots, so nothing is proposed into a ledger library here.
    setTimeout(() => {
      const t = findTaskListing(newTaskId);
      if (t?.state !== 'running') return;
      settleDemoTask(t, 'ready');
      emitSSE('task', { id: newTaskId, state: 'ready' });
      emitSSE('changed', { at: Date.now() });
    }, 3200);

    return jsonRes({ id: inId }, 201);
  }

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const rawUrl = typeof input === 'string' ? input : (input instanceof Request ? input.url : String(input));
    const parsed = new URL(rawUrl, document.baseURI);
    if (parsed.origin !== demoBase.origin) return unsupported();
    const pathWithQuery = parsed.pathname + parsed.search;
    const method = ((init && init.method) || (input instanceof Request ? input.method : 'GET')).toUpperCase();

    if (!parsed.pathname.startsWith('/api/')) {
      if (method !== 'GET' || !parsed.pathname.startsWith(demoBase.pathname)) return unsupported();
      return nativeFetch(input, init);
    }

    if (method !== 'GET' && parsed.search && !parsed.pathname.endsWith('/chat-search') && !parsed.pathname.endsWith('/chat-model')) return unsupported();
    let body = {};
    if (init && typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch {}
    }

    if (parsed.pathname === '/api/backup/space') {
      const view = db[pathWithQuery];
      if (method !== 'GET' || parsed.search || view?.reclaimable !== null) return unsupported();
      return jsonRes(deepClone(view));
    }

    if (method === 'PUT' && parsed.pathname === '/api/settings/ui.locale') {
      if (body.value !== 'en' && body.value !== 'zh-CN') return unsupported();
      const target = body.value === 'en' ? 'en' : 'zh';
      if (target !== locale) {
        const url = new URL(window.location.href);
        url.searchParams.set('lang', target);
        if (/^#\\/(agents|tasks|wiki)(\\/|\\?)/.test(url.hash)) url.hash = '/dispatch';
        setTimeout(() => window.location.replace(url), 0);
      }
      db['/api/locales'].active = body.value;
      db['/api/state'].locale = body.value;
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ ok: true });
    }

    if (parsed.pathname.endsWith('/chat-model')) {
      const view=db[pathWithQuery];
      const lead = parsed.searchParams.get('lead');
      const scope = lead ? '&lead=' + encodeURIComponent(lead) : '';
      const prefix = parsed.pathname.replace('/chat-model', '/conversation?meta_only=1');
      const meta = db[prefix + scope];
      const topic = meta?.segment ?? null;
      if (view?.check) {
        if (method === 'GET') return jsonRes({ ...view, topic, issue:'chat.issue.stale',
          problem:english ? 'Machine report expired' : '机器报告已过期', groups:[], models:[] });
        if (method === 'POST') {
          if (body.key !== view.check.key || body.topic !== topic) return unsupported();
          delete view.check;
          return jsonRes({ ...view, topic });
        }
      }
      if (method === 'GET') {
        const catalog = view || {selection:null,requested:{},inherited:{},groups:[],models:[],problem:null};
        return jsonRes(meta ? { ...catalog, topic } : catalog);
      }
      if (method !== 'PUT' || (meta && body.topic !== meta.segment)) return unsupported();
      if (body.history !== undefined) {
        if (!meta || typeof body.link !== 'boolean' ||
            !meta.segments.some(seg => seg.id === body.history && seg.state === 'closed')) return unsupported();
        const linked = new Set(meta.linked || []);
        if (body.link) linked.add(body.history);
        else linked.delete(body.history);
        meta.linked = [...linked];
        for (const seg of meta.segments) {
          const preview = db[prefix + '&segment=' + seg.id + scope];
          if (preview) preview.linked = meta.linked;
        }
        const current = db['/api/messages?segment=' + meta.segment + '&limit=50'];
        const own = current.messages.filter(m => !m.segment_id || m.segment_id === meta.segment);
        const prior = meta.segments.filter(seg => linked.has(seg.id))
          .flatMap(seg => db['/api/messages?segment=' + seg.id + '&limit=50'].messages);
        current.messages = [...prior, ...own];
        meta.messages_total = current.messages.length;
        return jsonRes({linked:meta.linked});
      }
      if (!view) return unsupported();
      if (!meta && typeof body.expected_model_version === 'number' && typeof view.model_selection_version === 'number' && body.expected_model_version !== view.model_selection_version) {
        return jsonRes({ error: english ? 'Task model selection changed elsewhere' : '任务模型选择已变更', code: 'MODEL_SELECTION_STALE' }, 409);
      }
      const choice=body.selection;
      if (choice && !view.groups.some(g => g.executor === choice.executor && g.models.some(m =>
        m.id === choice.model && (choice.effort ? m.efforts.includes(choice.effort) : !m.requiresEffort)))) return unsupported();
      if (meta) meta.model_selection = choice;
      else if (typeof view.model_selection_version === 'number') view.model_selection_version += 1;
      view.selection=choice;
      view.requested=choice||view.inherited;
      return jsonRes(view);
    }
    if(method==='POST'&&parsed.pathname.endsWith('/chat-search')){
      const lead=parsed.searchParams.get('lead');
      const meta=db[parsed.pathname.replace('/chat-search','/conversation?meta_only=1')+(lead?'&lead='+encodeURIComponent(lead):'')];
      if(!meta)return unsupported();
      const rows=meta.segments.flatMap(seg=>db['/api/messages?segment='+seg.id+'&limit=50']?.messages||[]);
      return jsonRes([...new Map(rows.map(m=>[m.id,m])).values()].filter(m=>m.channel==='console'&&m.text?.toLowerCase().includes(body.query.toLowerCase()))
        .reverse().slice(0,30).map(m=>({id:m.id,segment_id:m.segment_id,excerpt:m.text.slice(0,96)})));
    }
    // Handle live interactive mutations
    if (method === 'POST' && parsed.pathname === '/api/inbox/review') {
      const cards = db['/api/approvals']?.approvals || [];
      const selected = (body.ids || []).map(id => cards.find(card => card.id === id));
      if (!selected.length || selected.some(card => !card || card.state !== 'answered' || card.reviewed_at)) return unsupported();
      const token = crypto.randomUUID();
      const at = new Date().toISOString();
      for (const card of selected) card.reviewed_at = at;
      inboxReviewBatches.set(token, { selected, at });
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ token });
    }
    if (method === 'POST' && parsed.pathname === '/api/inbox/undo-review') {
      const batch = inboxReviewBatches.get(body.token);
      if (!batch) return unsupported();
      const restored = batch.selected.filter(card => card.reviewed_at === batch.at);
      for (const card of restored) card.reviewed_at = null;
      inboxReviewBatches.delete(body.token);
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ restored: restored.length });
    }
    if (method === 'POST' && parsed.pathname === '/api/messages') {
      return handleSendMessage(body, new Headers(init?.headers).get(${JSON.stringify(MESSAGE_REQUEST_HEADER)}));
    }
    if (method === 'POST' && parsed.pathname === '/api/quota/refresh') {
      return jsonRes(deepClone(db['/api/quota'] || { logins: [], refreshed_at: new Date().toISOString() }));
    }
    if (method === 'POST' && parsed.pathname === '/api/executors/updates/check') {
      const fleet = db['/api/executors/updates'];
      return fleet ? jsonRes(deepClone(fleet)) : unsupported();
    }
    const apMatch = method === 'POST' && /^\\/api\\/approvals\\/([^/]+)\\/answer$/.exec(parsed.pathname);
    if (apMatch) {
      const apId = decodeURIComponent(apMatch[1]);
      const apData = db['/api/approvals'];
      if (!apData?.approvals?.some(a => a.id === apId)) return unsupported();
      if (apData?.approvals) {
        for (const a of apData.approvals) {
          if (a.id === apId) {
            a.state = 'answered';
            a.answers = body.answers || [english ? 'Confirmed' : '已确认'];
            a.answered_via = 'console';
            const t = findTaskListing(a.task_id);
            if (t) settleDemoTask(t, 'ready');
          }
        }
      }
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ status: 'accepted' });
    }
    const accMatch = method === 'POST' && /^\\/api\\/tasks\\/([^/]+)\\/accept$/.exec(parsed.pathname);
    if (accMatch) {
      const tid = decodeURIComponent(accMatch[1]);
      const t = findTaskListing(tid);
      if (!t) return unsupported();
      settleDemoTask(t, 'done');
      emitSSE('task', { id: tid, state: 'done' });
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ task: t || { id: tid, state: 'done' } });
    }
    const trigToggleMatch = method === 'POST' && /^\\/api\\/triggers\\/([^/]+)\\/enabled$/.exec(parsed.pathname);
    if (trigToggleMatch) {
      const tid = decodeURIComponent(trigToggleMatch[1]);
      for (const key of Object.keys(db)) {
        if (!key.endsWith('/triggers')) continue;
        const page = db[key];
        const found = (page?.triggers || []).find(t => t.id === tid);
        if (found) {
          found.enabled = Boolean(body.enabled);
          emitSSE('changed', { at: Date.now() });
          return jsonRes({ trigger: deepClone(found) });
        }
      }
      return unsupported();
    }
    // Interactive Domain LLM Wiki handlers
    if (method === 'POST' && parsed.pathname === '/api/wiki/patrol') {
      const wikiBox = db['/api/wiki'];
      const nowIso = new Date().toISOString();
      const targetId = typeof body.vault_id === 'string' && body.vault_id ? body.vault_id : null;
      const vaults = (wikiBox?.vaults || []).filter(v => !targetId || v.id === targetId);
      if (targetId && !vaults.length) return unsupported();
      const results = vaults.map(v => {
        v.last_patrol_at = nowIso;
        const lint = db['/api/wiki/vaults/' + encodeURIComponent(v.id) + '/lint'] || { checked_pages: v.page_count || 0, issues: [] };
        v.last_patrol_issues = lint.issues.length;
        const history = db['/api/wiki/vaults/' + encodeURIComponent(v.id) + '/runs'];
        history?.runs.unshift({ id: 'patrol-' + nowIso, at: nowIso, source: 'manual', rule: 1, status: 'completed',
          snapshot: v.published_commit, checked: lint.checked_pages, issues: lint.issues.length, sync: false, operations: [] });
        return {
          vault_id: v.id,
          vault_name: v.name,
          commit: v.published_commit || '',
          patrolled_at: nowIso,
          synced: true,
          sync_error: null,
          push_error: null,
          checked_pages: lint.checked_pages ?? (v.page_count || 0),
          issues: lint.issues || [],
        };
      });
      if (wikiBox?.patrol && results.length) wikiBox.patrol.last_run_at = nowIso;
      const totalIssues = results.reduce((acc, item) => acc + (item.issues?.length || 0), 0);
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ patrolled_at: nowIso, total_issues: totalIssues, vaults: results });
    }
    const wikiSyncMatch = method === 'POST' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/sync$/.exec(parsed.pathname);
    if (wikiSyncMatch) {
      const vid = decodeURIComponent(wikiSyncMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (!v) return unsupported();
      const lint = db['/api/wiki/vaults/' + encodeURIComponent(vid) + '/lint'] || { vault_id: vid, commit_sha: v?.published_commit || '', checked_pages: v?.page_count || 0, issues: [] };
      if (v) v.last_synced_at = new Date().toISOString();
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ commit: v?.published_commit || '', indexed: v?.page_count || 0, added: [], updated: [], removed: [], lint });
    }
    const wikiPushMatch = method === 'POST' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/push$/.exec(parsed.pathname);
    if (wikiPushMatch) {
      const vid = decodeURIComponent(wikiPushMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (!v) return unsupported();
      if (v) v.last_pushed_at = new Date().toISOString();
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ commit: v?.published_commit || '', pushed: true });
    }
    const wikiPatchMatch = method === 'PATCH' && /^\\/api\\/wiki\\/vaults\\/([^/]+)$/.exec(parsed.pathname);
    if (wikiPatchMatch) {
      const vid = decodeURIComponent(wikiPatchMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (!v) return unsupported();
      if (v) {
        if (body.default_access === 'granted_only' || body.default_access === 'all_projects') v.default_access = body.default_access;
        if (Array.isArray(body.default_path_prefixes)) v.default_path_prefixes = body.default_path_prefixes;
        if (typeof body.description === 'string') v.description = body.description;
      }
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ vault: deepClone(v || { id: vid }) });
    }
    const wikiGrantMatch = method === 'POST' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/grants$/.exec(parsed.pathname);
    if (wikiGrantMatch) {
      const vid = decodeURIComponent(wikiGrantMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (!v) return unsupported();
      if (v && db['/api/projects']?.projects.some(p => p.id === body.project_id)) {
        v.grants = (v.grants || []).filter(g => g.project_id !== body.project_id);
        const g = {
          id: uid('wg'), vault_id: vid, project_id: body.project_id,
          pinned_commit: body.pinned_commit || null,
          write_path_prefixes: Array.isArray(body.write_path_prefixes) ? body.write_path_prefixes : [],
          path_prefixes: Array.isArray(body.path_prefixes) ? body.path_prefixes : [],
          granted_at: new Date().toISOString(),
        };
        v.grants.push(g);
        emitSSE('changed', { at: Date.now() });
        return jsonRes({ grant: g });
      }
      return unsupported();
    }
    const wikiRevokeMatch = method === 'DELETE' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/grants\\/([^/]+)$/.exec(parsed.pathname);
    if (wikiRevokeMatch) {
      const vid = decodeURIComponent(wikiRevokeMatch[1]);
      const pid = decodeURIComponent(wikiRevokeMatch[2]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (!v) return unsupported();
      if (!v.grants?.some(g => g.project_id === pid)) return unsupported();
      if (v && Array.isArray(v.grants)) v.grants = v.grants.filter(g => g.project_id !== pid);
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ ok: true });
    }
    // Interactive Wave 3B compute-pool sleep / wake / reconcile handlers
    const poolComputeMatch = method === 'POST' && /^\\/api\\/pools\\/([^/]+)\\/compute\\/(park|wake|reconcile)$/.exec(parsed.pathname);
    if (poolComputeMatch) {
      const pid = decodeURIComponent(poolComputeMatch[1]);
      const action = poolComputeMatch[2];
      const key = '/api/pools/' + encodeURIComponent(pid) + '/compute?include_park_eligibility=1';
      const payload = db[key];
      if (!payload) return jsonRes({ error: 'pool not found', code: 'RESOURCE_NOT_FOUND', detail: {} }, 404);
      const syncPoolSummary = () => {
        const insts = payload.instances || [];
        const summary = {
          instances: insts.length,
          active: insts.filter((i) => i.state === 'active').length,
          parked: insts.filter((i) => i.state === 'parked').length,
          destroyed: insts.filter((i) => i.state === 'destroyed').length,
          unknown: insts.filter((i) => i.state === 'unknown').length,
          needs_verification: insts.filter((i) => i.needs_verification).length,
          open_operations: (payload.open_operations || []).length,
        };
        for (const listKey of ['/api/machines', '/api/pools']) {
          const pools = db[listKey]?.pools || [];
          for (const pool of pools) {
            if (pool.id === pid) pool.compute = summary;
          }
        }
      };
      if (action === 'park') {
        const inst = (payload.instances || []).find((i) => i.resource_uid === body.resource_uid);
        if (!inst) return jsonRes({ error: 'instance not found', code: 'RESOURCE_NOT_FOUND', detail: {} }, 404);
        if (inst.park_eligibility && !inst.park_eligibility.eligible) {
          return jsonRes({
            error: 'park blocked by safety gate',
            code: 'PARK_BLOCKED',
            detail: {
              blocks: inst.park_eligibility.blocks,
              idleMs: inst.park_eligibility.idle_ms,
              requiredIdleMs: inst.park_eligibility.required_idle_ms,
            },
          }, 409);
        }
        inst.state = 'parked';
        inst.revision = (inst.revision || 1) + 1;
        inst.observed_at = new Date().toISOString();
        inst.park_eligibility = { eligible: false, blocks: ['state_not_active'], idle_ms: null, required_idle_ms: 1800000 };
        syncPoolSummary();
        emitSSE('changed', { domain: 'machines' });
        return jsonRes({ ok: true, instance: deepClone(inst), replayed: false, merged: false });
      }
      if (action === 'wake') {
        const inst = (payload.instances || []).find((i) => i.resource_uid === body.resource_uid);
        if (!inst) return jsonRes({ error: 'instance not found', code: 'RESOURCE_NOT_FOUND', detail: {} }, 404);
        inst.state = 'active';
        inst.revision = (inst.revision || 1) + 1;
        inst.observed_at = new Date().toISOString();
        inst.needs_verification = false;
        inst.verification_reason = null;
        inst.park_eligibility = { eligible: true, blocks: [], idle_ms: 3600000, required_idle_ms: 1800000 };
        syncPoolSummary();
        emitSSE('changed', { domain: 'machines' });
        return jsonRes({ ok: true, instance: deepClone(inst), replayed: false, merged: false });
      }
      // reconcile
      const targetOpId = typeof body.operation_id === 'string' && body.operation_id ? body.operation_id : null;
      const ops = (payload.open_operations || []).filter((op) => !targetOpId || op.id === targetOpId);
      payload.open_operations = (payload.open_operations || []).filter((op) => targetOpId && op.id !== targetOpId);
      const outcomes = ops.map((op) => {
        const inst = (payload.instances || []).find((i) => i.resource_uid === op.resource_uid);
        if (inst) {
          inst.state = 'active';
          inst.revision = (inst.revision || 1) + 1;
          inst.needs_verification = false;
          inst.verification_reason = null;
          inst.open_operation = null;
          inst.observed_at = new Date().toISOString();
          inst.park_eligibility = { eligible: true, blocks: [], idle_ms: 3600000, required_idle_ms: 1800000 };
        }
        return { operation_id: op.id, resource_uid: op.resource_uid, state: 'confirmed', settled: true };
      });
      syncPoolSummary();
      emitSSE('changed', { domain: 'machines' });
      return jsonRes({ ok: true, pool_id: pid, outcomes });
    }

    // One-click revert from the Audit Feed: append a reverse commit to the snapshot list, keeping
    // the reverts_sha back-reference on the new row exactly as the service does.
    const wikiRevertMatch = method === 'POST' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/revert$/.exec(parsed.pathname);
    if (wikiRevertMatch) {
      const vid = decodeURIComponent(wikiRevertMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      const key = Object.keys(db).find(k => k.startsWith('/api/wiki/vaults/' + encodeURIComponent(vid) + '/commits'));
      const box = key ? db[key] : null;
      const list = box?.commits || box?.items;
      const reversed = typeof body.commit === 'string' ? body.commit : '';
      if (!v || !Array.isArray(list) || !list.some(row => row.commit_sha === reversed)) return unsupported();
      const commit = (reversed.slice(0, 39) || '000000000000000000000000000000000000000') + '1';
      const row = {
        vault_id: vid, commit_sha: commit, parent_sha: v?.published_commit || null,
        at: new Date().toISOString(), actor_ref: 'owner', origin: 'console',
        operation_key: null, reverts_sha: reversed || null,
        summary: 'Revert ' + (reversed ? reversed.slice(0, 8) : 'commit'), paths: [],
      };
      if (Array.isArray(list)) list.unshift(row);
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ commit, parent_sha: row.parent_sha, pushed: false, remote_ref: null });
    }

    // Query parameters are part of the lookup key. An uncaptured variant must fail closed.
    if (method === 'GET') {
      if (parsed.pathname === '/api/approvals' && parsed.search) {
        const query = parsed.searchParams;
        const state = query.get('state');
        if (!['open', 'answered', 'closed'].includes(state) || !query.has('project_id') || !query.has('lead_id')
          || [...query.keys()].some(key => !['project_id', 'lead_id', 'state', 'order'].includes(key))) return unsupported();
        const approvals = db['/api/approvals'].approvals.filter(card => card.project_id === query.get('project_id')
          && (card.lead_id ?? 'root') === query.get('lead_id') && card.state === state);
        return jsonRes({ approvals, has_more: false, next_cursor: null });
      }
      if (parsed.pathname === '/api/wiki/search') {
        if ([...parsed.searchParams.keys()].some(key => !['q', 'vault_id', 'limit'].includes(key))) return unsupported();
        const q = (parsed.searchParams.get('q') || '').trim().toLowerCase();
        const vid = parsed.searchParams.get('vault_id') || '';
        const vaults = (db['/api/wiki']?.vaults || []).filter(v => !vid || v.id === vid);
        if (vid && !vaults.length) return unsupported();
        const hits = [];
        for (const v of vaults) {
          const pageList = db['/api/wiki/vaults/' + encodeURIComponent(v.id) + '/pages']?.pages || [];
          for (const pg of pageList) {
            const detail = db['/api/wiki/vaults/' + encodeURIComponent(v.id) + '/page?page_id=' + encodeURIComponent(pg.page_id)];
            const haystack = [pg.title, pg.summary, pg.path, ...(pg.search_phrases || []), detail?.body || ''].join(' ').toLowerCase();
            if (!q || haystack.includes(q)) {
              hits.push({
                vault_id: v.id,
                vault_name: v.name,
                page_id: pg.page_id,
                path: pg.path,
                title: pg.title,
                summary: pg.summary || '',
                owner: pg.owner || '',
                scope: pg.scope || '',
                status: pg.status || 'active',
                commit_sha: pg.commit_sha || v.published_commit || '',
                score: pg.title.toLowerCase().includes(q) ? 1.0 : 0.72,
                coverage: 1,
              });
            }
          }
        }
        return jsonRes({ hits });
      }
      if (parsed.pathname === '/api/usage' || parsed.pathname === '/api/usage/tasks') {
        const detail = parsed.pathname.endsWith('/tasks');
        const p = parsed.searchParams;
        const allowed = ['from', 'to', 'tz', 'project', 'login'];
        if (detail) allowed.push('page', 'anchor', 'version');
        if ([...p.keys()].some(k => !allowed.includes(k) || p.getAll(k).length !== 1 || !p.get(k).trim())) return unsupported();
        const now = new Date();
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
        const days = [7, 30, 90].find(n =>
          new Date(end.getFullYear(), end.getMonth(), end.getDate() - n).toISOString() === p.get('from'));
        if (!days || end.toISOString() !== p.get('to') || String(-now.getTimezoneOffset()) !== p.get('tz')) return unsupported();
        const sample = db['usage:' + JSON.stringify([days, p.get('project') || '', p.get('login') || ''])];
        if (!sample) return unsupported();
        if (!detail) {
          // Align the sample's calendar days with the viewer's chart, even on an old build.
          const report = deepClone(sample.report);
          const shift = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.parse(report.to.slice(0, 10));
          for (const cell of [...report.units, ...report.usage]) {
            cell.day = new Date(Date.parse(cell.day) + shift).toISOString().slice(0, 10);
          }
          return jsonRes({ ...report, from: p.get('from'), to: p.get('to'), tz_offset_minutes: Number(p.get('tz')) });
        }
        const number = p.get('page') || '1';
        const version = p.get('version');
        const anchor = p.get('anchor');
        if (!/^[1-9][0-9]{0,7}$/.test(number) || (version && !/^[a-f0-9]{64}$/.test(version)) || anchor?.length > 256) return unsupported();
        const first = sample.pages[0];
        const selected = anchor ? sample.pages.find(page => page.tasks.some(task => task.task_id === anchor))
          : version && version !== first.version ? first : sample.pages[Number(number) - 1];
        return jsonRes(selected || first);
      }
      if (parsed.pathname === '/api/usage/performance') {
        const params = parsed.searchParams;
        if ([...params.keys()].some(key => !['from', 'to', 'project_id'].includes(key))) return unsupported();
        const days = (Date.parse(params.get('to')) - Date.parse(params.get('from'))) / 86400000;
        const report = db[parsed.pathname + '/' + days + '/' + (params.get('project_id') || '')];
        return report ? jsonRes(report) : jsonRes({ error: 'No demo sample for this window' }, 404);
      }
      if (pathWithQuery.endsWith('/raw') && typeof db[pathWithQuery] === 'string') return new Response(db[pathWithQuery]);
      if (pathWithQuery in db) return jsonRes(deepClone(db[pathWithQuery]));
      if (parsed.pathname === '/api/tasks/ended' && ['q', 'from', 'to'].some(key => parsed.searchParams.has(key))) {
        const scope = new URLSearchParams(parsed.searchParams);
        const words = (scope.get('q') || '').trim().toLowerCase();
        const from = Date.parse(scope.get('from'));
        const to = Date.parse(scope.get('to'));
        scope.delete('from');
        scope.delete('to');
        scope.delete('q');
        const page = db[parsed.pathname + '?' + scope];
        if (!page || page.next) return jsonRes({ error: 'History unavailable for this offline filter' }, 404);
        const works = page.works.filter(task => {
          const time = Date.parse(task.summary?.ended_at || task.updated_at);
          return !(time < from || time >= to) && (task.title.toLowerCase().includes(words) || task.id.toLowerCase() === words);
        });
        const parents = new Map(page.children.map(task => [task.id, task.parent_id]));
        const matched = new Set(works.map(task => task.id));
        const children = page.children.filter(task => {
          let parent = task.parent_id;
          while (parent && !matched.has(parent)) parent = parents.get(parent);
          return Boolean(parent);
        });
        return jsonRes({ works, children, total: works.length, next: null });
      }
      if ((parsed.pathname === '/api/tasks/ended' && parsed.search) || parsed.pathname.endsWith('/conversation') || parsed.pathname.endsWith('/file-catalog')
          || parsed.pathname.endsWith('/report') || parsed.pathname.endsWith('/trajectory') || parsed.pathname.endsWith('/process')
          || (parsed.pathname.endsWith('/page') && parsed.searchParams.has('commit'))) {
        return jsonRes({ error: 'This view is unavailable in the offline demo' }, 404);
      }

      return unsupported();
    }
    return unsupported();
  };

  // Non-intrusive Demo badge & reset button (only when opened standalone, not inside iframe)
  if (window.self === window.top) {
    const mountBar = () => {
      const styles = document.createElement('style');
      styles.textContent = ':root{--demo-strip:36px}[data-slot="v1-sidebar"] [data-v1-tree-toggle]{min-width:24px;min-height:24px}#root [data-slot="v1-shell"]{height:calc(100% - var(--demo-strip))}.demo-strip{box-sizing:border-box;position:fixed;inset:auto 0 0;z-index:10;height:var(--demo-strip);display:flex;align-items:center;justify-content:flex-end;gap:1rem;padding:0 1rem;border-top:1px solid var(--border-section);background:var(--surface-subtle);color:var(--fg-secondary);font:12px/1.35 system-ui,sans-serif}body:has(.v1-fit-header) .demo-strip{bottom:env(safe-area-inset-bottom)}.demo-strip span{margin-right:auto}.demo-strip a,.demo-strip button{color:var(--accent);font:inherit;display:inline-flex;align-items:center;min-height:100%;text-decoration:underline;text-underline-offset:3px;cursor:pointer}.demo-strip :focus-visible{outline:2px solid var(--accent);outline-offset:-2px}@media(max-width:600px){:root{--demo-strip:44px}.demo-strip{gap:.85rem;padding-inline:.7rem}}';
      document.head.appendChild(styles);
      const bar = document.createElement('nav');
      bar.className = 'demo-strip';
      bar.setAttribute('aria-label', english ? 'Demo controls' : '演示控制');
      const status = document.createElement('span');
      status.textContent = english ? 'Offline demo · sample data' : '离线演示 · 示例数据';
      const back = document.createElement('a');
      back.textContent = english ? 'Back to Tycho' : '返回官网';
      back.href = english ? '../en/' : '../zh/';
      const reset = document.createElement('button');
      reset.id = 'tycho-demo-reset';
      reset.textContent = english ? 'Reset' : '重置';
      bar.append(status, back, reset);
      document.body.appendChild(bar);
      document.getElementById('tycho-demo-reset')?.addEventListener('click', () => {
        db = deepClone(INITIAL.seedMap);
        emitSSE('changed', { at: Date.now() });
        window.location.reload();
      });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountBar, { once: true });
    else mountBar();
  }
}
`;
}
