// ChangeViewer UI: vanilla JS, no build step. Served from the binary.
(() => {
'use strict';
const TOKEN = document.querySelector('meta[name="cv-token"]').content;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ i18n
const T = {
  en: {
    openFolder: 'Open folder', rescan: 'Rescan', tabOverview: 'Overview', tabFlow: 'Call flow', tabDeps: 'Dependencies',
    tabInventory: 'Classes & functions', tabChanges: 'Changes', tabHistory: 'History', tabRuntime: 'Runtime',
    welcomeTitle: 'See how any codebase is put together',
    welcomeSub: 'Pick a folder. Languages, build system, entry points, modules, imports and call flow are detected automatically. Nothing leaves this computer.',
    searchFunctions: 'Search functions…', direction: 'Direction', calls: 'calls →', calledBy: '← called by', both: 'both', depth: 'Depth',
    runtimeOverlay: 'runtime overlay', fit: 'Fit', autoLayout: 'Auto layout', dragResize: 'Drag to resize · double-click to reset', graphHint: 'drag nodes (Shift = multi-select) · drag a line to bend it · double-click a bend to remove · wheel = zoom', classes: 'Classes', functions: 'Functions', filter: 'Filter…', cancel: 'Cancel',
    up: 'Up', go: 'Go', openThis: 'Open this folder', open: 'Open', recent: 'Recent', pathPh: 'Paste a folder path, e.g. C:\\work\\my-app or ~/code/app',
    pickerHint: 'Any folder works. Git is optional (history and changes need a .git folder). Tip: you can also drag a folder onto changeviewer.exe.',
    scanning: 'Scanning', parsing: 'Parsing source files with tree-sitter…', files: 'files', lines: 'lines', modules: 'modules',
    entryPoints: 'Entry points', noEntries: 'No obvious entry point found. Showing the most connected functions instead.', topFns: 'Most connected functions',
    languages: 'Languages', buildSystems: 'Build systems (auto-detected)', noBuild: 'No build file found.', copy: 'Copy', copied: 'Copied',
    moduleLayout: 'Module / folder layout', module: 'Module', fns: 'functions', cls: 'classes', imports: 'Imports', importedBy: 'Imported by',
    external: 'External packages', calls2: 'calls', resolved: 'resolved call edges', unresolved: 'unresolved / external calls', ambiguous: 'ambiguous (skipped)',
    scanTime: 'Scan time', parser: 'Parser', limits: 'Static analysis: calls through dynamic dispatch, reflection, callbacks or generated code may be missing or guessed by name. Use the Runtime tab to confirm with real executions.',
    callers: 'Called by', callees: 'Calls', focus: 'Focus here', file: 'File', kind: 'Kind', klass: 'Class', line: 'Line', source: 'Source',
    notGit: 'This folder is not a Git repository, so there is no change list or history. Structure and flow still work.',
    clean: 'No uncommitted changes.', changedFns: 'Changed functions', selectFile: 'Select a file to see its diff.', selectCommit: 'Select a commit.',
    binary: 'Binary file', commits: 'commits', runtimeTitle: 'Runtime traces (optional)',
    runtimeIntro: 'Static call graphs miss dynamic calls. Run your program through ChangeViewer once and the calls that really happened are overlaid on the graph. Uses only official interpreter features (Python sys.monitoring / sys.setprofile, Node.js --cpu-prof); nothing is injected into other processes.',
    noTraces: 'No traces yet for this folder.', hotEdges: 'Observed calls', hotFns: 'Hot functions', count: 'count', showInFlow: 'Show in call flow',
    nodesShown: 'nodes shown', truncated: 'limited to', noSelection: 'Click a node to see its code.', dropHint: 'Folder not found or not readable.',
    entry: 'entry', methods: 'methods', bases: 'Bases', where: 'Where', open2: 'Open', nothing: 'Nothing here.',
    legendFlow: 'blue border = start · orange = changed · green = seen at runtime · dashed = name-based guess',
  },
  ko: {
    openFolder: '폴더 열기', rescan: '다시 분석', tabOverview: '개요', tabFlow: '호출 흐름', tabDeps: '의존 관계',
    tabInventory: '클래스·함수', tabChanges: '변경 사항', tabHistory: '이력', tabRuntime: '런타임',
    welcomeTitle: '어떤 코드베이스든 구조와 흐름을 한눈에',
    welcomeSub: '폴더만 고르면 언어, 빌드 시스템, 진입점, 모듈, import 관계, 호출 흐름을 자동으로 찾아요. 모든 처리는 이 컴퓨터 안에서만 해요.',
    searchFunctions: '함수 검색…', direction: '방향', calls: '호출 →', calledBy: '← 호출됨', both: '양쪽', depth: '깊이',
    runtimeOverlay: '런타임 겹쳐 보기', fit: '맞춤', autoLayout: '자동 배치', dragResize: '드래그해서 크기 조절 · 더블클릭하면 원래대로', graphHint: '노드 드래그(Shift = 여러 개 선택) · 선을 드래그해 꺾기 · 꺾은 점 더블클릭 = 삭제 · 휠 = 확대/축소', classes: '클래스', functions: '함수', filter: '필터…', cancel: '닫기',
    up: '위로', go: '이동', openThis: '이 폴더 열기', open: '열기', recent: '최근', pathPh: '폴더 경로를 붙여 넣으세요. 예: C:\\work\\my-app',
    pickerHint: '어떤 폴더든 열 수 있어요. 변경 사항·이력은 .git 폴더가 있을 때만 보여요. changeviewer.exe 위에 폴더를 끌어다 놓아도 돼요.',
    scanning: '분석 중', parsing: 'tree-sitter로 소스를 읽는 중…', files: '파일', lines: '줄', modules: '모듈',
    entryPoints: '진입점', noEntries: '뚜렷한 진입점을 찾지 못해서 연결이 많은 함수를 대신 보여 줘요.', topFns: '연결이 많은 함수',
    languages: '언어', buildSystems: '빌드 시스템 (자동 감지)', noBuild: '빌드 파일이 없어요.', copy: '복사', copied: '복사했어요',
    moduleLayout: '모듈 / 폴더 구성', module: '모듈', fns: '함수', cls: '클래스', imports: 'import', importedBy: '이 파일을 import',
    external: '외부 패키지', calls2: '호출', resolved: '연결된 호출', unresolved: '외부·미해결 호출', ambiguous: '모호해서 제외',
    scanTime: '분석 시간', parser: '파서', limits: '정적 분석 한계: 동적 디스패치, 리플렉션, 콜백, 생성 코드를 통한 호출은 빠지거나 이름으로 추정될 수 있어요. 런타임 탭에서 실제 실행으로 확인할 수 있어요.',
    callers: '호출하는 곳', callees: '호출하는 대상', focus: '여기서 시작', file: '파일', kind: '종류', klass: '클래스', line: '줄', source: '소스',
    notGit: 'Git 저장소가 아니라서 변경 사항과 이력은 없어요. 구조와 흐름은 그대로 볼 수 있어요.',
    clean: '커밋하지 않은 변경이 없어요.', changedFns: '바뀐 함수', selectFile: '파일을 고르면 diff를 보여 줘요.', selectCommit: '커밋을 골라 주세요.',
    binary: '바이너리 파일', commits: '커밋', runtimeTitle: '런타임 추적 (선택)',
    runtimeIntro: '정적 호출 그래프는 동적 호출을 놓칠 수 있어요. 프로그램을 ChangeViewer로 한 번 실행하면 실제로 일어난 호출이 그래프에 겹쳐 보여요. 인터프리터 공식 기능(Python sys.monitoring/sys.setprofile, Node.js --cpu-prof)만 쓰고, 다른 프로세스에 주입하지 않아요.',
    noTraces: '이 폴더의 추적 기록이 아직 없어요.', hotEdges: '관측된 호출', hotFns: '많이 실행된 함수', count: '횟수', showInFlow: '호출 흐름에서 보기',
    nodesShown: '개 노드', truncated: '최대', noSelection: '노드를 누르면 코드를 보여 줘요.', dropHint: '폴더를 찾을 수 없거나 읽을 수 없어요.',
    entry: '진입점', methods: '메서드', bases: '상위 타입', where: '위치', open2: '열기', nothing: '항목이 없어요.',
    legendFlow: '파란 테두리 = 시작점 · 주황 = 변경됨 · 초록 = 실행 중 관측 · 점선 = 이름 기반 추정',
  },
};
let LANG = localStorage.getItem('cv.lang') || ((navigator.language || '').toLowerCase().startsWith('ko') ? 'ko' : 'en');
const t = (k) => (T[LANG] && T[LANG][k]) || T.en[k] || k;
function applyI18n() {
  document.documentElement.lang = LANG;
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-ph]')) el.placeholder = t(el.dataset.i18nPh);
  $('langBtn').textContent = LANG === 'ko' ? 'English' : '한국어';
}

// ------------------------------------------------------------------ api
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'X-CV-Token': TOKEN, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
function toast(msg) { const el = $('toast'); el.textContent = msg; el.classList.add('show'); clearTimeout(toast.h); toast.h = setTimeout(() => el.classList.remove('show'), 2200); }
function copy(text) { navigator.clipboard?.writeText(text).then(() => toast(t('copied')), () => {}); }

// ------------------------------------------------------------------ state
const S = { model: null, tab: 'overview', git: null, trace: null, flowRoot: null, sel: null, inv: 'classes', callees: null, callers: null, changed: new Set(), modColor: [], layouts: {} };

const HL = { py: 'python', pyw: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript', java: 'java', go: 'go', rs: 'rust', c: 'c', h: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', cs: 'csharp', json: 'json', md: 'markdown', toml: 'ini', yml: 'yaml', yaml: 'yaml', html: 'xml', css: 'css', sh: 'bash' };
const hlLang = (p) => { const e = (p.split('.').pop() || '').toLowerCase(); const l = HL[e]; return l && window.hljs && hljs.getLanguage(l) ? l : null; };
function hlLine(text, lang) { if (!lang) return esc(text); try { return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value; } catch { return esc(text); } }
const PALETTE = ['#38bdf8', '#a78bfa', '#34d399', '#f472b6', '#fbbf24', '#60a5fa', '#f87171', '#2dd4bf', '#c084fc', '#facc15', '#4ade80', '#fb923c'];
const LANG_COLOR = { Python: '#3572A5', JavaScript: '#f1e05a', TypeScript: '#3178c6', Java: '#b07219', Go: '#00ADD8', Rust: '#dea584', C: '#888888', 'C++': '#f34b7d', 'C#': '#178600' };

// ------------------------------------------------------------------ folder picker
function makePicker(host, onOpened) {
  host.innerHTML = `
    <div class="row"><button type="button" class="up">${esc(t('up'))}</button><input class="path mono" type="text" spellcheck="false" placeholder="${esc(t('pathPh'))}"><button type="button" class="go">${esc(t('go'))}</button><button type="button" class="primary openit">${esc(t('openThis'))}</button></div>
    <div class="roots"></div>
    <div class="folders"></div>
    <div class="err"></div>
    <div class="recent"></div>
    <div class="hint">${esc(t('pickerHint'))}</div>`;
  const q = (s) => host.querySelector(s);
  let cur = '';
  async function nav(path) {
    q('.err').textContent = '';
    let d;
    try { d = await api('/api/ls?path=' + encodeURIComponent(path || '')); } catch (e) { q('.err').textContent = e.message; return; }
    if (d.error) q('.err').textContent = t('dropHint');
    cur = d.path || '';
    q('.path').value = cur;
    q('.openit').disabled = !cur;
    q('.up').disabled = !d.parent && !cur;
    q('.up').onclick = () => nav(d.parent || '');
    q('.folders').innerHTML = (d.entries || []).map((e, i) => `<div class="folder" data-i="${i}"><span>${e.repo ? '📦' : '📁'}</span><span class="name">${esc(e.name)}</span>${e.repo ? '<span class="badge git">git</span>' : ''}<button type="button" class="o" data-i="${i}">${esc(t('open'))}</button></div>`).join('')
      || `<div class="empty-note">${esc(t('nothing'))}</div>`;
    for (const row of q('.folders').querySelectorAll('.folder')) {
      const e = d.entries[+row.dataset.i];
      row.ondblclick = () => nav(e.path);
      row.onclick = (ev) => { if (ev.target.classList.contains('o')) openPath(e.path); else nav(e.path); };
    }
  }
  async function openPath(p) {
    q('.err').textContent = '';
    try { await openFolder(p); onOpened && onOpened(); } catch (e) { q('.err').textContent = e.message; }
  }
  q('.go').onclick = () => nav(q('.path').value.trim());
  q('.path').onkeydown = (e) => { if (e.key === 'Enter') nav(q('.path').value.trim()); };
  q('.openit').onclick = () => openPath(q('.path').value.trim() || cur);
  api('/api/ls?path=').then((d) => {
    q('.roots').innerHTML = (d.entries || []).map((e, i) => `<button type="button" data-i="${i}">${esc(e.name)}</button>`).join('');
    for (const b of q('.roots').querySelectorAll('button')) b.onclick = () => nav(d.entries[+b.dataset.i].path);
  }).catch(() => {});
  api('/api/state').then((st) => {
    const r = st.recent || [];
    if (r.length) {
      q('.recent').innerHTML = `<div class="section-title">${esc(t('recent'))}</div>` + r.map((p, i) => `<div class="item" data-i="${i}"><span>🕘</span><span class="grow mono">${esc(p)}</span></div>`).join('');
      for (const it of q('.recent').querySelectorAll('.item')) it.onclick = () => openPath(r[+it.dataset.i]);
    }
  }).catch(() => {});
  nav('');
  return { nav, openPath, input: q('.path'), host };
}

async function openFolder(path) {
  await api('/api/open', { method: 'POST', body: JSON.stringify({ path }) });
  if ($('pickerDialog').open) $('pickerDialog').close();
  await waitScan();
}

async function waitScan() {
  show('loading');
  $('loadingText').textContent = t('parsing');
  for (;;) {
    const st = await api('/api/state');
    if (st.root) $('repoName').textContent = st.root;
    if (!st.scanning) break;
    await sleep(250);
  }
  await loadModel();
}

// ------------------------------------------------------------------ views
function show(id) {
  for (const v of document.querySelectorAll('#main > .view')) v.hidden = v.id !== id;
  const tabs = id.startsWith('tab-');
  $('tabs').hidden = !tabs;
  document.body.classList.toggle('no-tabs', !tabs);
  $('rescanBtn').hidden = !tabs;
}

function setTab(tab) {
  S.tab = tab;
  for (const b of $('tabs').querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === tab);
  show('tab-' + tab);
  ({ overview: renderOverview, flow: renderFlow, deps: renderDeps, inventory: renderInventory, changes: renderChanges, history: renderHistory, runtime: renderRuntime })[tab]();
}

async function loadModel() {
  const m = await api('/api/model');
  S.model = m;
  S.callees = new Map(); S.callers = new Map();
  for (const c of m.calls) {
    if (!S.callees.has(c.from)) S.callees.set(c.from, []);
    if (!S.callers.has(c.to)) S.callers.set(c.to, []);
    S.callees.get(c.from).push(c); S.callers.get(c.to).push(c);
  }
  S.modColor = m.modules.map((_, i) => PALETTE[i % PALETTE.length]);
  S.flowRoot = null; S.sel = null; S.trace = null; S.git = null; S.changed = new Set();
  $('repoName').textContent = m.name;
  $('repoName').title = m.root;
  try { S.layouts = (await api('/api/layout')).layouts || {}; } catch { S.layouts = {}; }
  $('flowSvg')._st = null; $('depsSvg')._st = null; $('flowSvg')._viewKey = null; $('depsSvg')._viewKey = null;
  try { S.git = await api('/api/git/status'); S.changed = new Set(S.git.changed_funcs || []); } catch { S.git = { available: false }; }
  renderBadges();
  setTab('overview');
}

function renderBadges() {
  const m = S.model;
  $('badges').innerHTML = m.languages.slice(0, 5).map(([l]) => `<span class="badge">${esc(l)}</span>`).join('')
    + m.build.slice(0, 3).map((b) => `<span class="badge build" title="build">⚙ ${esc(b.tool)}</span>`).join('')
    + (S.git && S.git.available ? `<span class="badge git">⎇ ${esc(S.git.branch)}</span>` : '');
}

const fnLabel = (i) => { const f = S.model.funcs[i]; return f.kind === 'module' ? `${S.model.files[f.file].path.split('/').pop()} (module)` : f.qual; };
const fnWhere = (i) => { const f = S.model.funcs[i]; return `${S.model.files[f.file].path}:${f.line}`; };
const fnKey = (i) => { const f = S.model.funcs[i]; return S.model.files[f.file].path + '#' + f.qual; };
const degree = (i) => (S.callees.get(i)?.length || 0) + (S.callers.get(i)?.length || 0);

function topFunctions(n) {
  const m = S.model;
  return m.funcs.map((f, i) => i).filter((i) => degree(i) > 0).sort((a, b) => degree(b) - degree(a)).slice(0, n);
}

// ------------------------------------------------------------------ overview
function renderOverview() {
  const m = S.model, st = m.stats;
  const total = m.languages.reduce((a, [, n]) => a + n, 0) || 1;
  const cards = [[st.files, t('files')], [st.lines.toLocaleString(), t('lines')], [m.modules.length, t('modules')], [st.classes, t('classes')], [st.functions, t('functions')], [st.file_edges, t('imports')], [st.calls, t('resolved')], [m.entries.length, t('entryPoints')]];
  const entries = m.entries.length ? m.entries.map((e) => `<div class="item" data-f="${e.func}"><span>▶</span><span class="grow"><b>${esc(fnLabel(e.func))}</b><div class="sub">${esc(fnWhere(e.func))} · ${esc(e.reason)}</div></span></div>`).join('')
    : `<div class="note">${esc(t('noEntries'))}</div>` + topFunctions(8).map((i) => `<div class="item" data-f="${i}"><span>◆</span><span class="grow"><b>${esc(fnLabel(i))}</b><div class="sub">${esc(fnWhere(i))} · ${degree(i)} ${esc(t('calls2'))}</div></span></div>`).join('');
  const builds = m.build.length ? m.build.map((b) => `<div><b>${esc(b.tool)}</b> <span class="dim mono">${esc(b.file)}</span>${b.commands.map((c) => `<div class="cmd"><code>${esc(c)}</code><button type="button" data-copy="${esc(c)}">${esc(t('copy'))}</button></div>`).join('')}</div>`).join('') : `<div class="dim">${esc(t('noBuild'))}</div>`;
  const mods = [...m.modules.keys()].sort((a, b) => m.modules[b].lines - m.modules[a].lines);
  $('tab-overview').innerHTML = `<div class="page">
    <h2 class="title">${esc(m.name)}</h2><div class="dim mono" style="margin-bottom:12px">${esc(m.root)}</div>
    <div class="cards">${cards.map(([n, l]) => `<div class="card"><div class="num">${esc(n)}</div><div class="lbl">${esc(l)}</div></div>`).join('')}</div>
    <div class="grid2">
      <div class="box"><h3>${esc(t('languages'))}</h3>
        <div class="bar">${m.languages.map(([l, n]) => `<span style="width:${(100 * n / total).toFixed(2)}%;background:${LANG_COLOR[l] || '#64748b'}"></span>`).join('')}</div>
        <div class="legend-row">${m.languages.map(([l, n]) => `<span><span class="dot" style="background:${LANG_COLOR[l] || '#64748b'}"></span>${esc(l)} ${n}</span>`).join('')}</div>
        <h3 style="margin-top:14px">${esc(t('buildSystems'))}</h3>${builds}
      </div>
      <div class="box"><h3>${esc(t('entryPoints'))}</h3><div class="list" id="ovEntries">${entries}</div></div>
    </div>
    <div class="grid2">
      <div class="box"><h3>${esc(t('moduleLayout'))}</h3>
        <table class="t"><tr><th>${esc(t('module'))}</th><th>${esc(t('files'))}</th><th>${esc(t('lines'))}</th><th>${esc(t('cls'))}</th><th>${esc(t('fns'))}</th><th>${esc(t('languages'))}</th></tr>
        ${mods.slice(0, 40).map((i) => { const d = m.modules[i]; return `<tr class="click" data-m="${i}"><td><span class="dot" style="background:${S.modColor[i]}"></span>${esc(d.name)}</td><td>${d.files}</td><td>${d.lines}</td><td>${d.classes}</td><td>${d.funcs}</td><td class="dim">${esc(Object.keys(d.langs).join(', '))}</td></tr>`; }).join('')}</table>
      </div>
      <div class="box"><h3>${esc(t('external'))}</h3><div class="chips">${m.externals.map(([n, c]) => `<span class="chip blue" title="${c}">${esc(n)}</span>`).join('') || `<span class="dim">—</span>`}</div>
        <div class="kv" style="margin-top:12px">
          <div>${esc(t('calls2'))}</div><div>${st.calls} ${esc(t('resolved'))} · ${st.unresolved_calls} ${esc(t('unresolved'))} · ${st.ambiguous_calls} ${esc(t('ambiguous'))}</div>
          <div>${esc(t('scanTime'))}</div><div>${st.scan_ms} ms (parse ${st.parse_ms} ms)${m.truncated ? ' · truncated' : ''}</div>
          <div>${esc(t('parser'))}</div><div>tree-sitter (built-in)</div>
        </div>
        <div class="note">${esc(t('limits'))}</div>
      </div>
    </div></div>`;
  for (const it of $('tab-overview').querySelectorAll('[data-f]')) it.onclick = () => { S.flowRoot = +it.dataset.f; setTab('flow'); };
  for (const b of $('tab-overview').querySelectorAll('[data-copy]')) b.onclick = () => copy(b.dataset.copy);
  for (const r of $('tab-overview').querySelectorAll('[data-m]')) r.onclick = () => { S.depSel = +r.dataset.m; setTab('deps'); };
}

// ------------------------------------------------------------------ graph rendering (layered, left -> right)
function layered(nodes, edges, layerOf) {
  // nodes: [{id,...}], layerOf: Map id->layer. Orders each layer by barycenter.
  const layers = new Map();
  for (const n of nodes) { const l = layerOf.get(n.id); if (!layers.has(l)) layers.set(l, []); layers.get(l).push(n); }
  const keys = [...layers.keys()].sort((a, b) => a - b);
  const pos = new Map();
  keys.forEach((k) => layers.get(k).forEach((n, i) => pos.set(n.id, i)));
  const nb = new Map();
  for (const e of edges) { if (!nb.has(e.to)) nb.set(e.to, []); if (!nb.has(e.from)) nb.set(e.from, []); nb.get(e.to).push(e.from); nb.get(e.from).push(e.to); }
  for (let pass = 0; pass < 4; pass++) {
    for (const k of (pass % 2 ? [...keys].reverse() : keys)) {
      const arr = layers.get(k);
      const bc = (n) => { const ns = (nb.get(n.id) || []).filter((x) => layerOf.get(x) !== k && pos.has(x)); return ns.length ? ns.reduce((a, x) => a + pos.get(x), 0) / ns.length : pos.get(n.id); };
      arr.sort((a, b) => bc(a) - bc(b));
      arr.forEach((n, i) => pos.set(n.id, i));
    }
  }
  const W = 230, H = 52, GX = 90, GY = 16;
  const maxLen = Math.max(...keys.map((k) => layers.get(k).length));
  const xy = new Map();
  keys.forEach((k, ci) => {
    const arr = layers.get(k);
    const off = (maxLen - arr.length) * (H + GY) / 2;
    arr.forEach((n, i) => xy.set(n.id, { x: ci * (W + GX), y: off + i * (H + GY), w: W, h: H }));
  });
  return { xy, width: keys.length * (W + GX), height: maxLen * (H + GY) };
}

// Interactive graph: drag nodes (multi-select with Shift/Ctrl or Shift+drag box), drag a line to bend it
// (adds a waypoint), drag waypoints, double-click a waypoint to remove it, wheel = zoom, drag background = pan.
// Positions are saved per repository in the app data folder (never inside the repository).
function saveLayouts() {
  clearTimeout(saveLayouts.h);
  saveLayouts.h = setTimeout(() => {
    const keys = Object.keys(S.layouts);
    if (keys.length > 300) for (const k of keys.sort((a, b) => (S.layouts[a].t || 0) - (S.layouts[b].t || 0)).slice(0, keys.length - 300)) delete S.layouts[k];
    api('/api/layout', { method: 'POST', body: JSON.stringify({ layouts: S.layouts }) }).catch((e) => toast(e.message));
  }, 400);
}
function resetLayout(svg, redraw) {
  if (svg._viewKey && S.layouts[svg._viewKey]) { delete S.layouts[svg._viewKey]; saveLayouts(); }
  svg._st = null; svg._sel = null; svg._esel = null;
  redraw();
}

function drawGraph(svg, nodes, edges, xy, opts) {
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs, parent) => { const x = document.createElementNS(NS, tag); for (const k in attrs) x.setAttribute(k, attrs[k]); if (parent) parent.appendChild(x); return x; };
  const keyOf = opts.keyOf || String;
  const view = opts.view || svg.id;
  const sameView = svg._viewKey === view;
  svg._viewKey = view;
  svg.innerHTML = '';
  const defs = el('defs', {}, svg);
  defs.innerHTML = `<marker id="arr-${svg.id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#5b6b8c"/></marker>`
    + `<marker id="arrh-${svg.id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#60a5fa"/></marker>`;
  const g = el('g', {}, svg);
  const eg = el('g', {}, g), ngp = el('g', {}, g), hg = el('g', {}, g);
  const band = el('rect', { class: 'band', visibility: 'hidden' }, g);

  // saved layout for this view
  const lay = S.layouts[view] || { n: {}, e: {} };
  for (const n of nodes) { const p = lay.n[keyOf(n.id)]; const r = xy.get(n.id); if (p && r) { r.x = p[0]; r.y = p[1]; } }
  const ekey = (e) => keyOf(e.from) + '>' + keyOf(e.to);
  const wps = new Map();
  for (const e of edges) { const w = lay.e[ekey(e)]; if (w) wps.set(ekey(e), w.map((p) => [p[0], p[1]])); }
  const persist = (ids, ekeys) => {
    const L = S.layouts[view] || (S.layouts[view] = { n: {}, e: {} });
    for (const id of ids || []) { const r = xy.get(id); if (r) L.n[keyOf(id)] = [Math.round(r.x), Math.round(r.y)]; }
    for (const k of ekeys || []) { const w = wps.get(k); if (w && w.length) L.e[k] = w.map((p) => [Math.round(p[0]), Math.round(p[1])]); else delete L.e[k]; }
    L.t = Date.now();
    saveLayouts();
  };

  const sel = svg._sel && sameView ? svg._sel : new Set(opts.selected != null && xy.has(opts.selected) ? [opts.selected] : []);
  svg._sel = sel;
  let esel = sameView ? svg._esel : null;

  // ---- edges
  const E = [];
  const route = (o) => {
    const a = xy.get(o.e.from), b = xy.get(o.e.to);
    const pts = wps.get(o.key);
    let d, lx, ly;
    if (pts && pts.length) {
      const f = pts[0], l = pts[pts.length - 1];
      const sx = f[0] >= a.x + a.w / 2 ? a.x + a.w : a.x, sy = a.y + a.h / 2;
      const tx = l[0] <= b.x + b.w / 2 ? b.x : b.x + b.w, ty = b.y + b.h / 2;
      d = `M${sx},${sy} ` + pts.map((p) => `L${p[0]},${p[1]}`).join(' ') + ` L${tx},${ty}`;
      const mid = pts[Math.floor((pts.length - 1) / 2)]; lx = mid[0] + 4; ly = mid[1] - 6;
    } else {
      let x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x, y2 = b.y + b.h / 2;
      if (x2 > x1) { const mx = (x1 + x2) / 2; d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`; }
      else if (b.x > a.x + a.w || a.x > b.x + b.w) { x1 = a.x; x2 = b.x + b.w; const mx = (x1 + x2) / 2; d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`; }
      else { x2 = b.x + b.w / 2; y2 = b.y; x1 = a.x + a.w / 2; y1 = a.y + a.h; if (y2 < y1) { y1 = a.y; y2 = b.y + b.h; } const dy = Math.max(40, Math.abs(y2 - y1) / 2) * (y2 >= y1 ? 1 : -1); d = `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`; }
      lx = (x1 + x2) / 2; ly = (y1 + y2) / 2 - 4;
    }
    o.path.setAttribute('d', d); o.hit.setAttribute('d', d);
    if (o.label) { o.label.setAttribute('x', lx); o.label.setAttribute('y', ly); }
  };
  for (const e of edges) {
    if (!xy.get(e.from) || !xy.get(e.to)) continue;
    const o = { e, key: ekey(e) };
    o.path = el('path', { class: 'edge ' + (e.cls || ''), 'marker-end': `url(#arr-${svg.id})` }, eg);
    if (e.width) o.path.style.strokeWidth = e.width;
    o.hit = el('path', { class: 'ehit' }, eg);
    o.hit._edge = o;
    if (e.label) { o.label = el('text', { class: 'elabel' }, eg); o.label.textContent = e.label; }
    route(o);
    E.push(o);
  }
  // ---- nodes
  const N = new Map();
  for (const n of nodes) {
    const r = xy.get(n.id);
    if (!r) continue;
    const ng = el('g', { class: 'node ' + (n.cls || ''), transform: `translate(${r.x},${r.y})` }, ngp);
    ng.innerHTML = `<rect width="${r.w}" height="${r.h}"></rect><rect width="5" height="${r.h}" style="fill:${n.color || '#334155'};stroke:none" rx="2"></rect>`
      + `<text x="14" y="21">${esc(trunc(n.label, 30))}</text><text class="sub" x="14" y="39">${esc(trunc(n.sub || '', 36))}</text>`
      + (n.badge ? `<text x="${r.w - 8}" y="21" text-anchor="end" style="fill:#34d399;font-size:11px">${esc(n.badge)}</text>` : '');
    ng._id = n.id;
    N.set(n.id, ng);
  }

  // ---- highlight selection, show waypoint handles
  const paint = () => {
    const nb = new Set();
    for (const o of E) {
      const on = sel.has(o.e.from) || sel.has(o.e.to);
      o.path.classList.toggle('hl', on || o.key === esel);
      o.path.setAttribute('marker-end', `url(#${on || o.key === esel ? 'arrh' : 'arr'}-${svg.id})`);
      if (on) { nb.add(o.e.from); nb.add(o.e.to); }
    }
    for (const [id, ng] of N) { ng.classList.toggle('sel', sel.has(id)); ng.classList.toggle('nhl', nb.has(id)); }
    svg.classList.toggle('focus', sel.size > 0 || !!esel);
    hg.innerHTML = '';
    for (const o of E) {
      if (o.key !== esel && !(wps.get(o.key) && (sel.has(o.e.from) || sel.has(o.e.to)))) continue;
      (wps.get(o.key) || []).forEach((p, i) => { const c = el('circle', { class: 'handle', cx: p[0], cy: p[1], r: 5.5 / Math.sqrt(st.k) + 1.5 }, hg); c._wp = { o, i }; });
    }
  };
  const reroute = (ids) => { for (const o of E) if (ids.has(o.e.from) || ids.has(o.e.to)) route(o); };

  // ---- pan & zoom (view kept while the same graph is re-rendered)
  const st = (sameView && svg._st) || { k: 1, x: 20, y: 20, fresh: true };
  svg._st = st;
  const apply = () => g.setAttribute('transform', `translate(${st.x},${st.y}) scale(${st.k})`);
  const bounds = () => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [id] of N) { const r = xy.get(id); x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); }
    for (const w of wps.values()) for (const p of w) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
    return isFinite(x0) ? { x0, y0, w: x1 - x0, h: y1 - y0 } : { x0: 0, y0: 0, w: 100, h: 100 };
  };
  const fit = () => {
    const w = svg.clientWidth || 800, h = svg.clientHeight || 600, b = bounds();
    const k = Math.min(1.25, Math.max(0.15, Math.min((w - 40) / Math.max(1, b.w), (h - 40) / Math.max(1, b.h))));
    st.k = k; st.x = (w - b.w * k) / 2 - b.x0 * k; st.y = Math.max(20, (h - b.h * k) / 2) - b.y0 * k; st.fresh = false; apply(); paint();
  };
  const toG = (ev) => { const r = svg.getBoundingClientRect(); return [(ev.clientX - r.left - st.x) / st.k, (ev.clientY - r.top - st.y) / st.k]; };
  svg.onwheel = (ev) => {
    ev.preventDefault();
    const r = svg.getBoundingClientRect(), mx = ev.clientX - r.left, my = ev.clientY - r.top;
    const k2 = Math.min(3, Math.max(0.1, st.k * (ev.deltaY < 0 ? 1.12 : 1 / 1.12)));
    st.x = mx - (mx - st.x) * (k2 / st.k); st.y = my - (my - st.y) * (k2 / st.k); st.k = k2; apply();
  };

  // ---- pointer interaction
  let act = null;
  const nearestSegment = (o, p) => {
    const a = xy.get(o.e.from), b = xy.get(o.e.to);
    const chain = [[a.x + a.w / 2, a.y + a.h / 2], ...(wps.get(o.key) || []), [b.x + b.w / 2, b.y + b.h / 2]];
    let best = 0, bd = Infinity;
    for (let i = 0; i < chain.length - 1; i++) {
      const [x1, y1] = chain[i], [x2, y2] = chain[i + 1], dx = x2 - x1, dy = y2 - y1;
      const tt = Math.max(0, Math.min(1, ((p[0] - x1) * dx + (p[1] - y1) * dy) / (dx * dx + dy * dy || 1)));
      const d = Math.hypot(p[0] - (x1 + tt * dx), p[1] - (y1 + tt * dy));
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  };
  svg.onpointerdown = (ev) => {
    if (ev.button !== 0) return;
    const p = toG(ev), multi = ev.shiftKey || ev.ctrlKey || ev.metaKey;
    const t = ev.target;
    const nodeEl = t.closest && t.closest('.node');
    if (t._wp) { act = { kind: 'wp', o: t._wp.o, i: t._wp.i, p0: p, moved: false }; }
    else if (nodeEl) {
      const id = nodeEl._id;
      if (multi) { if (sel.has(id)) sel.delete(id); else sel.add(id); }
      else if (!sel.has(id)) { sel.clear(); sel.add(id); }
      esel = null; svg._esel = null;
      const start = new Map([...sel].map((i) => [i, { x: xy.get(i).x, y: xy.get(i).y }]));
      act = { kind: 'node', id, multi, start, p0: p, moved: false };
      paint();
    } else if (t._edge) {
      const o = t._edge, i = nearestSegment(o, p);
      const w = wps.get(o.key) || []; w.splice(i, 0, [p[0], p[1]]); wps.set(o.key, w);
      esel = o.key; svg._esel = esel;
      act = { kind: 'wp', o, i, p0: p, moved: false, fresh: true };
      paint();
    } else if (ev.shiftKey) {
      act = { kind: 'band', p0: p, base: new Set(sel) };
      band.setAttribute('visibility', 'visible');
    } else {
      act = { kind: 'pan', x: ev.clientX - st.x, y: ev.clientY - st.y, cx: ev.clientX, cy: ev.clientY, moved: false };
    }
    try { svg.setPointerCapture(ev.pointerId); } catch {}
    ev.preventDefault();
  };
  svg.onpointermove = (ev) => {
    if (!act) return;
    if (act.kind === 'pan') { if (Math.abs(ev.clientX - act.cx) + Math.abs(ev.clientY - act.cy) > 3) act.moved = true; st.x = ev.clientX - act.x; st.y = ev.clientY - act.y; apply(); return; }
    const p = toG(ev), dx = p[0] - act.p0[0], dy = p[1] - act.p0[1];
    if (!act.moved && Math.hypot(dx, dy) * st.k < 3) return;
    act.moved = true;
    if (act.kind === 'node') {
      for (const [i, s] of act.start) { const r = xy.get(i); r.x = s.x + dx; r.y = s.y + dy; N.get(i).setAttribute('transform', `translate(${r.x},${r.y})`); }
      reroute(new Set(act.start.keys()));
      paint();
    } else if (act.kind === 'wp') {
      wps.get(act.o.key)[act.i] = [p[0], p[1]]; route(act.o); paint();
    } else if (act.kind === 'band') {
      const x = Math.min(p[0], act.p0[0]), y = Math.min(p[1], act.p0[1]), w = Math.abs(dx), h = Math.abs(dy);
      band.setAttribute('x', x); band.setAttribute('y', y); band.setAttribute('width', w); band.setAttribute('height', h);
      sel.clear(); for (const i of act.base) sel.add(i);
      for (const [id] of N) { const r = xy.get(id); if (r.x < x + w && r.x + r.w > x && r.y < y + h && r.y + r.h > y) sel.add(id); }
      paint();
    }
  };
  svg.onpointerup = svg.onpointercancel = () => {
    const a = act; act = null;
    if (!a) return;
    if (a.kind === 'node') {
      if (a.moved) persist([...a.start.keys()], []);
      else if (!a.multi) opts.onClick && opts.onClick(a.id);
    } else if (a.kind === 'wp') {
      if (!a.moved && a.fresh) { wps.get(a.o.key).splice(a.i, 1); route(a.o); paint(); }
      else if (a.moved) persist([], [a.o.key]);
    } else if (a.kind === 'band') band.setAttribute('visibility', 'hidden');
    else if (a.kind === 'pan' && !a.moved && (sel.size || esel)) { sel.clear(); esel = null; svg._esel = null; paint(); }
  };
  svg.ondblclick = (ev) => {
    const t = ev.target;
    if (t._wp) { const w = wps.get(t._wp.o.key); w.splice(t._wp.i, 1); route(t._wp.o); persist([], [t._wp.o.key]); paint(); }
  };
  svg.tabIndex = 0;
  svg.onkeydown = (ev) => { if (ev.key === 'Escape') { sel.clear(); esel = null; svg._esel = null; paint(); } };
  svg._fit = fit;
  svg._api = { sel, paint, xy, N, E, wps, persist, reroute, st, apply };
  apply(); paint();
  if (st.fresh) requestAnimationFrame(fit);
}
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// ------------------------------------------------------------------ resizable panes (drag a divider, double-click to reset)
const SPLITS = {
  'tab-flow': [270, 0, 380], 'tab-deps': [0, 400], 'tab-inventory': [0, 400], 'tab-changes': [340, 0], 'tab-history': [360, 280, 0],
};
function setupSplitters() {
  for (const [id, defs] of Object.entries(SPLITS)) {
    const sec = $(id);
    const panes = [...sec.children];
    const saved = JSON.parse(localStorage.getItem('cv.split.' + id) || 'null');
    const sizes = saved && saved.length === defs.length ? saved : defs.slice();
    panes.forEach((p, i) => { if (i > 0) { const gtr = document.createElement('div'); gtr.className = 'gutter'; gtr.dataset.i = i - 1; gtr.title = t('dragResize'); sec.insertBefore(gtr, p); } });
    const apply = () => { sec.style.gridTemplateColumns = sizes.map((s) => (s ? s + 'px' : 'minmax(200px,1fr)')).join(' 6px '); };
    apply();
    for (const gtr of sec.querySelectorAll(':scope > .gutter')) {
      const i = +gtr.dataset.i;
      const fixed = sizes[i] ? i : i + 1; // the pane that has a pixel size
      const sign = fixed === i ? 1 : -1;
      gtr.onpointerdown = (ev) => {
        ev.preventDefault(); try { gtr.setPointerCapture(ev.pointerId); } catch {} gtr.classList.add('on');
        const x0 = ev.clientX, s0 = sizes[fixed], max = sec.clientWidth - 260;
        gtr.onpointermove = (e2) => { sizes[fixed] = Math.round(Math.max(140, Math.min(max, s0 + sign * (e2.clientX - x0)))); apply(); };
        gtr.onpointerup = () => { gtr.onpointermove = null; gtr.classList.remove('on'); localStorage.setItem('cv.split.' + id, JSON.stringify(sizes)); for (const s of sec.querySelectorAll('svg.graph')) s._fit && s._st && s._st.fresh && s._fit(); };
      };
      gtr.ondblclick = () => { sizes.splice(0, sizes.length, ...defs); apply(); localStorage.removeItem('cv.split.' + id); };
    }
  }
}
// vertical divider inside a detail panel: info on top, source below
function vsplit(host, key) {
  const top = host.querySelector('.vtop'), gtr = host.querySelector('.vgutter');
  if (!top || !gtr) return;
  const def = 0; const saved = +localStorage.getItem('cv.vsplit.' + key) || def;
  if (saved) top.style.height = saved + 'px';
  gtr.title = t('dragResize');
  gtr.onpointerdown = (ev) => {
    ev.preventDefault(); try { gtr.setPointerCapture(ev.pointerId); } catch {} gtr.classList.add('on');
    const y0 = ev.clientY, h0 = top.getBoundingClientRect().height;
    gtr.onpointermove = (e2) => { top.style.height = Math.round(Math.max(60, Math.min(host.clientHeight - 80, h0 + e2.clientY - y0))) + 'px'; };
    gtr.onpointerup = () => { gtr.onpointermove = null; gtr.classList.remove('on'); localStorage.setItem('cv.vsplit.' + key, parseInt(top.style.height, 10)); };
  };
  gtr.ondblclick = () => { top.style.height = ''; localStorage.removeItem('cv.vsplit.' + key); };
}

// ------------------------------------------------------------------ call flow
function traceEdges() {
  if (!S.trace || !$('flowRuntime').checked) return null;
  const map = new Map();
  for (const e of S.trace.edges) if (e.from != null && e.to != null) map.set(e.from + '>' + e.to, (map.get(e.from + '>' + e.to) || 0) + e.count);
  return map;
}
function traceHits() {
  const m = new Map();
  if (S.trace && $('flowRuntime').checked) for (const f of S.trace.functions) if (f.func != null) m.set(f.func, (m.get(f.func) || 0) + f.count);
  return m;
}

function renderFlow() {
  const m = S.model;
  if (S.flowRoot == null) S.flowRoot = m.entries.length ? m.entries[0].func : (topFunctions(1)[0] ?? null);
  renderFlowList();
  drawFlow();
}

function renderFlowList() {
  const m = S.model;
  const q = $('flowSearch').value.trim().toLowerCase();
  let html = '';
  if (q) {
    const hits = [];
    for (let i = 0; i < m.funcs.length && hits.length < 80; i++) if (m.funcs[i].qual.toLowerCase().includes(q)) hits.push(i);
    html = hits.map((i) => item(i, `${degree(i)}`)).join('') || `<div class="dim">${esc(t('nothing'))}</div>`;
  } else {
    html = `<div class="section-title">${esc(t('entryPoints'))}</div>` + (m.entries.map((e) => item(e.func, '▶')).join('') || `<div class="dim" style="font-size:12px">—</div>`);
    if (S.changed.size) html += `<div class="section-title">${esc(t('changedFns'))}</div>` + [...S.changed].slice(0, 30).map((i) => item(i, '●')).join('');
    html += `<div class="section-title">${esc(t('topFns'))}</div>` + topFunctions(25).map((i) => item(i, `${degree(i)}`)).join('');
  }
  $('flowList').innerHTML = html;
  for (const it of $('flowList').querySelectorAll('[data-f]')) it.onclick = () => { S.flowRoot = +it.dataset.f; S.sel = S.flowRoot; drawFlow(); renderFlowList(); };
  function item(i, tag) { return `<div class="item ${i === S.flowRoot ? 'on' : ''}" data-f="${i}"><span class="dim" style="min-width:18px">${esc(tag)}</span><span class="grow">${esc(fnLabel(i))}<div class="sub">${esc(fnWhere(i))}</div></span></div>`; }
}

function drawFlow() {
  const m = S.model;
  const root = S.flowRoot;
  if (root == null) { $('flowSvg').innerHTML = ''; $('flowDetail').innerHTML = `<div class="empty-note">${esc(t('nothing'))}</div>`; return; }
  const depth = +$('flowDepth').value, dir = $('flowDir').value, MAX = 90;
  const layer = new Map([[root, 0]]);
  const nodes = [root], edges = [], seenE = new Set();
  const rt = traceEdges();
  const out = (i) => { const arr = (S.callees.get(i) || []).map((c) => ({ from: c.from, to: c.to, how: c.how })); if (rt) for (const k of rt.keys()) { const [a, b] = k.split('>').map(Number); if (a === i && !arr.some((x) => x.to === b)) arr.push({ from: a, to: b, how: 'dynamic' }); } return arr; };
  const inc = (i) => { const arr = (S.callers.get(i) || []).map((c) => ({ from: c.from, to: c.to, how: c.how })); if (rt) for (const k of rt.keys()) { const [a, b] = k.split('>').map(Number); if (b === i && !arr.some((x) => x.from === a)) arr.push({ from: a, to: b, how: 'dynamic' }); } return arr; };
  let truncated = false;
  const bfs = (sign, next) => {
    let frontier = [root];
    for (let d = 1; d <= depth && frontier.length; d++) {
      const nf = [];
      for (const n of frontier) {
        for (const e of next(n)) {
          const other = sign > 0 ? e.to : e.from;
          const key = e.from + '>' + e.to;
          if (!layer.has(other)) { if (nodes.length >= MAX) { truncated = true; continue; } layer.set(other, sign * d); nodes.push(other); nf.push(other); }
          if (!seenE.has(key)) { seenE.add(key); edges.push(e); }
        }
      }
      frontier = nf;
    }
  };
  if (dir !== 'in') bfs(1, out);
  if (dir !== 'out') bfs(-1, inc);
  const hits = traceHits();
  const nodeObjs = nodes.map((i) => {
    const f = m.funcs[i];
    const cls = [i === root ? 'root' : '', S.changed.has(i) ? 'changed' : '', hits.has(i) ? 'hot' : '', i === S.sel ? 'sel' : ''].join(' ');
    return { id: i, label: fnLabel(i), sub: fnWhere(i), color: S.modColor[m.files[f.file].module], cls, badge: hits.has(i) ? '×' + hits.get(i) : '' };
  });
  const edgeObjs = edges.filter((e) => layer.has(e.from) && layer.has(e.to)).map((e) => {
    const c = rt && rt.get(e.from + '>' + e.to);
    return { from: e.from, to: e.to, cls: e.how === 'dynamic' ? 'dynamic' : c ? 'runtime' : (e.how === 'unique' ? 'guess' : ''), label: c ? '×' + c : '' };
  });
  const { xy, width, height } = layered(nodeObjs, edgeObjs, layer);
  drawGraph($('flowSvg'), nodeObjs, edgeObjs, xy, { view: 'flow:' + fnKey(root), keyOf: fnKey, selected: S.sel ?? root, onClick: (id) => { S.sel = id; showFnDetail(id, $('flowDetail'), true); } });
  $('flowInfo').textContent = `${nodes.length} ${t('nodesShown')}${truncated ? ` (${t('truncated')} ${MAX})` : ''}`;
  $('flowLegend').innerHTML = esc(t('legendFlow')) + '<br>' + esc(t('graphHint'));
  showFnDetail(S.sel ?? root, $('flowDetail'), true);
}

async function showFnDetail(i, host, inFlow) {
  const m = S.model, f = m.funcs[i];
  if (!f) { host.innerHTML = `<div class="empty-note">${esc(t('noSelection'))}</div>`; return; }
  const path = m.files[f.file].path;
  const list = (arr, key) => arr.slice(0, 40).map((c) => `<div class="item" data-f="${c[key]}"><span class="grow">${esc(fnLabel(c[key]))}<div class="sub">${esc(fnWhere(c[key]))}</div></span></div>`).join('') || `<div class="dim" style="font-size:12px">—</div>`;
  const entry = m.entries.find((e) => e.func === i);
  host.innerHTML = `<div class="vtop"><h2 class="title">${esc(fnLabel(i))}</h2>
    <div class="kv"><div>${esc(t('kind'))}</div><div>${esc(f.kind)}${entry ? ` · ${esc(t('entry'))}: ${esc(entry.reason)}` : ''}${S.changed.has(i) ? ' · <span style="color:#f59e0b">changed</span>' : ''}</div>
    ${f.class ? `<div>${esc(t('klass'))}</div><div>${esc(f.class)}</div>` : ''}
    <div>${esc(t('file'))}</div><div class="mono">${esc(path)}:${f.line}-${f.end}</div>
    <div>${esc(t('module'))}</div><div>${esc(m.modules[m.files[f.file].module].name)}</div></div>
    ${inFlow && i !== S.flowRoot ? `<button type="button" class="primary" id="focusBtn">${esc(t('focus'))}</button>` : (!inFlow ? `<button type="button" class="primary" id="focusBtn">${esc(t('tabFlow'))} →</button>` : '')}
    <div class="section-title">${esc(t('callers'))} (${(S.callers.get(i) || []).length})</div><div>${list(S.callers.get(i) || [], 'from')}</div>
    <div class="section-title">${esc(t('callees'))} (${(S.callees.get(i) || []).length})</div><div>${list(S.callees.get(i) || [], 'to')}</div>
    </div><div class="vgutter"></div><div class="vbot"><div class="section-title">${esc(t('source'))}</div><div class="codebox dim">…</div></div>`;
  vsplit(host, inFlow ? 'flow' : 'inv');
  const fb = host.querySelector('#focusBtn');
  if (fb) fb.onclick = () => { S.flowRoot = i; S.sel = i; if (S.tab !== 'flow') setTab('flow'); else { drawFlow(); renderFlowList(); } };
  for (const it of host.querySelectorAll('.item[data-f]')) it.onclick = () => showFnDetail(+it.dataset.f, host, inFlow);
  const from = f.kind === 'module' ? 1 : f.line, to = f.kind === 'module' ? Math.min(f.end, 80) : Math.min(f.end, f.line + 150);
  showCode(host.querySelector('.codebox'), path, from, to);
}

async function showCode(box, path, from, to, mark) {
  try {
    const d = await api('/api/file?path=' + encodeURIComponent(path));
    const lines = d.text.split(/\r?\n/).slice(from - 1, to);
    const lang = hlLang(path);
    box.outerHTML = `<pre class="code">${lines.map((l, k) => `<span class="l${mark && mark.has(from + k) ? ' hl' : ''}"><span class="ln">${from + k}</span>${hlLine(l, lang)}</span>`).join('')}</pre>`;
  } catch (e) { box.textContent = e.message; }
}

// ------------------------------------------------------------------ dependencies (modules / files)
function renderDeps() {
  const m = S.model;
  const nodes = m.modules.map((d, i) => ({ id: i, label: d.name, sub: `${d.files} ${t('files')} · ${d.lines} ${t('lines')}`, color: S.modColor[i], cls: S.depSel === i ? 'root' : '' }));
  const used = new Set();
  for (const e of m.module_edges) { used.add(e.from); used.add(e.to); }
  const shown = nodes.filter((n) => used.has(n.id) || m.modules.length <= 30);
  // longest-path layering with DFS back-edge removal
  const adj = new Map(shown.map((n) => [n.id, []]));
  for (const e of m.module_edges) if (adj.has(e.from) && adj.has(e.to)) adj.get(e.from).push(e.to);
  const state = new Map(), order = [], back = new Set();
  const dfs = (u) => { state.set(u, 1); for (const v of adj.get(u)) { if (state.get(v) === 1) back.add(u + '>' + v); else if (!state.get(v)) dfs(v); } state.set(u, 2); order.push(u); };
  for (const n of shown) if (!state.get(n.id)) dfs(n.id);
  const layer = new Map();
  for (const u of order) { let l = 0; for (const v of adj.get(u)) if (!back.has(u + '>' + v)) l = Math.max(l, (layer.get(v) ?? 0) + 1); layer.set(u, l); }
  // importers on the left, foundations on the right
  const maxL = Math.max(0, ...layer.values());
  for (const [k, v] of layer) layer.set(k, maxL - v);
  const edges = m.module_edges.filter((e) => adj.has(e.from) && adj.has(e.to)).map((e) => ({ from: e.from, to: e.to, label: e.weight > 1 ? String(e.weight) : '', width: Math.min(5, 1 + Math.log2(e.weight)) }));
  const { xy, width, height } = layered(shown, edges, layer);
  drawGraph($('depsSvg'), shown, edges, xy, { view: 'deps', keyOf: (i) => m.modules[i].name, selected: S.depSel, onClick: (id) => { S.depSel = id; renderDepsDetail(); } });
  $('depsLegend').textContent = t('graphHint');
  $('depsInfo').textContent = `${shown.length} ${t('modules')} · ${m.file_edges.length} file imports`;
  renderDepsDetail();
}

function renderDepsDetail() {
  const m = S.model, host = $('depsDetail');
  if (S.depSel == null) {
    host.innerHTML = `<h2 class="title">${esc(t('external'))}</h2><div class="chips">${m.externals.map(([n]) => `<span class="chip blue">${esc(n)}</span>`).join('') || '—'}</div><div class="note">${esc(t('noSelection'))}</div>`;
    return;
  }
  const d = m.modules[S.depSel];
  const files = m.files.map((f, i) => i).filter((i) => m.files[i].module === S.depSel);
  const imp = new Map(), impBy = new Map();
  for (const e of m.file_edges) { (imp.get(e.from) || imp.set(e.from, []).get(e.from)).push(e.to); (impBy.get(e.to) || impBy.set(e.to, []).get(e.to)).push(e.from); }
  host.innerHTML = `<h2 class="title"><span class="dot" style="background:${S.modColor[S.depSel]}"></span>${esc(d.name)}</h2>
    <div class="dim">${d.files} ${esc(t('files'))} · ${d.classes} ${esc(t('cls'))} · ${d.funcs} ${esc(t('fns'))}</div>
    <div class="list" style="margin-top:10px">${files.slice(0, 300).map((i) => `<div class="item" data-file="${i}"><span class="grow mono">${esc(m.files[i].path)}<div class="sub">${esc(t('imports'))} ${(imp.get(i) || []).length} · ${esc(t('importedBy'))} ${(impBy.get(i) || []).length}</div></span></div>`).join('')}</div>
    <div id="fileDeps"></div>`;
  for (const it of host.querySelectorAll('[data-file]')) it.onclick = () => {
    const i = +it.dataset.file;
    const li = (arr) => (arr || []).map((j) => `<div class="item" data-goto="${j}"><span class="grow mono">${esc(m.files[j].path)}</span></div>`).join('') || '<div class="dim">—</div>';
    host.querySelector('#fileDeps').innerHTML = `<div class="section-title">${esc(m.files[i].path)} — ${esc(t('imports'))}</div>${li(imp.get(i))}<div class="section-title">${esc(t('importedBy'))}</div>${li(impBy.get(i))}`;
    for (const g of host.querySelectorAll('[data-goto]')) g.onclick = () => { S.depSel = m.files[+g.dataset.goto].module; renderDeps(); };
  };
}

// ------------------------------------------------------------------ inventory
function renderInventory() {
  const m = S.model;
  $('invClasses').classList.toggle('on', S.inv === 'classes');
  $('invFuncs').classList.toggle('on', S.inv === 'funcs');
  const q = $('invFilter').value.trim().toLowerCase();
  let rows;
  if (S.inv === 'classes') {
    rows = m.classes.map((c, i) => i).filter((i) => !q || m.classes[i].name.toLowerCase().includes(q) || m.files[m.classes[i].file].path.toLowerCase().includes(q));
    $('invInfo').textContent = `${rows.length} / ${m.classes.length}`;
    $('invTable').innerHTML = `<table class="t"><tr><th>${esc(t('klass'))}</th><th>${esc(t('kind'))}</th><th>${esc(t('bases'))}</th><th>${esc(t('methods'))}</th><th>${esc(t('where'))}</th></tr>${rows.slice(0, 1500).map((i) => { const c = m.classes[i]; return `<tr class="click" data-c="${i}"><td><b>${esc(c.name)}</b></td><td class="dim">${esc(c.kind)}</td><td>${esc(c.bases.join(', '))}</td><td>${c.methods}</td><td class="mono dim">${esc(m.files[c.file].path)}:${c.line}</td></tr>`; }).join('')}</table>`;
    for (const r of $('invTable').querySelectorAll('[data-c]')) r.onclick = () => {
      const c = m.classes[+r.dataset.c];
      const methods = m.funcs.map((f, i) => i).filter((i) => m.funcs[i].file === c.file && m.funcs[i].class === c.name);
      $('invDetail').innerHTML = `<h2 class="title">${esc(c.name)}</h2><div class="kv"><div>${esc(t('kind'))}</div><div>${esc(c.kind)}</div><div>${esc(t('bases'))}</div><div>${esc(c.bases.join(', ') || '—')}</div><div>${esc(t('file'))}</div><div class="mono">${esc(m.files[c.file].path)}:${c.line}</div></div>
        <div class="section-title">${esc(t('methods'))}</div>${methods.map((i) => `<div class="item" data-f="${i}"><span class="grow">${esc(m.funcs[i].name)}<div class="sub">${degree(i)} ${esc(t('calls2'))}</div></span></div>`).join('') || '<div class="dim">—</div>'}
        <div class="section-title">${esc(t('source'))}</div><div class="codebox">…</div>`;
      for (const it of $('invDetail').querySelectorAll('[data-f]')) it.onclick = () => showFnDetail(+it.dataset.f, $('invDetail'), false);
      showCode($('invDetail').querySelector('.codebox'), m.files[c.file].path, c.line, Math.min(c.end, c.line + 120));
    };
  } else {
    rows = m.funcs.map((f, i) => i).filter((i) => m.funcs[i].kind !== 'module' && (!q || m.funcs[i].qual.toLowerCase().includes(q) || m.files[m.funcs[i].file].path.toLowerCase().includes(q)));
    $('invInfo').textContent = `${rows.length}`;
    $('invTable').innerHTML = `<table class="t"><tr><th>${esc(t('functions'))}</th><th>${esc(t('callers'))}</th><th>${esc(t('callees'))}</th><th>${esc(t('where'))}</th></tr>${rows.slice(0, 2000).map((i) => { const f = m.funcs[i]; return `<tr class="click" data-f="${i}"><td><b>${esc(f.qual)}</b>${S.changed.has(i) ? ' <span class="st modified">changed</span>' : ''}</td><td>${(S.callers.get(i) || []).length}</td><td>${(S.callees.get(i) || []).length}</td><td class="mono dim">${esc(m.files[f.file].path)}:${f.line}</td></tr>`; }).join('')}</table>`;
    for (const r of $('invTable').querySelectorAll('[data-f]')) r.onclick = () => showFnDetail(+r.dataset.f, $('invDetail'), false);
  }
  if (!$('invDetail').innerHTML) $('invDetail').innerHTML = `<div class="empty-note">${esc(t('noSelection'))}</div>`;
}

// ------------------------------------------------------------------ diff
function renderDiff(host, d, title) {
  if (d.binary) { host.innerHTML = `<div class="diff-head">${esc(title)}</div><div class="empty-note">${esc(t('binary'))}</div>`; return; }
  const lang = hlLang(d.path);
  let rows = '';
  for (const h of d.hunks) {
    rows += `<tr class="hunk"><td colspan="3">${esc(h.header)}</td></tr>`;
    for (const l of h.lines) rows += `<tr class="${l.o === '+' ? 'add' : l.o === '-' ? 'del' : ''}"><td class="n">${l.old ?? ''}</td><td class="n">${l.new ?? ''}</td><td class="c">${l.o === ' ' ? ' ' : l.o} ${hlLine(l.text, lang)}</td></tr>`;
  }
  host.innerHTML = `<div class="diff-head"><b class="mono">${esc(title)}</b><span style="color:#34d399">+${d.added}</span><span style="color:#f87171">−${d.removed}</span></div><table class="diff">${rows || `<tr><td class="empty-note">—</td></tr>`}</table>`;
}

// ------------------------------------------------------------------ changes
function renderChanges() {
  const g = S.git;
  if (!g || !g.available) { $('changesHead').innerHTML = ''; $('changesList').innerHTML = `<div class="note">${esc(t('notGit'))}</div>`; $('changesDiff').innerHTML = ''; return; }
  const m = S.model;
  $('changesHead').innerHTML = `<div class="dim">⎇ ${esc(g.branch)} · ${g.files.length} ${esc(t('files'))}</div>`
    + (S.changed.size ? `<div class="section-title">${esc(t('changedFns'))}</div><div class="chips">${[...S.changed].slice(0, 40).map((i) => `<span class="chip" data-f="${i}">${esc(fnLabel(i))}</span>`).join('')}</div>` : '');
  for (const c of $('changesHead').querySelectorAll('[data-f]')) c.onclick = () => { S.flowRoot = +c.dataset.f; S.sel = S.flowRoot; setTab('flow'); };
  $('changesList').innerHTML = g.files.length ? g.files.map((f, i) => `<div class="item" data-i="${i}"><span class="st ${f.status}">${esc(f.status)}</span><span class="grow mono">${esc(f.path)}</span></div>`).join('') : `<div class="empty-note">${esc(t('clean'))}</div>`;
  $('changesDiff').innerHTML = `<div class="empty-note">${esc(t('selectFile'))}</div>`;
  for (const it of $('changesList').querySelectorAll('[data-i]')) it.onclick = async () => {
    for (const x of $('changesList').querySelectorAll('.item')) x.classList.toggle('on', x === it);
    const f = g.files[+it.dataset.i];
    renderDiff($('changesDiff'), await api('/api/git/diff?path=' + encodeURIComponent(f.path)), f.path);
  };
  void m;
}

// ------------------------------------------------------------------ history
async function renderHistory() {
  const g = S.git;
  if (!g || !g.available) { $('historyList').innerHTML = `<div class="note">${esc(t('notGit'))}</div>`; $('historyFiles').innerHTML = ''; $('historyDiff').innerHTML = ''; return; }
  const d = await api('/api/git/log?limit=300');
  $('historyList').innerHTML = d.commits.map((c, i) => `<div class="item" data-i="${i}"><span class="grow">${esc(c.summary)}<div class="sub mono">${esc(c.short)} · ${esc(c.author)} · ${new Date(c.time * 1000).toLocaleString()}</div></span></div>`).join('');
  $('historyFiles').innerHTML = `<div class="empty-note">${esc(t('selectCommit'))}</div>`;
  $('historyDiff').innerHTML = '';
  for (const it of $('historyList').querySelectorAll('[data-i]')) it.onclick = async () => {
    for (const x of $('historyList').querySelectorAll('.item')) x.classList.toggle('on', x === it);
    const c = d.commits[+it.dataset.i];
    const fs = (await api('/api/git/commit?id=' + c.id)).files;
    $('historyFiles').innerHTML = fs.map((f, i) => `<div class="item" data-i="${i}"><span class="st ${f.status}">${esc(f.status)}</span><span class="grow mono">${esc(f.path)}</span></div>`).join('') || '<div class="dim">—</div>';
    $('historyDiff').innerHTML = '';
    for (const fi of $('historyFiles').querySelectorAll('[data-i]')) fi.onclick = async () => {
      for (const x of $('historyFiles').querySelectorAll('.item')) x.classList.toggle('on', x === fi);
      const f = fs[+fi.dataset.i];
      renderDiff($('historyDiff'), await api(`/api/git/diff?commit=${c.id}&path=${encodeURIComponent(f.path)}`), `${c.short} · ${f.path}`);
    };
    if (fs.length) $('historyFiles').querySelector('[data-i]').click();
  };
  if (d.commits.length) $('historyList').querySelector('[data-i]').click();
}

// ------------------------------------------------------------------ runtime
async function renderRuntime() {
  const m = S.model;
  const exe = navigator.platform.toLowerCase().includes('win') ? 'changeviewer.exe' : './changeviewer';
  const q = m.root.includes(' ') ? `"${m.root}"` : m.root;
  const cmds = [`${exe} trace --repo ${q} -- python your_script.py`, `${exe} trace --repo ${q} -- python -m your_package`, `${exe} trace --repo ${q} -- node your_app.js`];
  let list = { traces: [] };
  try { list = await api('/api/traces'); } catch {}
  $('runtimeBody').innerHTML = `<h2 class="title">${esc(t('runtimeTitle'))}</h2><p class="dim">${esc(t('runtimeIntro'))}</p>
    ${cmds.map((c) => `<div class="cmd"><code>${esc(c)}</code><button type="button" data-copy="${esc(c)}">${esc(t('copy'))}</button></div>`).join('')}
    <div class="section-title">Traces</div>
    <div id="traceList">${list.traces.length ? list.traces.map((x, i) => `<div class="item" data-i="${i}"><span class="badge">${esc(x.kind)}</span><span class="grow">${esc(x.command)}<div class="sub">${new Date(x.started).toLocaleString()} · ${x.edges} edges · ${x.functions} functions · ${esc(x.mode)}</div></span></div>`).join('') : `<div class="dim">${esc(t('noTraces'))}</div>`}</div>
    <div id="traceDetail"></div>`;
  for (const b of $('runtimeBody').querySelectorAll('[data-copy]')) b.onclick = () => copy(b.dataset.copy);
  for (const it of $('runtimeBody').querySelectorAll('#traceList [data-i]')) it.onclick = async () => {
    for (const x of $('runtimeBody').querySelectorAll('#traceList .item')) x.classList.toggle('on', x === it);
    const tr = await api('/api/trace?id=' + encodeURIComponent(list.traces[+it.dataset.i].id));
    S.trace = tr;
    $('flowRuntime').checked = true;
    const edges = [...tr.edges].sort((a, b) => b.count - a.count).slice(0, 60);
    const fns = [...tr.functions].sort((a, b) => b.count - a.count).slice(0, 30);
    const nm = (id, raw) => id != null ? fnLabel(id) : `${raw.name} (${raw.file}:${raw.line})`;
    $('traceDetail').innerHTML = `<div class="grid2"><div class="box"><h3>${esc(t('hotEdges'))}</h3><table class="t"><tr><th>caller</th><th>callee</th><th>${esc(t('count'))}</th></tr>${edges.map((e) => `<tr class="click" data-f="${e.to ?? ''}"><td>${esc(nm(e.from, e.caller))}</td><td>${esc(nm(e.to, e.callee))}</td><td>${e.count}</td></tr>`).join('')}</table></div>
      <div class="box"><h3>${esc(t('hotFns'))}</h3><table class="t"><tr><th>function</th><th>${esc(t('count'))}</th></tr>${fns.map((f) => `<tr class="click" data-f="${f.func ?? ''}"><td>${esc(nm(f.func, f.raw))}</td><td>${f.count}</td></tr>`).join('')}</table></div></div>`;
    for (const r of $('traceDetail').querySelectorAll('[data-f]')) r.onclick = () => { if (r.dataset.f === '') return; S.flowRoot = +r.dataset.f; S.sel = S.flowRoot; setTab('flow'); };
  };
}

// fake pointer for the scripted demo (synthetic events, visible cursor)
function caret() { let c = $('caret'); if (!c) { c = document.createElement('div'); c.id = 'caret'; c.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 2 L3 19 L8 14.5 L11.5 22 L14.5 20.6 L11 13.3 L17.5 13.3 Z" fill="#fff" stroke="#000" stroke-width="1.3"/></svg>'; document.body.appendChild(c); } return c; }
async function moveCaret(x, y, ms = 350) {
  const c = caret(), x0 = parseFloat(c.style.left) || x, y0 = parseFloat(c.style.top) || y, n = Math.max(1, Math.round(ms / 16));
  for (let k = 1; k <= n; k++) { c.style.left = (x0 + (x - x0) * k / n) + 'px'; c.style.top = (y0 + (y - y0) * k / n) + 'px'; await sleep(16); }
}
async function fakeDrag(downEl, moveEl, x0, y0, x1, y1, opt = {}) {
  await moveCaret(x0, y0);
  const ev = (type, x, y) => new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, pointerId: 7, shiftKey: !!opt.shift });
  downEl.dispatchEvent(ev('pointerdown', x0, y0));
  await sleep(120);
  const n = opt.steps || 28;
  for (let k = 1; k <= n; k++) { const x = x0 + (x1 - x0) * k / n, y = y0 + (y1 - y0) * k / n; caret().style.left = x + 'px'; caret().style.top = y + 'px'; moveEl.dispatchEvent(ev('pointermove', x, y)); await sleep(22); }
  await sleep(100);
  moveEl.dispatchEvent(ev('pointerup', x1, y1));
}
async function tap(el, svg) { const [x, y] = centerOf(el); await moveCaret(x, y); el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 7 })); svg.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x, clientY: y, pointerId: 7 })); }
const centerOf = (e) => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };

// ------------------------------------------------------------------ demo tour (#tour=<folder>), used to record the README video
async function tour(path) {
  const cap = (a, b) => { const c = $('caption'); c.hidden = false; c.innerHTML = esc(a) + (b ? `<small>${esc(b)}</small>` : ''); };
  const ko = LANG === 'ko';
  cap(ko ? '처음 보는 저장소를 열어 볼게요' : 'Opening an unfamiliar repository', ko ? '설정 없이 폴더만 고르면 돼요' : 'No configuration — just pick a folder');
  await sleep(2200);
  const p = window.__inlinePicker;
  p.input.value = '';
  for (const ch of path) { p.input.value += ch; await sleep(22); }
  await sleep(500);
  await p.nav(path);
  await sleep(1200);
  cap(ko ? '언어·빌드·진입점·모듈을 자동으로 찾아요' : 'Languages, build system, entry points and modules are detected', 'tree-sitter · built-in');
  await p.openPath(path);
  if (!S.model) { cap(ko ? '폴더를 열 수 없어요' : 'Could not open the folder', path); return; }
  await sleep(4800);
  cap(ko ? '진입점에서 시작하는 정적 호출 흐름' : 'Static call flow from an entry point', ko ? '함수를 누르면 호출하는 곳·대상·소스를 보여 줘요' : 'Click a function to see callers, callees and source');
  setTab('flow');
  await sleep(3500);
  const nodes = [...$('flowSvg').querySelectorAll('.node')];
  if (nodes[2]) await tap(nodes[2].querySelector('rect'), $('flowSvg'));
  await sleep(3500);
  // manual adjustments: move nodes, multi-select drag, bend a line, resize panels
  cap(ko ? '직접 배치를 바꿀 수 있어요' : 'Adjust the layout by hand', ko ? '노드 드래그 · Shift로 여러 개 선택 · 선을 끌어 꺾기 · 배치는 저장돼요' : 'Drag nodes · Shift to multi-select · drag a line to bend it · layout is saved');
  {
    const svg = $('flowSvg');
    const ns = () => [...svg.querySelectorAll('.node')];
    let a = ns()[1];
    if (a) { const [x, y] = centerOf(a); await fakeDrag(a.querySelector('rect'), svg, x, y, x + 60, y - 110); await sleep(700); }
    const two = ns().slice(2, 4);
    if (two.length === 2) {
      const [x2, y2] = centerOf(two[1]);
      await moveCaret(x2, y2); two[1].querySelector('rect').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x2, clientY: y2, button: 0, pointerId: 7, shiftKey: true }));
      svg.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x2, clientY: y2, pointerId: 7 }));
      await sleep(500);
      const [x3, y3] = centerOf(two[0]);
      await fakeDrag(two[0].querySelector('rect'), svg, x3, y3, x3 + 40, y3 + 120, { shift: true });
      await sleep(900);
    }
    const hit = svg.querySelector('.ehit');
    if (hit) {
      const L = hit.getTotalLength(), pt = hit.getPointAtLength(L / 2), m = svg.getScreenCTM ? hit.getScreenCTM() : null;
      if (m) { const x = pt.x * m.a + pt.y * m.c + m.e, y = pt.x * m.b + pt.y * m.d + m.f; await fakeDrag(hit, svg, x, y, x - 30, y + 90); await sleep(900); }
    }
    const gut = [...$('tab-flow').querySelectorAll(':scope > .gutter')];
    if (gut[1]) { const [gx, gy] = centerOf(gut[1]); await fakeDrag(gut[1], gut[1], gx, gy, gx - 110, gy); await sleep(600); }
    if (gut[0]) { const [gx, gy] = centerOf(gut[0]); await fakeDrag(gut[0], gut[0], gx, gy + 120, gx - 70, gy + 120); await sleep(600); }
    const vg = $('flowDetail').querySelector('.vgutter');
    if (vg) { const [vx, vy] = centerOf(vg); await fakeDrag(vg, vg, vx, vy, vx, vy - 90); await sleep(700); }
    caret().remove();
  }
  $('flowDir').value = 'both'; drawFlow();
  await sleep(2500);
  cap(ko ? '모듈 간 import 의존 관계' : 'Module-level import dependencies', ko ? '파일 단위 import / imported-by 목록' : 'File-level imports and importers');
  setTab('deps');
  await sleep(2500);
  const mods = [...$('depsSvg').querySelectorAll('.node')];
  if (mods[0]) { await tap(mods[0].querySelector('rect'), $('depsSvg')); caret().remove(); }
  await sleep(3000);
  cap(ko ? '클래스·함수 목록' : 'Class and function inventory');
  setTab('inventory');
  await sleep(1200);
  const row = $('invTable').querySelector('[data-c]');
  if (row) row.click();
  await sleep(3000);
  cap(ko ? 'Git 변경 사항과 바뀐 함수' : 'Uncommitted changes and the functions they touch', ko ? 'git 설치 없이 내장 libgit2로 읽어요' : 'Read with built-in libgit2 — no git install needed');
  setTab('changes');
  await sleep(1200);
  const ch = $('changesList').querySelector('[data-i]');
  if (ch) ch.click();
  await sleep(3800);
  if (window.__tourTrace) {
    cap(ko ? '런타임 추적을 겹쳐 보기' : 'Overlay a runtime trace', ko ? 'Python sys.monitoring/setprofile · Node --cpu-prof' : 'Python sys.monitoring/setprofile · Node --cpu-prof');
    setTab('runtime');
    await sleep(1500);
    const tr = $('traceList').querySelector('[data-i]');
    if (tr) { tr.click(); await sleep(2500); const r = $('traceDetail').querySelector('[data-f]:not([data-f=""])'); if (r) r.click(); await sleep(4000); }
  }
  cap('ChangeViewer', ko ? '설치 없이 실행 파일 하나 · github.com/PTH9043/ChangeViewer' : 'One executable, zero install · github.com/PTH9043/ChangeViewer');
  await sleep(3500);
  document.title = 'ChangeViewer (tour done)';
}

// ------------------------------------------------------------------ wiring
function wire() {
  $('langBtn').onclick = () => { LANG = LANG === 'ko' ? 'en' : 'ko'; localStorage.setItem('cv.lang', LANG); applyI18n(); window.__inlinePicker = makePicker($('inlinePicker')); if (S.model) setTab(S.tab); };
  $('openBtn').onclick = () => { makePicker($('dialogPicker')); $('pickerDialog').showModal(); };
  $('pickerClose').onclick = () => $('pickerDialog').close();
  $('rescanBtn').onclick = async () => { await api('/api/rescan', { method: 'POST', body: '{}' }); await waitScan(); };
  for (const b of $('tabs').querySelectorAll('button')) b.onclick = () => setTab(b.dataset.tab);
  $('flowSearch').oninput = renderFlowList;
  $('flowDir').onchange = $('flowDepth').onchange = $('flowRuntime').onchange = drawFlow;
  $('flowFit').onclick = () => $('flowSvg')._fit && $('flowSvg')._fit();
  $('depsFit').onclick = () => $('depsSvg')._fit && $('depsSvg')._fit();
  $('flowReset').onclick = () => resetLayout($('flowSvg'), drawFlow);
  $('depsReset').onclick = () => resetLayout($('depsSvg'), renderDeps);
  $('invClasses').onclick = () => { S.inv = 'classes'; renderInventory(); };
  $('invFuncs').onclick = () => { S.inv = 'funcs'; renderInventory(); };
  $('invFilter').oninput = renderInventory;
}

async function init() {
  applyI18n();
  wire();
  setupSplitters();
  window.__inlinePicker = makePicker($('inlinePicker'));
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash.startsWith('tour=')) {
    const [path, flag] = hash.slice(5).split('|');
    window.__tourTrace = flag === 'trace';
    show('empty');
    tour(path).catch((e) => console.error(e));
    return;
  }
  const st = await api('/api/state');
  if (st.root) { $('repoName').textContent = st.root; await waitScan(); } else show('empty');
}
window.CV = { S, setTab, openFolder };
init().catch((e) => { show('empty'); toast(e.message); });
})();
