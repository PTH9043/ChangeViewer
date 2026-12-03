// ChangeViewer 브라우저 화면.
// 위 타임라인, 왼쪽 파일 트리, 오른쪽 좌우 비교가 하나의 선택 상태(state)를 함께 쓴다.
// 외부 라이브러리 없이 동작한다.
'use strict';

(() => {
  // ───────────────────────────── 상수

  const LANES = [
    { id: 'git', name: 'Git' },
    { id: 'claude', name: 'Claude' },
    { id: 'codex', name: 'Codex' },
    { id: 'gemini', name: 'Gemini' },
  ];
  const COL_W = 44;      // 노드 한 개가 쓰는 열 너비
  const PAD_L = 26;      // 첫 열 왼쪽 여백
  const PAD_R = 60;      // 마지막 열 오른쪽 여백
  const DATE_H = 22;     // 위쪽 날짜 라벨 줄 높이
  const LANE_H = 40;     // 레인 한 줄 높이
  const BOTTOM_H = 18;   // 아래쪽 띠 설명 줄 높이
  const SVG_H = DATE_H + LANES.length * LANE_H + BOTTOM_H;
  const LABEL_W = 72;    // 왼쪽 고정 레인 이름 칸 너비

  const POLL_MS = 2000;        // 색인 진행 중일 때 상태 조회 간격
  const POLL_RETRY_MS = 5000;  // 상태 조회가 실패했을 때 다시 시도할 간격
  const FOLLOWUP_MS = 1500;    // 타임라인을 받은 뒤 색인 시작 여부를 한 번 더 볼 때까지의 시간
  const LIVE_MS = 3000;        // 화면이 보이는 동안 파일 변경·새 AI 기록을 확인하는 간격(/api/pulse)
  const LIVE_RETRY_MS = 10000; // 자동 확인이 실패했을 때 다시 시도할 간격
  const LIVE_HIDDEN_MS = 15000; // 창이 다른 창에 가려졌을 때의 확인 간격(다시 보이면 바로 확인한다)
  const DIFF_CACHE_MAX = 40;   // 기억해 둘 비교 결과 수
  const WEEK = ['일', '월', '화', '수', '목', '금', '토'];
  // 서버가 바꿔 넣지 못했을 때 남는 자리표시자. 서버가 정적 파일 안의 문자열을 바꾸더라도
  // 이 비교가 깨지지 않도록 조각을 이어 붙여 만든다.
  const TOKEN_PLACEHOLDER = '__CV_' + 'TOKEN__';

  // 프로토타입이 없는 객체라서 "constructor" 같은 값이 와도 상태로 잘못 읽지 않는다.
  const STATE_INFO = Object.assign(Object.create(null), {
    present: { short: '남음', long: '이 수정이 지금 파일에 그대로 남아 있습니다.' },
    partial: { short: '일부', long: '이 수정의 일부만 지금 파일에 남아 있습니다. 나머지는 이후 수정으로 바뀌었습니다.' },
    gone: { short: '덮어써짐', long: '이 수정은 지금 파일에서 덮어써져 남아 있지 않습니다.' },
  });
  const POLL_FAIL_MAX = 12;    // 색인 진행 중 상태 조회가 이만큼 연달아 실패하면 그만 묻는다
  const RELOAD_FAIL_MAX = 3;   // 색인 완료 뒤 다시 불러오기가 연달아 이만큼 실패하면 새로고침을 기다린다
  const NAV_DELAY_MS = 180;   // ←/→ 키로 노드를 옮길 때 변경 목록을 부르기 전 기다리는 시간
  // class 속성에 넣어도 되는 노드 종류. 이 밖의 값은 kind-other로 그린다.
  const NODE_KINDS = new Set(['commit', 'worktree', 'ai']);
  const BUILD_POLL_MS = 1500;      // 빌드 진행 중 상태 조회 간격(색인 조회와 다른 타이머를 쓴다)
  const BUILD_RESULT_MAX = 20;     // 기억해 둘 빌드 결과 수(끝난 결과는 바뀌지 않으므로 다시 받지 않는다)
  // 빌드 결과 상태별 표시. 프로토타입이 없는 객체라서 모르는 값은 표시 없이 지나간다.
  const BUILD_STATE = Object.assign(Object.create(null), {
    ok: { sym: '✓', text: '성공', cls: 'ok' },
    fail: { sym: '✗', text: '실패', cls: 'fail' },
    error: { sym: '!', text: '오류', cls: 'other' },
    cancelled: { sym: '!', text: '중지됨', cls: 'other' },
  });
  const ORIGIN_GUIDE = "AI 출처는 그 요청이 쓴 줄이 지금 파일에 그대로 있는 줄입니다. '추정'은 일부만 맞아 가까운 같은 줄에 붙인 것입니다.";
  const STALE_BUILD_TEXT = '빌드 뒤 파일이 바뀌어 줄 번호가 다를 수 있습니다';

  // ───────────────────────────── 화면 요소

  const $ = (id) => document.getElementById(id);
  const el = {
    projectSelect: $('projectSelect'),
    indexStatus: $('indexStatus'),
    refreshBtn: $('refreshBtn'),
    buildBtn: $('buildBtn'),
    buildProgress: $('buildProgress'),
    buildProgText: $('buildProgText'),
    buildCancel: $('buildCancel'),
    commitBtn: $('commitBtn'),
    statusLine: $('statusLine'),
    leftTabs: $('leftTabs'),
    changesBox: $('changesBox'),
    buildPanel: $('buildPanel'),
    fileTree: $('fileTree'),
    timelineCount: $('timelineCount'),
    laneLabels: $('laneLabels'),
    timelineScroll: $('timelineScroll'),
    timeline: $('timeline'),
    nodeSummary: $('nodeSummary'),
    tree: $('tree'),
    diffHeader: $('diffHeader'),
    diffNotices: $('diffNotices'),
    diffBody: $('diffBody'),
    tooltip: $('tooltip'),
    toasts: $('toasts'),
    commitModal: $('commitModal'),
    previewBox: $('previewBox'),
    commitMsg: $('commitMsg'),
    commitError: $('commitError'),
    commitSave: $('commitSave'),
    commitCancel: $('commitCancel'),
    commitClose: $('commitClose'),
    previewReload: $('previewReload'),
  };

  const metaToken = document.querySelector('meta[name="cv-token"]');
  const TOKEN = metaToken ? metaToken.getAttribute('content') || '' : '';

  // ───────────────────────────── 공유 상태

  const state = {
    projects: [],
    project: null,          // 고른 프로젝트 객체
    nodes: [],              // 타임라인 노드(시간 순서)
    nodeById: new Map(),
    nodeCol: new Map(),     // 노드 id → 열 번호
    selNode: null,          // 고른 노드 id
    changes: null,          // /api/changes 결과
    selFile: null,          // 고른 파일 경로
    selHunk: null,          // 고른 파일 안에서 고른 위치의 순번
    collapsed: new Set(),   // 접은 폴더 경로
    foldedFiles: new Set(), // 위치 목록을 접은 파일 경로
    diff: null,             // /api/diff 결과
    diffKey: null,
    fileNodeCount: 0,       // 고른 파일을 바꾼 노드 수
    index: null,
    dataGen: null,          // 지금 타임라인의 AI 노드를 만든 색인 세대(/api/timeline의 dataGen)
    reloadGen: null,        // 색인 완료 때문에 마지막으로 다시 불러온 색인 세대
    pendingSelect: null,    // 다음 타임라인 불러오기에서 고를 노드 { id, sha } (기준 저장 직후)
    lastIndexError: null,
    pollTimer: null,
    pollFails: 0,           // 상태 조회가 연달아 실패한 횟수
    liveSig: null,          // 지금 타임라인을 받을 때의 지금 작업 변경 표시(/api/timeline·/api/pulse의 sig)
    liveTimer: null,
    liveFailed: false,      // 자동 확인 실패를 이미 알렸는지(연달아 실패해도 한 번만 알린다)
    timelineBusy: false,
    // 오른쪽 칸이 보여 주는 것: 'diff' 좌우 비교, 'source' 그 상태의 파일 전체, 'origins' 줄별 출처.
    // 타임라인을 다시 불러와도(색인·빌드 완료) 비교가 아닌 보기를 비교로 덮지 않으려고 따로 둔다.
    view: 'graph',
    leftTab: 'changes',     // 왼쪽 탭: 'changes' 바뀐 파일, 'files' 전체 파일
    source: null,           // 파일 전체 보기 { nodeId, path, line, marks, stale, data }
    origins: null,          // /api/origins 결과 + { _path, _from }
    files: null,            // /api/files의 경로 목록(지금 작업 폴더)
    fileSet: null,          // files를 normPath로 바꾼 집합
    filesStale: true,       // 타임라인을 다시 읽으면 파일 목록도 다시 받는다
    filesOpen: new Set(),   // 전체 파일 트리에서 펼친 폴더(바뀐 파일 트리와 따로, 처음에는 모두 접는다)
    filesSel: null,         // 전체 파일 트리에서 고른 경로
    navToken: 0,            // 진단·출처 칩으로 옮기는 중에 사람이 다른 것을 고르면 이 값이 바뀌어 이동을 멈춘다
    buildEnabled: false,    // 이 프로젝트에 빌드 설정이 있는지(/api/timeline)
    buildJob: null,         // 진행 중인 빌드(다른 프로젝트 것일 수도 있다)
    buildWatch: null,       // 이 화면이 지켜보는 이 프로젝트의 빌드 { id, project, nodeId }
    lastBuild: null,        // 이 프로젝트에서 마지막으로 끝난 빌드 요약
    buildPanel: null,       // 왼쪽 빌드 결과 칸 { nodeId, sum, stale, res, diags, error }
    buildTimer: null,
    buildTick: null,        // 경과 시간 글자를 1초마다 고치는 타이머
    buildFails: 0,          // 빌드 상태 조회가 연달아 실패한 횟수(색인 조회와 따로 센다)
    buildUnknown: false,    // 빌드 상태 조회를 멈췄음
    buildStarting: false,
    buildCancelling: false,
    // 빌드 상태는 타임라인·상태 조회·빌드 시작 세 응답이 모두 싣는다. 보낸 순서 번호를 하나로 매겨
    // 먼저 보낸 응답이 나중에 도착해 새 상태(빌드 시작·끝)를 되돌리지 않게 한다.
    buildReqSeq: 0,
    buildApplied: 0,
    seq: { timeline: 0, changes: 0, diff: 0, source: 0, origins: 0, files: 0, build: 0, buildStatus: 0 },
  };
  const diffCache = new Map();
  const buildResultCache = new Map();

  // ───────────────────────────── 작은 도구

  const enc = encodeURIComponent;
  const pad2 = (n) => String(n).padStart(2, '0');

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 시각 값을 epoch 밀리초로 바꾼다. 계약은 밀리초 숫자지만 ISO 문자열이 와도 읽는다.
  // 0 이하이거나 읽을 수 없는 값은 시각이 없는 것으로 본다(1970-01-01로 보이지 않게).
  function toMs(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || v <= 0) return null;
      return v < 1e11 ? v * 1000 : v; // 초 단위로 온 값(1973년 이전 밀리초는 없음)도 받아 준다.
    }
    const s = String(v);
    if (/^\d+(\.\d+)?$/.test(s)) return toMs(Number(s));
    const t = Date.parse(s);
    return Number.isNaN(t) || t <= 0 ? null : t;
  }

  function fmtTime(v) {
    const ms = toMs(v);
    if (ms == null) return '';
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function dayKey(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  // 노드의 시각 범위 글자. AI 노드는 끝 시각이 다르면 함께 적는다.
  function timeRange(node) {
    const a = toMs(node.time);
    if (a == null) return '시각 없음';
    const b = toMs(node.endTime);
    const start = fmtTime(a);
    if (b == null || Math.abs(b - a) < 60000) return start;
    const end = fmtTime(b);
    return dayKey(a) === dayKey(b) ? `${start} ~ ${end.slice(11)}` : `${start} ~ ${end}`;
  }

  // 좁은 칸에 쓰는 짧은 시각 "11-15 14:02". 연도는 fmtTime의 앞부분이라 잘라 낸다.
  const fmtShort = (v) => fmtTime(v).slice(5);
  // 요청 도중 편집이 이어지면 끝 시각이 그 요청의 가장 최근 변경 시각이다.
  const changeTime = (node) => toMs(node.commitTime) ?? toMs(node.endTime) ?? toMs(node.time);

  // 걸린 시간 "34초", "1분 20초", "1시간 2분".
  function fmtDur(ms) {
    const n = Number(ms);
    if (ms == null || !Number.isFinite(n) || n < 0) return '';
    const s = Math.round(n / 1000);
    if (s < 60) return `${s}초`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}분 ${s % 60}초`;
    return `${Math.floor(m / 60)}시간 ${m % 60}분`;
  }

  // 진행 중 경과 시간 "0:42".
  function fmtClock(ms) {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const m = Math.floor(s / 60);
    return m >= 60 ? `${Math.floor(m / 60)}:${pad2(m % 60)}:${pad2(s % 60)}` : `${m}:${pad2(s % 60)}`;
  }

  // 긴 글을 n글자로 줄인다(전체는 title에 넣는다).
  function cut(s, n) {
    const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  }

  function fmtSize(b) {
    const n = Number(b) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
  }

  // 줄 번호처럼 HTML에 그대로 넣는 숫자. 숫자로 읽을 수 없으면 빈칸으로 둔다.
  const num = (v) => {
    if (v == null || v === '') return '';
    const n = Number(v);
    return Number.isFinite(n) ? String(n) : '';
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const short = (sha) => (sha ? String(sha).slice(0, 7) : '');
  const normPath = (p) => String(p == null ? '' : p).replace(/\\/g, '/').toLowerCase();
  const samePath = (a, b) => a != null && b != null && normPath(a) === normPath(b);

  function addDelHtml(add, del) {
    return `<span class="n-add">+${Number(add) || 0}</span> <span class="n-del">−${Number(del) || 0}</span>`;
  }

  // eol 알림은 문자열이 계약이지만, 객체로 와도 읽을 수 있게 글로 바꾼다.
  function eolText(e) {
    if (!e) return '';
    if (typeof e === 'string') return e;
    if (typeof e === 'object' && 'old_crlf' in e) return `CRLF 줄 수 ${e.old_crlf} → ${e.new_crlf}`;
    try { return JSON.stringify(e); } catch (_) { return String(e); }
  }

  function laneIndex(lane) {
    const i = LANES.findIndex((l) => l.id === lane);
    return i < 0 ? 0 : i;
  }

  function nodeKindLabel(node) {
    if (!node) return '';
    if (node.kind === 'worktree') return '지금 작업';
    if (node.kind === 'commit') return node.root ? 'Git 기준 커밋' : 'Git 커밋';
    const lane = LANES.find((l) => l.id === node.lane);
    return lane ? lane.name : String(node.lane || 'AI');
  }

  function fileCount(node) {
    return Array.isArray(node.files) ? node.files.length : 0;
  }

  // 그 시점의 코드 상태가 있는 노드(커밋·지금 작업). 빌드와 파일 전체 보기는 이 노드만 된다.
  const isGitNode = (n) => !!n && (n.kind === 'commit' || n.kind === 'worktree');

  // 머리 글에 쓰는 노드 이름 "Git 커밋 3c536dd", "지금 작업". 타임라인에 없는 노드는 id에서 만든다.
  function nodeName(node, fallbackId) {
    if (!node) {
      const id = String(fallbackId || '');
      if (id === 'git:worktree') return '지금 작업';
      return id.startsWith('git:') ? `커밋 ${short(id.slice(4))}` : id;
    }
    if (node.kind === 'commit') return node.root ? `기준 커밋 ${short(node.sha)}` : `커밋 ${short(node.sha)}`;
    return nodeKindLabel(node);
  }

  function projectName(id) {
    const p = state.projects.find((x) => x.id === id);
    return p ? p.name || p.id : String(id || '');
  }

  // ───────────────────────────── 서버 호출과 알림

  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }

  async function api(path, opts = {}) {
    const headers = Object.assign({ 'X-CV-Token': TOKEN }, opts.headers || {});
    let res;
    try {
      res = await fetch(path, { method: opts.method || 'GET', headers, body: opts.body, cache: 'no-store' });
    } catch (e) {
      throw new ApiError(`서버에 연결할 수 없습니다 (${path.split('?')[0]})`, 0);
    }
    let text = '';
    try { text = await res.text(); } catch (_) { text = ''; }
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (_) { data = null; }
    }
    if (!res.ok) {
      const msg = (data && data.error) || text.slice(0, 200).trim() || res.statusText || '알 수 없는 오류';
      // 서버가 다시 시작되면 토큰이 바뀐다. 전용 창에는 새로고침 메뉴가 없으므로 한 번 스스로 다시 읽는다.
      if (res.status === 403 && msg.includes('토큰')) {
        const last = Number(sessionStorage.getItem('cv-token-reload') || 0);
        if (Date.now() - last > 15000) {
          sessionStorage.setItem('cv-token-reload', String(Date.now()));
          location.reload();
        }
      }
      throw new ApiError(`${msg} (HTTP ${res.status})`, res.status);
    }
    if (data == null) throw new ApiError(`서버 응답(JSON)을 읽을 수 없습니다 (${path.split('?')[0]})`, res.status);
    return data;
  }

  // 화면 아래 알림. 같은 글이 이미 떠 있으면 횟수만 올린다.
  function notify(msg, kind = 'error') {
    const text = String(msg);
    for (const t of el.toasts.children) {
      if (t._msg === text) {
        t._count += 1;
        t.querySelector('.toast-count').textContent = `×${t._count}`;
        armToast(t, kind);
        return;
      }
    }
    const t = document.createElement('div');
    t.className = `toast toast-${kind}`;
    t._msg = text;
    t._count = 1;
    t.innerHTML = '<span class="toast-msg"></span><span class="toast-count"></span><button type="button" class="toast-close" title="닫기">×</button>';
    t.querySelector('.toast-msg').textContent = text;
    t.querySelector('.toast-close').addEventListener('click', () => t.remove());
    el.toasts.appendChild(t);
    while (el.toasts.children.length > 5) el.toasts.firstElementChild.remove();
    armToast(t, kind);
    if (kind === 'error') console.error('[ChangeViewer]', text);
  }

  function armToast(t, kind) {
    clearTimeout(t._timer);
    const ms = kind === 'error' ? 12000 : kind === 'warn' ? 8000 : 4000;
    t._timer = setTimeout(() => t.remove(), ms);
  }

  // ───────────────────────────── 프로젝트

  async function loadProjects(selectId) {
    let data;
    try {
      data = await api('/api/projects');
    } catch (e) {
      notify(`프로젝트 목록을 불러오지 못했습니다: ${e.message}`);
      $('historyCount').textContent = '프로젝트 목록을 불러오지 못했습니다.';
      el.tree.innerHTML = `<div class="empty error">프로젝트 목록을 불러오지 못했습니다.<br>${esc(e.message)}</div>`;
      el.projectSelect.innerHTML = '<option>(없음)</option>';
      return;
    }
    state.projects = Array.isArray(data.projects) ? data.projects : [];
    el.projectSelect.innerHTML = state.projects.length
      ? state.projects.map((p) => `<option value="${esc(p.id)}" title="${esc(p.root || '')}">${esc(p.name || p.id)}</option>`).join('')
      : '<option>(없음)</option>';
    window.CV_TOUR = data.tour === true;
    if (!state.projects.length) {
      $('historyCount').textContent = '열린 저장소가 없습니다. 「＋ 저장소 열기」로 Git 저장소를 추가하세요.';
      el.tree.innerHTML = '<div class="empty">열린 저장소가 없습니다.<br>위의 「＋ 저장소 열기」를 눌러 로컬 Git 저장소 경로를 입력하세요.</div>';
      openRepoDialog();
      return;
    }
    const first = state.projects.find((x) => x.id === selectId) || state.projects[0];
    await selectProject(first.id);
  }

  // 프로젝트의 언어·환경에 맞지 않는 탭(런타임 기록, 프로토콜 등)은 숨기고, 열 수 있는 보기 목록을 돌려준다.
  function applyFeatures(p) {
    const f = p.features || {};
    const show = {
      graph: true, diff: true,
      structure: f.structure !== false, deps: f.structure !== false,
      runtime: f.runtime === true, protocol: f.protocol === true,
    };
    for (const button of $('changeViews').querySelectorAll('[data-view]')) {
      const v = button.dataset.view;
      if (v in show) button.hidden = !show[v];
    }
    const badges = $('langBadges');
    if (badges) {
      const langs = Array.isArray(f.languages) ? f.languages : [];
      badges.innerHTML = langs.slice(0, 5).map((l) => `<span class="lang-badge">${esc(l)}</span>`).join('')
        + (f.buildTool ? `<span class="lang-badge build" title="빌드 확인 도구">${esc(f.buildTool)}</span>` : '')
        + (f.parser ? `<span class="lang-badge parser" title="구조 분석 방식">${esc(f.parser)}</span>` : '');
    }
    return Object.keys(show).filter((k) => show[k]);
  }

  // ───────────────────────────── 저장소 열기
  function openRepoDialog() {
    const dlg = $('openRepoDialog');
    if (!dlg) return;
    $('openRepoError').textContent = '';
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
    setTimeout(() => $('openRepoPath').focus(), 0);
  }

  async function submitOpenRepo(ev) {
    if (ev) ev.preventDefault();
    const path = $('openRepoPath').value.trim();
    if (!path) { $('openRepoError').textContent = '경로를 입력해 주세요.'; return; }
    $('openRepoOk').disabled = true;
    try {
      const res = await api('/api/projects/add', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, remember: $('openRepoRemember').checked }),
      });
      $('openRepoDialog').close();
      if (res.warning) notify(res.warning, 'warn');
      await loadProjects(res.id);
    } catch (e) {
      $('openRepoError').textContent = e.message;
    } finally {
      $('openRepoOk').disabled = false;
    }
  }

  async function selectProject(id) {
    const p = state.projects.find((x) => x.id === id);
    if (!p) return;
    historyDetail.clear();
    state.project = p;
    if (state.historyProject !== p.id) {
      state.historyProject = p.id;
      state.history = null;
      resetSavedPage();
      savedHistory.hours = [];
      savedHistory.key = savedHistory.selected = null;
      $('historyQuery').value = '';
      $('historyHour').innerHTML = '<option value="">전체 시간</option>';
      $('historyHour')._options = null;
      $('historyRows').replaceChildren();
      $('historyCount').textContent = '변경 이력을 불러오는 중…';
    }
    el.projectSelect.value = p.id;
    el.projectSelect.title = p.root || p.name || p.id;
    el.commitBtn.disabled = !p.git;
    el.commitBtn.title = p.git ? '지금 작업을 Git 커밋으로 저장합니다' : '이 프로젝트에는 Git 저장소가 없습니다';
    // 다른 프로젝트의 선택과 아직 오지 않은 응답은 모두 버린다.
    state.seq.changes += 1;
    state.seq.diff += 1;
    state.dataGen = null;
    state.reloadGen = null;
    state.pendingSelect = null;
    state.nodes = [];
    state.nodeById = new Map();
    state.nodeCol = new Map();
    state.selNode = null;
    state.changes = null;
    state.selFile = null;
    state.selHunk = null;
    state.diff = null;
    state.diffKey = null;
    diffCache.clear();
    // 오른쪽 보기·전체 파일·빌드 결과도 프로젝트마다 다르므로 처음으로 돌린다.
    // 진행 중인 빌드(buildJob)는 서버 전체에 하나라서 그대로 두고, 다음 타임라인 응답이 고친다.
    projectStructure.clear();
    runtimeObjects.clear();
    protocolView.clear();
    dependencyView.clear();
    const requestedView = location.hash === '#archive' ? 'graph' : location.hash.slice(1);  // 압축 보관함 탭은 없어졌다
    const allowed = applyFeatures(p);
    setView(allowed.includes(requestedView) && requestedView !== 'structure' ? requestedView
      : (allowed.includes('structure') ? 'structure' : 'graph'));
    refreshProjectView();
    classGraph.clear();
    state.navToken += 1;
    state.source = null;
    state.origins = null;
    state.seq.files += 1;
    state.seq.build += 1;
    state.files = null;
    state.fileSet = null;
    state.filesStale = true;
    state.filesOpen.clear();
    state.filesSel = null;
    state.buildEnabled = false;
    state.lastBuild = null;
    state.buildPanel = null;
    el.fileTree.innerHTML = '';
    el.buildPanel.innerHTML = '';
    el.nodeSummary.innerHTML = '';
    el.tree.innerHTML = '<div class="empty">불러오는 중…</div>';
    renderDiffEmpty();
    renderStatusLine();
    syncBuildControls();
    // 전체 파일 탭이 열려 있으면 이 프로젝트 기준으로 다시 연다(Git이 없으면 안내 문구).
    if (state.leftTab === 'files') setLeftTab('files');
    await loadTimeline({ scrollEnd: true });
  }

  // ───────────────────────────── 타임라인 불러오기

  // opts.keep: 지금 선택을 같은 id가 있으면 유지한다.
  // opts.refresh === false: 서버가 AI 기록 색인을 새로 시작하지 않게 한다(색인 완료 때문에 다시 부를 때).
  // 기준 저장 직후 고를 노드는 state.pendingSelect로 받는다. 겹친 다른 불러오기가 이겨도 그 노드를 고른다.
  async function loadTimeline(opts = {}) {
    const project = state.project;
    if (!project) return false;
    const seq = ++state.seq.timeline;
    const buildSeq = ++state.buildReqSeq;
    setTimelineBusy(true);
    let data;
    try {
      data = await api(`/api/timeline?project=${enc(project.id)}${opts.refresh === false ? '&refresh=0' : ''}`);
    } catch (e) {
      if (seq === state.seq.timeline) {
        setTimelineBusy(false);
        if (!state.nodes.length) $('historyCount').textContent = '변경 이력을 불러오지 못했습니다.';
        notify(`타임라인을 불러오지 못했습니다: ${e.message}`);
        if (!state.nodes.length) el.tree.innerHTML = `<div class="empty error">타임라인을 불러오지 못했습니다.<br>${esc(e.message)}</div>`;
      }
      return false;
    }
    if (seq !== state.seq.timeline || state.project !== project) return false;
    setTimelineBusy(false);
    state.pollFails = 0; // 서버와 다시 통했으니 상태 조회 실패 횟수를 처음부터 센다.
    diffCache.clear();

    const sc = el.timelineScroll;
    const wasAtEnd = sc.scrollLeft + sc.clientWidth >= sc.scrollWidth - 4;
    applyTimeline(data);
    updateHistory();
    renderTimeline();
    if (opts.scrollEnd || wasAtEnd) sc.scrollLeft = sc.scrollWidth;
    // 빌드 상태도 이 응답으로 맞춘다. 조회 사이에 이 화면이 지켜보던 빌드가 끝났으면 알림만 한다
    // (타임라인은 지금 막 받았으므로 다시 부르지 않는다).
    state.buildFails = 0;
    const finished = applyBuildState(buildSeq, data.buildJob, data.lastBuild);
    if (finished) notifyBuildFinished(finished);
    // 파일이 새로 생기거나 지워졌을 수 있으니 전체 파일 목록도 다시 받는다(트리 접힘 상태는 그대로).
    state.filesStale = true;
    ensureFiles();

    // 걸어 둔 노드는 이 불러오기에서 찾든 못 찾든 지운다. 걸어 둔 뒤 시작한 불러오기만
    // 여기까지 오므로(먼저 시작한 것은 순번에서 걸러진다) 이 응답에는 새 커밋이 들어 있어야 한다.
    let target = null;
    const want = state.pendingSelect;
    if (want) {
      state.pendingSelect = null;
      target = findNodeId(want.id, want.sha);
      if (!target) notify('새로 만든 커밋 노드를 타임라인에서 찾지 못했습니다.', 'warn');
    }
    const keep = !target && opts.keep && state.selNode && state.nodeById.has(state.selNode);
    if (!target) target = keep ? state.selNode : defaultNodeId();

    state.dataGen = Number.isInteger(data.dataGen) ? data.dataGen : null;
    state.liveSig = data.sig == null ? null : String(data.sig);
    historyDetail.refresh(historyRevision, state.liveSig);
    setIndex(data.index);
    // 서버는 타임라인 요청 때 AI 기록 색인을 백그라운드로 시작하므로, 이 응답이 idle이어도
    // 잠시 뒤 한 번 더 확인한다. running이면 setIndex가 이미 조회를 예약했다.
    if (!(data.index && data.index.state === 'running')) schedulePoll(FOLLOWUP_MS);
    reloadIfStale();

    if (!target) {
      state.selNode = null;
      state.changes = null;
      renderSummary(null);
      renderBuildPanel(null);
      syncBuildControls();
      el.tree.innerHTML = '<div class="empty">표시할 변경이 없습니다.</div>';
      if (state.view === 'diff') renderDiffEmpty();
      updateTimelineMarks();
      return true;
    }
    // 줄별 출처는 지금 파일 기준이라 커밋·색인 완료·파일 변경 뒤에는 칩이 달라진다. 보기는 그대로 두고
    // 조용히 다시 받는다. 지금 작업의 파일 전체 보기도 같은 이유로 다시 받는다(커밋 상태는 바뀌지 않는다).
    const o = state.origins;
    if (state.view === 'origins' && o) showOrigins(o._path, { from: o._from, silent: true });
    const src = state.source;
    if (state.view === 'source' && src && src.data && src.nodeId === 'git:worktree') {
      showSource(src.nodeId, src.path, { line: src.line, marks: src.marks, stale: src.stale, silent: true, sourceHash: src.sourceHash });
    }
    await selectNode(target, { force: true, silent: keep, preserveScroll: keep, reveal: !keep && !opts.scrollEnd });
    // 파일·커밋 변경 시 전체 클래스 구조·종속 관계도·프로토콜 뷰도 자동으로 최신화한다.
    if (state.view === 'structure' || state.view === 'deps' || state.view === 'protocol') {
      refreshProjectView();
    }
    return true;
  }

  function setTimelineBusy(busy) {
    state.timelineBusy = busy;
    el.refreshBtn.classList.toggle('busy', busy);
    syncTopControls();
  }

  // 머리 막대의 프로젝트 선택과 새로고침. 저장 창이 열린 동안에는 둘 다 막는다.
  function syncTopControls() {
    const modal = !el.commitModal.hidden;
    el.projectSelect.disabled = modal;
    el.refreshBtn.disabled = modal || state.timelineBusy;
  }

  function applyTimeline(data) {
    const nodes = Array.isArray(data.nodes) ? data.nodes.slice() : [];
    // 서버가 시간 순서로 주지만, 혹시 섞여 와도 지금 작업은 항상 맨 끝에 둔다.
    const work = nodes.filter((n) => n.kind === 'worktree');
    const rest = nodes.filter((n) => n.kind !== 'worktree');
    state.nodes = rest.concat(work);
    state.nodeById = new Map();
    state.nodeCol = new Map();
    state.nodes.forEach((n, i) => {
      n._files = new Set((n.files || []).map(normPath));
      state.nodeById.set(n.id, n);
      state.nodeCol.set(n.id, i);
    });
    state.head = data.head || null;
    state.lastCommitTime = toMs(data.lastCommitTime);
    // 서버가 빌드 필드를 아직 주지 않으면 빌드 설정이 없는 것으로 본다.
    state.buildEnabled = data.buildEnabled === true;
    const counts = { git: 0, claude: 0, codex: 0, gemini: 0 };
    for (const n of state.nodes) if (n.kind !== 'worktree' && Object.hasOwn(counts, n.lane)) counts[n.lane] += 1;
    el.timelineCount.textContent = `커밋 ${counts.git} · Claude ${counts.claude} · Codex ${counts.codex} · Gemini ${counts.gemini}`;
  }

  function historyText(value) {
    return String(value || '').normalize('NFC').toLowerCase().replaceAll('\\', '/');
  }

  // 작업 중간에 감지한 변경은 보관함의 영구 ID로 연다. Git/AI 그룹은 기존 노드 탐색을 유지한다.
  const savedHistory = {key:null, busy:null, rows:[], hours:[], cursors:[], next:null,
    version:null, error:'', selected:null};

  function resetSavedPage() {
    savedHistory.busy = null;
    savedHistory.rows = [];
    savedHistory.cursors = [];
    savedHistory.next = null;
    savedHistory.version = null;
    savedHistory.error = '';
  }

  function historyHourKey(when) {
    return when == null ? '시각 미상' : `${dayKey(when)} ${pad2(new Date(when).getHours())}시`;
  }

  function historyRecord(node) {
    const when = changeTime(node);
    const date = when == null ? null : new Date(when);
    const clock = date ? `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}` : '—';
    const saved = node.lane === 'worktree';
    const tool = saved ? 'FS 감지' : LANES.find(lane => lane.id === node.lane)?.name || node.lane;
    const toolFull = saved ? '작업 폴더 감지' : tool;
    const root = historyText(state.project?.root).replace(/\/$/, '');
    const paths = (node.files || []).map(file => root + '/' + historyText(file));
    const fields = historyText([node.title, tool, toolFull, node.kind === 'commit' ? 'Git 커밋' : '', node.sha, ...paths].join('\n'));
    return {node, when, hourKey:historyHourKey(when), clock, tool, toolFull, fields, paths};
  }

  async function refreshSavedHistory() {
    const project = state.project;
    if (!project || $('historyPanel').hidden) return;
    const query = $('historyQuery').value.trim(), hour = $('historyHour').value;
    const key = JSON.stringify([project.id, query, hour]);
    if (savedHistory.key !== key) {
      resetSavedPage();
      savedHistory.key = key;
      renderHistory();
    }
    if (savedHistory.busy) return;
    const request = {};
    savedHistory.busy = request;
    const params = new URLSearchParams({project:project.id, lane:'worktree', hours:'1'});
    if (query) params.set('q', query);
    if (hour) {
      const match = /^(\d{4}-\d{2}-\d{2}) (\d{2})시$/.exec(hour);
      if (match) {
        const start = new Date(match[1]+'T'+match[2]+':00:00').getTime();
        params.set('start', start); params.set('end', start + 3600000);
      } else {
        params.set('end', 1); // 시각 미상으로 고르면 시각이 기록된 중간 변경은 제외한다.
      }
    }
    const anchor = savedHistory.cursors.at(-1);
    if (anchor) params.set('before', anchor.cursor);
    try {
      const data = await api('/api/history?' + params);
      if (savedHistory.busy !== request || state.project !== project) return;
      if (savedHistory.version === data.version && !savedHistory.error) return;
      savedHistory.rows = (data.items || []).map(historyRecord);
      savedHistory.hours = (data.hours || []).map(historyHourKey);
      savedHistory.next = data.nextCursor || null;
      savedHistory.version = data.version;
      savedHistory.error = data.status?.error || '';
      syncHistoryHours();
      renderHistory();
    } catch (err) {
      if (savedHistory.busy === request && state.project === project) {
        savedHistory.error = err.message;
        renderHistory();
      }
    } finally {
      if (savedHistory.busy === request) savedHistory.busy = null;
    }
  }

  function turnHistoryPage(older) {
    if (older) {
      if (!savedHistory.next || !savedHistory.rows.length) return;
      savedHistory.cursors.push({cursor:savedHistory.next, upper:savedHistory.rows.at(-1).when});
    } else if (savedHistory.cursors.length) savedHistory.cursors.pop();
    else return;
    savedHistory.busy = savedHistory.version = null;
    savedHistory.next = null;
    savedHistory.rows = [];
    $('historyRows').scrollTop = 0;
    refreshSavedHistory();
  }

  function updateHistory() {
    state.history = state.nodes.filter(n => n.kind !== 'worktree').map(historyRecord);
    syncHistoryHours();
    renderHistory();
    refreshSavedHistory();
  }

  function syncHistoryHours() {
    const hour = $('historyHour');
    const previousHour = hour.value;
    const hours = new Set([...(state.history || []).map(r => r.hourKey), ...savedHistory.hours]);
    // 실시간 갱신으로 선택한 시간대가 사라져도 다른 시간대의 결과를 몰래 보여 주지 않는다.
    if (previousHour) hours.add(previousHour);
    const options = ['<option value="">전체 시간</option>', ...Array.from(hours).sort().reverse().map(h =>
      `<option value="${esc(h)}">${esc(h)}</option>`)].join('');
    if (hour._options !== options) {
      hour.innerHTML = options;
      hour._options = options;
      hour.value = previousHour;
    }
  }

  function markHistorySelection() {
    const current = savedHistory.selected || state.selNode;
    for (const row of $('historyRows').querySelectorAll('button[data-id]')) {
      row.setAttribute('aria-pressed', String(row.dataset.id === current));
    }
  }

  function renderHistory() {
    if (!state.history) return;
    const list = $('historyRows');
    const scroll = list.scrollTop;
    const active = list.contains(document.activeElement) ? document.activeElement : null;
    const tokens = historyText($('historyQuery').value).trim().split(/\s+/).filter(Boolean);
    const filter = $('historyHour').value;
    const records = state.history;
    const upper = savedHistory.cursors.at(-1)?.upper ?? Infinity;
    const lower = savedHistory.next ? savedHistory.rows.at(-1)?.when ?? -Infinity : -Infinity;
    const hits = records.filter(r => (!filter || filter === r.hourKey) && tokens.every(t => r.fields.includes(t)) &&
      (r.when ?? -Infinity) < upper && (r.when ?? -Infinity) >= lower).concat(savedHistory.rows)
      .sort((a,b) => (b.when ?? -Infinity) - (a.when ?? -Infinity) || a.node.id.localeCompare(b.node.id));
    const paged = savedHistory.cursors.length || savedHistory.next;
    $('historyCount').textContent = `최근 변경순 · ${paged ? '이 구간 ' : ''}${hits.length}건${savedHistory.error ? ' · 중간 변경 갱신 오류' : ''}`;
    $('historyCount').title = savedHistory.error;
    const html = [];
    const current = savedHistory.selected || state.selNode;
    let group;
    for (const {node, hourKey, clock, tool, toolFull, paths} of hits) {
      if (hourKey !== group) {
        html.push(`<h3 class="history-hour">${esc(hourKey)}</h3>`);
        group = hourKey;
      }
      const files = node.files || [];
      const fileIndex = paths.findIndex(path => tokens.some(t => path.includes(t)));
      const path = files[Math.max(fileIndex, 0)] || '';
      const title = node.title || '(제목 없음)';
      const hash = node.sha ? ` · ${short(node.sha)}` : '';
      const stamp = node.kind === 'commit' ? fmtTime(changeTime(node)) : timeRange(node);
      html.push(`<div class="history-item"><button type="button" class="history-entry" data-id="${esc(node.id)}" data-lane="${esc(node.lane)}" aria-pressed="${node.id === current}" aria-expanded="false" title="${esc([title,stamp,path,node.note].filter(Boolean).join('\n'))}">`
        + `<time>${clock}</time><span class="history-tool lane-${esc(node.lane)}" title="${esc(toolFull || tool)}">${esc(tool)}</span>`
        + `<span class="history-description"><b>${esc(title)}</b><small>${esc(path + hash)}</small></span><span class="history-files">파일 ${files.length}개</span></button></div>`);
    }
    if (!html.length) html.push(`<div class="empty">${tokens.length || filter ? '조건에 맞는 이력이 없습니다.' : '저장된 변경 이력이 없습니다.'}</div>`);
    if (paged) {
      html.push('<nav aria-label="시간별 이력 구간">' +
        (savedHistory.cursors.length ? '<button type="button" data-time-page="newer">← 더 최근 이력</button>' : '') +
        (savedHistory.next ? '<button type="button" data-time-page="older">더 이전 이력 →</button>' : '') + '</nav>');
    }
    list.innerHTML = html.join('');
    historyDetail.syncAnchor(list);
    list.scrollTop = scroll;
    if (active?.isConnected) active.focus({preventScroll:true});
    else if (active?.dataset.id) list.querySelector('button[data-id="'+CSS.escape(active.dataset.id)+'"]')?.focus({preventScroll:true});
  }

  function switchHistoryView(chart) {
    $('historyPanel').hidden = chart;
    $('historyFilters').hidden = chart;
    $('timelineChart').hidden = !chart;
    $('historyMode').setAttribute('aria-pressed', String(!chart));
    $('timelineMode').setAttribute('aria-pressed', String(chart));
    if (!chart) refreshSavedHistory();
    if (chart) {
      historyDetail.clear($('historyRows'));
      renderTimeline();
      const col = state.nodeCol.get(state.selNode);
      if (col != null) revealColumn(col);
    }
  }

  function defaultNodeId() {
    const work = state.nodes.find((n) => n.kind === 'worktree');
    if (work) return work.id;
    return state.nodes.length ? state.nodes[state.nodes.length - 1].id : null;
  }

  function findNodeId(id, sha) {
    if (id && state.nodeById.has(id)) return id;
    if (!sha) return null;
    const s = String(sha).toLowerCase();
    const hit = state.nodes.find((n) => n.kind === 'commit' && n.sha
      && (String(n.sha).toLowerCase().startsWith(s) || s.startsWith(String(n.sha).toLowerCase())));
    return hit ? hit.id : null;
  }

  // ───────────────────────────── 타임라인 그리기 (SVG)

  const colX = (i) => PAD_L + i * COL_W + COL_W / 2;
  const colLeft = (i) => PAD_L + i * COL_W;
  const laneTop = (li) => DATE_H + li * LANE_H;
  const laneY = (li) => laneTop(li) + LANE_H / 2;

  // 대략적인 글자 폭(11px 기준). 한글은 넓게 잡는다.
  function textWidth(s) {
    let w = 0;
    for (const ch of s) w += ch.charCodeAt(0) >= 0x1100 ? 11 : 6.3;
    return w;
  }

  function renderLaneLabels() {
    const parts = [];
    parts.push(`<rect class="date-bg" x="0" y="0" width="${LABEL_W}" height="${DATE_H}"/>`);
    LANES.forEach((ln, i) => {
      parts.push(`<rect class="lane-bg lane-bg-${i % 2}" x="0" y="${laneTop(i)}" width="${LABEL_W}" height="${LANE_H}"/>`);
      parts.push(`<circle class="lane-dot lane-${ln.id}" cx="14" cy="${laneY(i)}" r="4"/>`);
      parts.push(`<text class="lane-name" x="24" y="${laneY(i) + 4}">${esc(ln.name)}</text>`);
    });
    el.laneLabels.setAttribute('width', LABEL_W);
    el.laneLabels.setAttribute('height', SVG_H);
    el.laneLabels.innerHTML = parts.join('');
  }

  function renderTimeline() {
    const nodes = state.nodes;
    const n = nodes.length;
    const contentW = PAD_L + n * COL_W + PAD_R;
    const width = Math.max(contentW, el.timelineScroll.clientWidth || 0);
    const lanesH = LANES.length * LANE_H;
    const parts = [];

    // 날짜 줄과 레인 배경
    parts.push(`<rect class="date-bg" x="0" y="0" width="100%" height="${DATE_H}"/>`);
    LANES.forEach((ln, i) => {
      parts.push(`<rect class="lane-bg lane-bg-${i % 2}" x="0" y="${laneTop(i)}" width="100%" height="${LANE_H}"/>`);
    });

    // 노드가 없을 때도 갱신해야 창 크기를 바꿀 때 이전 프로젝트의 너비로 늘지 않는다.
    el.timeline.dataset.contentWidth = String(contentW);
    if (!n) {
      parts.push(`<text class="tl-empty" x="${PAD_L}" y="${laneY(0) + 4}">표시할 노드가 없습니다.</text>`);
      el.timeline.setAttribute('width', width);
      el.timeline.setAttribute('height', SVG_H);
      el.timeline.innerHTML = parts.join('');
      return;
    }

    // 마지막 커밋 이후 AI 수정 → 지금 작업에 포함: 마지막 커밋 열부터 지금 작업 열까지 옅은 띠
    const workIdx = nodes.findIndex((nd) => nd.kind === 'worktree');
    let lastCommitIdx = -1;
    nodes.forEach((nd, i) => { if (nd.kind === 'commit') lastCommitIdx = i; });
    const afterIdx = [];
    nodes.forEach((nd, i) => { if (nd.kind === 'ai' && nd.afterCommit) afterIdx.push(i); });
    if (afterIdx.length && workIdx >= 0) {
      let x0 = colLeft(afterIdx[0]) + 2;
      if (lastCommitIdx >= 0) x0 = Math.min(x0, colX(lastCommitIdx));
      const x1 = colX(workIdx) + COL_W / 2 - 2;
      parts.push(`<rect class="band" x="${x0}" y="${DATE_H}" width="${Math.max(0, x1 - x0)}" height="${lanesH}" rx="4"/>`);
      parts.push(`<text class="band-label" x="${x1}" y="${DATE_H + lanesH + 13}" text-anchor="end">마지막 커밋 이후 → 지금 작업에 포함</text>`);
    }

    // 날짜가 바뀌는 곳: 옅은 세로선과 날짜 라벨
    const bounds = [];
    let prevDay = null;
    nodes.forEach((nd, i) => {
      const ms = toMs(nd.time);
      if (ms == null) return;
      const key = dayKey(ms);
      if (key !== prevDay) {
        bounds.push({ i, ms });
        prevDay = key;
      }
    });
    let prevYear = null;
    bounds.forEach((b, k) => {
      const x = colLeft(b.i);
      const nextX = k + 1 < bounds.length ? colLeft(bounds[k + 1].i) : contentW;
      const d = new Date(b.ms);
      const year = d.getFullYear();
      const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      const wd = WEEK[d.getDay()];
      const full = `${year}-${md} (${wd})`;
      const cands = [];
      if (prevYear === null || year !== prevYear) cands.push(full);
      cands.push(`${md} (${wd})`, md, `${d.getDate()}일`);
      const room = nextX - x - 8;
      const label = cands.find((c) => textWidth(c) <= room) || cands[cands.length - 1];
      prevYear = year;
      if (b.i > 0) parts.push(`<line class="day-line" x1="${x}" y1="3" x2="${x}" y2="${DATE_H + lanesH}"/>`);
      parts.push(`<text class="day-label" x="${x + 4}" y="14"><title>${esc(full)}</title>${esc(label)}</text>`);
    });

    // 고른 노드의 열 강조(위치는 updateTimelineMarks에서 옮긴다)
    parts.push(`<rect id="selCol" class="sel-col" x="-999" y="${DATE_H}" width="${COL_W}" height="${lanesH}" rx="4"/>`);

    // 같은 레인의 노드를 선으로 잇는다. 마지막 커밋 → 지금 작업은 점선이다.
    LANES.forEach((ln, li) => {
      const idx = [];
      nodes.forEach((nd, i) => { if (laneIndex(nd.lane) === li && nd.kind !== 'worktree') idx.push(i); });
      const y = laneY(li);
      if (idx.length > 1) {
        parts.push(`<line class="edge lane-${ln.id}" x1="${colX(idx[0])}" y1="${y}" x2="${colX(idx[idx.length - 1])}" y2="${y}"/>`);
      }
      if (ln.id === 'git' && workIdx >= 0 && idx.length) {
        parts.push(`<line class="edge edge-work lane-git" x1="${colX(idx[idx.length - 1])}" y1="${y}" x2="${colX(workIdx)}" y2="${y}"/>`);
      }
    });

    // 노드
    nodes.forEach((nd, i) => parts.push(nodeSvg(nd, i)));

    el.timeline.setAttribute('width', width);
    el.timeline.setAttribute('height', SVG_H);
    el.timeline.innerHTML = parts.join('');
    updateTimelineMarks();
  }

  function nodeSvg(nd, i) {
    const li = laneIndex(nd.lane);
    const laneId = LANES[li].id;
    const x = colX(i);
    const y = laneY(li);
    const cls = ['node', `lane-${laneId}`, `kind-${NODE_KINDS.has(nd.kind) ? nd.kind : 'other'}`];
    let shape = '';
    let label = '';
    if (nd.kind === 'commit' && nd.root) {
      cls.push('root');
      shape = '<path class="shape commit" d="M0 -8 L8 0 L0 8 L-8 0 Z"/>';
      label = '<text class="node-label" y="-16" text-anchor="middle">기준</text>';
    } else if (nd.kind === 'commit') {
      shape = '<circle class="shape commit" r="6.5"/>';
    } else if (nd.kind === 'worktree') {
      const empty = fileCount(nd) === 0;
      if (empty) cls.push('empty');
      shape = '<circle class="shape work" r="7.5"/>';
      label = '<text class="node-label" y="-16" text-anchor="middle">지금</text>'
        + (empty ? '<text class="node-label sub" y="25" text-anchor="middle">변경 없음</text>' : '');
    } else {
      const st = STATE_INFO[nd.state] ? nd.state : 'present';
      cls.push(`state-${st}`);
      if (st === 'partial') {
        shape = '<circle class="shape partial-ring" r="6.5"/><path class="shape partial-fill" d="M-6.5 0 A6.5 6.5 0 0 0 6.5 0 Z"/>';
      } else if (st === 'gone') {
        shape = '<circle class="shape gone" r="6"/>';
      } else {
        shape = '<circle class="shape present" r="6.5"/>';
      }
      if (nd.afterCommit) cls.push('after-commit');
    }
    // Git 노드: 빌드 중이면 도는 점선 링(updateTimelineMarks가 켠다), 끝난 빌드가 있으면 오른쪽 위 작은 표시.
    // 표시는 "기준"·"지금" 글자(y -16 위쪽)와 겹치지 않게 오른쪽 아래로 조금 내려 둔다.
    let build = '';
    if (isGitNode(nd)) {
      build = '<circle class="ring-build" r="13.5"/>';
      const info = BUILD_STATE[nd.build && nd.build.state];
      if (info) build += `<g class="bmark bm-${info.cls}" transform="translate(10,-8)"><circle r="5.2"/><text y="2.9" text-anchor="middle">${esc(info.sym)}</text></g>`;
    }
    return `<g class="${cls.join(' ')}" data-id="${esc(nd.id)}" transform="translate(${x},${y})">`
      + '<circle class="ring-file" r="12.5"/><circle class="ring-sel" r="10"/>'
      + shape + label + build
      + '<circle class="hit" r="15"/></g>';
  }

  // 선택·파일 강조 표시만 바꾼다(다시 그리지 않음).
  function updateTimelineMarks() {
    const selPath = state.selFile ? normPath(state.selFile) : null;
    const job = ownJob();
    let hits = 0;
    for (const g of el.timeline.querySelectorAll('g.node')) {
      const nd = state.nodeById.get(g.getAttribute('data-id'));
      if (!nd) continue;
      g.classList.toggle('selected', nd.id === state.selNode);
      g.classList.toggle('building', !!job && job.nodeId === nd.id);
      const hit = !!selPath && nd._files.has(selPath);
      g.classList.toggle('file-hl', hit);
      if (hit) hits += 1;
    }
    state.fileNodeCount = hits;
    const col = el.timeline.querySelector('#selCol');
    if (col) {
      const i = state.nodeCol.get(state.selNode);
      col.setAttribute('x', i == null ? -999 : colLeft(i));
    }
  }

  // 그 열이 보이도록 가로 스크롤한다.
  function revealColumn(i) {
    if (i == null) return;
    const sc = el.timelineScroll;
    const x = colX(i);
    if (x < sc.scrollLeft + 30 || x > sc.scrollLeft + sc.clientWidth - 30) {
      sc.scrollLeft = Math.max(0, x - sc.clientWidth / 2);
    }
  }

  function fitTimelineWidth() {
    const contentW = Number(el.timeline.dataset.contentWidth) || 0;
    el.timeline.setAttribute('width', Math.max(contentW, el.timelineScroll.clientWidth || 0));
  }

  // ───────────────────────────── 툴팁

  let tipId = null;

  function tipHtml(nd) {
    const lane = LANES[laneIndex(nd.lane)].id;
    const rows = [];
    rows.push(`<div class="tip-head"><span class="chip lane-${lane}">${esc(nodeKindLabel(nd))}</span><span class="tip-time">${esc(timeRange(nd))}</span></div>`);
    rows.push(`<div class="tip-title">${esc(nd.title || '(제목 없음)')}</div>`);
    const files = fileCount(nd);
    if (nd.kind === 'worktree' && files === 0) {
      rows.push('<div class="tip-meta">변경 없음 · 마지막 커밋과 같습니다</div>');
    } else {
      rows.push(`<div class="tip-meta">파일 ${files}개 · ${addDelHtml(nd.add, nd.del)}</div>`);
    }
    if (nd.kind === 'commit') {
      const who = [nd.author, short(nd.sha)].filter(Boolean).map(esc).join(' · ');
      if (who) rows.push(`<div class="tip-meta dim">${who}</div>`);
      if (nd.root) rows.push('<div class="tip-note">첫 커밋: 전체 추가가 아니라 이후 비교의 기준입니다.</div>');
    }
    if (isGitNode(nd)) {
      const job = ownJob();
      const info = BUILD_STATE[nd.build && nd.build.state];
      if (job && job.nodeId === nd.id) rows.push('<div class="tip-meta build-run">빌드 중…</div>');
      else if (info) rows.push(`<div class="tip-meta bs-${info.cls}">빌드 ${esc(buildLine(nd.build))}${nd.build.finishedAt ? ` · ${esc(fmtShort(nd.build.finishedAt))}` : ''}</div>`);
    }
    if (nd.kind === 'ai') {
      const meta = [`편집 ${Number(nd.edits) || 0}회`];
      if (nd.session) meta.push(`세션 ${esc(nd.session)}`);
      rows.push(`<div class="tip-meta dim">${meta.join(' · ')}</div>`);
      const st = STATE_INFO[nd.state];
      if (st) rows.push(`<div class="tip-state state-${esc(nd.state)}">${esc(st.short)}: ${esc(st.long)}</div>`);
      if (nd.afterCommit) rows.push('<div class="tip-note">마지막 커밋 이후 → 지금 작업에 포함</div>');
    }
    if (state.selFile && nd._files && nd._files.has(normPath(state.selFile))) {
      rows.push(`<div class="tip-note file">고른 파일을 바꿨습니다: ${esc(baseName(state.selFile))}</div>`);
    }
    return rows.join('');
  }

  function showTip(nd, cx, cy) {
    if (tipId !== nd.id) {
      el.tooltip.innerHTML = tipHtml(nd);
      tipId = nd.id;
    }
    el.tooltip.hidden = false;
    const r = el.tooltip.getBoundingClientRect();
    let x = cx + 14;
    let y = cy + 16;
    if (x + r.width > window.innerWidth - 8) x = Math.max(8, cx - r.width - 14);
    if (y + r.height > window.innerHeight - 8) y = Math.max(8, cy - r.height - 12);
    el.tooltip.style.left = `${x}px`;
    el.tooltip.style.top = `${y}px`;
  }

  function hideTip() {
    el.tooltip.hidden = true;
    tipId = null;
  }

  // ───────────────────────────── 노드 선택 → 변경 목록

  async function selectNode(id, opts = {}) {
    const node = state.nodeById.get(id);
    if (!node) return;
    const same = state.selNode === id;
    if (same && state.changes && !opts.force) return;
    if (!same) {
      // 새 노드는 폴더를 모두 펼친 상태로 시작한다.
      state.collapsed.clear();
      state.foldedFiles.clear();
      state.selHunk = null;
    }
    state.selNode = id;
    markHistorySelection();
    if (state.view === 'graph') showClassGraph();
    updateTimelineMarks();
    if (opts.reveal) revealColumn(state.nodeCol.get(id));
    renderSummary(node);
    renderBuildPanel(node, opts);
    syncBuildControls();
    await loadChanges(node, opts);
  }

  // opts.delay: 이만큼 기다린 뒤에 부른다. 그 사이 다른 노드를 고르면 이 요청은 보내지 않는다(←/→ 키).
  async function loadChanges(node, opts = {}) {
    const project = state.project;
    const seq = ++state.seq.changes;
    if (!opts.silent) {
      state.changes = null;
      el.tree.innerHTML = '<div class="empty">불러오는 중…</div>';
    }
    // 오른쪽 칸은 비교 보기일 때만 이 함수가 바꾼다. 파일 전체·줄별 출처 보기는 타임라인을
    // 다시 불러와도(색인·빌드 완료) 그대로 둔다.
    if (opts.delay) {
      // 기다리는 동안 오른쪽에 이전 노드의 비교가 이 노드의 것처럼 남지 않게 비우고, 오는 중인 비교도 버린다.
      if (state.view === 'diff') {
        state.seq.diff += 1;
        renderDiffEmpty();
      }
      await wait(opts.delay);
      if (seq !== state.seq.changes) return;
    }
    let data;
    try {
      data = await api(`/api/changes?project=${enc(project.id)}&node=${enc(node.id)}`);
    } catch (e) {
      if (seq !== state.seq.changes || state.project !== project) return;
      state.changes = null;
      el.tree.innerHTML = `<div class="empty error">바뀐 파일 목록을 불러오지 못했습니다.<br>${esc(e.message)}</div>`;
      // 이전 노드의 비교가 이 노드의 것처럼 남지 않게 오른쪽도 비우고, 오는 중인 비교 응답도 버린다.
      if (state.view === 'diff') {
        state.seq.diff += 1;
        renderDiffEmpty();
      }
      // 고른 파일·위치도 지워서 타임라인 강조 링이 보이지 않는 파일 기준으로 남지 않게 한다.
      state.selFile = null;
      state.selHunk = null;
      updateTimelineMarks();
      notify(`바뀐 파일 목록을 불러오지 못했습니다: ${e.message}`);
      return;
    }
    if (seq !== state.seq.changes || state.project !== project || state.selNode !== node.id) return;
    data.files = Array.isArray(data.files) ? data.files : [];
    data.forNode = node.id; // 노드 요약의 규칙 합계는 이 목록이 그 노드의 것일 때만 보여 준다
    state.changes = data;
    // 지금 작업은 파일이 바뀌면 비교 내용도 달라지므로, 목록을 새로 받으면 그 노드의 비교 기억을 버린다.
    if (node.kind === 'worktree') dropDiffCache(project.id, node.id);
    // 규칙 합계가 이 목록에서 나오므로 요약은 늘 다시 그린다.
    renderSummary(data.node && data.node.id === node.id ? Object.assign({}, node, data.node) : node);

    // 다른 노드로 옮겨도 같은 파일이 있으면 그 파일을 계속 본다.
    const keep = state.selFile ? data.files.find((f) => samePath(f.path, state.selFile)) : null;
    if (keep) {
      state.selFile = keep.path;
      if (state.selHunk != null && !(keep.hunks && keep.hunks[state.selHunk])) state.selHunk = null;
    } else {
      state.selFile = null;
      state.selHunk = null;
    }
    renderTree();
    updateTimelineMarks();
    if (state.selFile) {
      const row = el.tree.querySelector('.t-file.sel');
      if (row) row.scrollIntoView({ block: 'nearest' });
    }
    if (state.view !== 'diff') {
      // 다른 보기에 있는 동안 비교 머리의 "비교로 돌아가기" 가능 여부가 이 목록에 따라 달라진다.
      if (state.view === 'source') renderSourceHeader();
      if (state.view === 'origins') renderOriginsHeader();
      return;
    }
    if (state.selFile) await loadDiff({ silent: opts.silent, preserveScroll: opts.preserveScroll });
    else renderDiffEmpty();
  }

  function renderSummary(node) {
    if (!node) {
      el.nodeSummary.innerHTML = '';
      return;
    }
    const lane = LANES[laneIndex(node.lane)].id;
    const files = fileCount(node);
    const rows = [];
    rows.push(`<div class="sum-top"><span class="chip lane-${lane}">${esc(nodeKindLabel(node))}</span><span class="sum-time">${esc(timeRange(node))}</span></div>`);
    rows.push(`<div class="sum-title" title="${esc(node.title || '')}">${esc(node.title || '(제목 없음)')}</div>`);
    const meta = [];
    meta.push(node.kind === 'worktree' && files === 0 ? '변경 없음' : `파일 ${files}개 · ${addDelHtml(node.add, node.del)}`);
    if (node.kind === 'commit') {
      if (node.author) meta.push(esc(node.author));
      if (node.sha) meta.push(`<span class="mono">${esc(short(node.sha))}</span>`);
    }
    if (node.kind === 'ai') {
      meta.push(`편집 ${Number(node.edits) || 0}회`);
      if (node.session) meta.push(`세션 <span class="mono">${esc(node.session)}</span>`);
    }
    rows.push(`<div class="sum-meta">${meta.join(' · ')}</div>`);
    const rules = state.changes && state.changes.forNode === node.id ? state.changes.rules : null;
    if (rules) rows.push(ruleSummaryHtml(rules));
    if (node.kind === 'commit' && node.root) {
      rows.push('<div class="sum-note">기준 커밋입니다. 파일을 전부 추가한 것이 아니라, 이후 변경을 비교하는 기준입니다.</div>');
    }
    if (node.kind === 'worktree') {
      const included = state.nodes.filter((n) => n.kind === 'ai' && n.afterCommit).length;
      if (included) rows.push(`<div class="sum-note">마지막 커밋 이후 AI 수정 ${included}개가 이 작업에 들어 있습니다(타임라인의 띠).</div>`);
    }
    if (node.kind === 'ai') {
      const st = STATE_INFO[node.state];
      if (st) rows.push(`<div class="sum-note state-${esc(node.state)}">${esc(st.long)}</div>`);
      if (node.afterCommit) rows.push('<div class="sum-note">마지막 커밋 이후의 수정이라 지금 작업에 들어 있습니다.</div>');
    }
    el.nodeSummary.innerHTML = rows.join('');
  }

  // ───────────────────────────── 파일 트리

  const baseName = (p) => {
    const s = String(p).replace(/\\/g, '/');
    return s.slice(s.lastIndexOf('/') + 1);
  };

  // 경로 목록을 폴더 나무로 만든다. 파일 없이 하위 폴더 하나만 있는 폴더는 한 줄로 합친다.
  function buildTree(files) {
    const mk = (name, path) => ({ name, path, dirs: new Map(), files: [], count: 0 });
    const root = mk('', '');
    files.forEach((f, idx) => {
      const parts = String(f.path).replace(/\\/g, '/').split('/').filter(Boolean);
      const name = parts.pop() || String(f.path);
      let cur = root;
      cur.count += 1;
      let p = '';
      for (const part of parts) {
        p = p ? `${p}/${part}` : part;
        if (!cur.dirs.has(part)) cur.dirs.set(part, mk(part, p));
        cur = cur.dirs.get(part);
        cur.count += 1;
      }
      cur.files.push({ f, idx, name });
    });
    const compact = (d) => {
      for (const [k, first] of [...d.dirs]) {
        let c = first;
        while (c.files.length === 0 && c.dirs.size === 1) {
          const only = c.dirs.values().next().value;
          c = Object.assign({}, only, { name: `${c.name}/${only.name}` });
        }
        d.dirs.set(k, c);
        compact(c);
      }
    };
    compact(root);
    return root;
  }

  const byName = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });

  function renderTree() {
    const data = state.changes;
    const node = state.nodeById.get(state.selNode);
    if (!data) {
      el.tree.innerHTML = '';
      return;
    }
    if (!data.files.length) {
      const msg = node && node.kind === 'worktree'
        ? '변경 없음<br><span class="dim">마지막 커밋 이후 바뀐 파일이 없습니다.</span>'
        : '바뀐 파일이 없습니다.';
      el.tree.innerHTML = `<div class="empty">${msg}</div>`;
      return;
    }
    el.tree.innerHTML = dirHtml(buildTree(data.files), 0, CHANGE_TREE);
  }

  // 폴더 HTML은 두 트리가 같이 쓴다. 트리마다 다른 것은 접힘 상태와 파일 줄 모양뿐이다.
  // tv.isCollapsed(폴더 경로) → 접혔는지, tv.file(항목, 깊이) → 파일 줄 HTML.
  function dirHtml(dir, depth, tv) {
    let h = '';
    for (const sub of [...dir.dirs.values()].sort(byName)) {
      const collapsed = tv.isCollapsed(sub.path);
      h += `<div class="t-folder${collapsed ? ' collapsed' : ''}" data-path="${esc(sub.path)}">`
        + `<div class="t-row t-dir" data-act="dir" style="--d:${depth}" title="${esc(sub.path)}">`
        + `<span class="caret"></span><span class="t-name">${esc(sub.name)}</span><span class="t-count">${sub.count}</span></div>`
        + `<div class="t-children">${dirHtml(sub, depth + 1, tv)}</div></div>`;
    }
    for (const item of dir.files.slice().sort(byName)) h += tv.file(item, depth);
    return h;
  }

  // 폴더 줄을 눌러 접고 편다. set이 접은 폴더를 기억하면 openSet=false, 펼친 폴더를 기억하면 true.
  function toggleFolder(row, set, openSet) {
    const folder = row.parentElement;
    const path = folder.getAttribute('data-path');
    const collapsed = folder.classList.toggle('collapsed');
    if (collapsed !== openSet) set.add(path); else set.delete(path);
  }

  function fileHtml(item, depth) {
    const f = item.f;
    const hunks = Array.isArray(f.hunks) ? f.hunks : [];
    const sel = state.selFile != null && samePath(f.path, state.selFile);
    const folded = state.foldedFiles.has(f.path);
    const st = String(f.status || 'M').toUpperCase().charAt(0);
    const tags = [];
    if (f.eol) tags.push(`<span class="tag tag-eol" title="줄바꿈 바뀜: ${esc(eolText(f.eol))}">EOL</span>`);
    if (f.binary) tags.push('<span class="tag tag-bin" title="바이너리 파일이라 내용 비교를 할 수 없습니다">BIN</span>');
    if (f.baseline) tags.push('<span class="tag tag-base" title="기준 커밋의 파일입니다">기준</span>');
    tags.push(ruleTagsHtml(f.rules));
    if (f.state && STATE_INFO[f.state]) {
      tags.push(`<span class="tag tag-state state-${esc(f.state)}" title="${esc(STATE_INFO[f.state].long)}">${esc(STATE_INFO[f.state].short)}</span>`);
    }
    let h = `<div class="t-file${sel ? ' sel' : ''}${folded ? ' folded' : ''}${f.state === 'gone' ? ' gone' : ''}" data-f="${item.idx}">`
      + `<div class="t-row t-filerow" data-act="file" style="--d:${depth}" title="${esc(f.path)}">`
      + (hunks.length ? '<span class="caret" data-act="fold" title="위치 목록 접기/펴기"></span>' : '<span class="caret none"></span>')
      + `<span class="st st-${esc(st)}">${esc(st)}</span>`
      + `<span class="t-name">${esc(item.name)}</span>`
      + tags.join('')
      + `<span class="badge">${addDelHtml(f.add, f.del)}</span></div>`;
    if (hunks.length) {
      h += '<div class="t-hunks">';
      hunks.forEach((hk, hi) => {
        const hsel = sel && state.selHunk === hi;
        const scope = hk.scope ? esc(hk.scope) : '<span class="dim">(위치)</span>';
        // AI 노드는 위치마다 상태가 올 수 있다(계약 밖의 선택 필드). 있으면 덮어써진 위치를 흐리게 한다.
        const hst = STATE_INFO[hk.state] ? hk.state : null;
        const htitle = `${hk.scope || '(위치)'} · 줄 ${num(hk.line) || '?'}${hst ? ` · ${STATE_INFO[hst].short}` : ''}`;
        h += `<div class="t-row t-hunk${hsel ? ' sel' : ''}${hst ? ` hstate-${hst}` : ''}" data-act="hunk" data-f="${item.idx}" data-h="${hi}" style="--d:${depth + 1}"`
          + ` title="${esc(htitle)}">`
          + `<span class="h-scope">${scope}</span><span class="h-line">줄 ${esc(num(hk.line) || '?')}</span>`
          + `<span class="h-stat">${addDelHtml(hk.add, hk.del)}</span></div>`;
      });
      h += '</div>';
    }
    return h + '</div>';
  }

  function markTreeSelection() {
    const files = state.changes ? state.changes.files : [];
    for (const fe of el.tree.querySelectorAll('.t-file')) {
      const f = files[Number(fe.getAttribute('data-f'))];
      fe.classList.toggle('sel', !!f && samePath(f.path, state.selFile));
    }
    for (const he of el.tree.querySelectorAll('.t-hunk')) {
      const f = files[Number(he.getAttribute('data-f'))];
      const on = !!f && samePath(f.path, state.selFile) && state.selHunk === Number(he.getAttribute('data-h'));
      he.classList.toggle('sel', on);
    }
  }

  function onTreeClick(ev) {
    const target = ev.target.closest('[data-act]');
    if (!target || !el.tree.contains(target)) return;
    const act = target.getAttribute('data-act');
    if (act === 'dir') {
      toggleFolder(target, state.collapsed, false);
      return;
    }
    const files = state.changes ? state.changes.files : [];
    const fileEl = target.closest('.t-file');
    const f = fileEl ? files[Number(fileEl.getAttribute('data-f'))] : null;
    if (!f) return;
    if (act === 'fold') {
      const now = fileEl.classList.toggle('folded');
      if (now) state.foldedFiles.add(f.path); else state.foldedFiles.delete(f.path);
      return;
    }
    if (act !== 'file' && act !== 'hunk') return;
    // 바뀐 파일을 고르면 언제나 비교 보기다(파일 전체·줄별 출처 보기에서 왔어도).
    state.navToken += 1;
    setView('diff');
    // 진단에서 붙인 "줄 번호가 다를 수 있음" 띠는 그 진단 줄에 대한 것이라 직접 고르면 뗀다.
    for (const x of el.diffNotices.querySelectorAll('.stale-build')) x.remove();
    selectFile(f.path, act === 'hunk' ? Number(target.getAttribute('data-h')) : null);
  }

  // ───────────────────────────── 전체 파일 트리 (왼쪽 "전체 파일" 탭)

  // 바뀐 파일 트리와 같은 폴더 HTML을 쓰지만 접힘 상태(filesOpen)·클릭 처리·컨테이너는 따로다.
  const CHANGE_TREE = { isCollapsed: (p) => state.collapsed.has(p), file: fileHtml };
  const FILE_TREE = { isCollapsed: (p) => !state.filesOpen.has(p), file: plainFileHtml };

  function plainFileHtml(item, depth) {
    const sel = state.filesSel != null && samePath(item.f.path, state.filesSel);
    return `<div class="t-file plain${sel ? ' sel' : ''}" data-f="${item.idx}">`
      + `<div class="t-row t-filerow" data-act="file" style="--d:${depth}" title="${esc(item.f.path)} · 누르면 줄별 출처">`
      + `<span class="caret none"></span><span class="t-name">${esc(item.name)}</span></div></div>`;
  }

  function renderFileTree() {
    const files = state.files;
    if (!files) {
      el.fileTree.innerHTML = '';
      return;
    }
    if (!files.length) {
      el.fileTree.innerHTML = '<div class="empty">지금 작업 폴더에 Git이 다루는 파일이 없습니다.</div>';
      return;
    }
    const top = el.fileTree.scrollTop;
    el.fileTree.innerHTML = `<div class="ft-head">지금 작업 폴더 파일 ${files.length}개 · 파일을 누르면 줄별 출처</div>`
      + dirHtml(buildTree(files.map((p) => ({ path: p }))), 0, FILE_TREE);
    el.fileTree.scrollTop = top;
  }

  function markFileTreeSelection() {
    const files = state.files || [];
    for (const fe of el.fileTree.querySelectorAll('.t-file')) {
      fe.classList.toggle('sel', samePath(files[Number(fe.getAttribute('data-f'))], state.filesSel));
    }
  }

  function onFileTreeClick(ev) {
    const target = ev.target.closest('[data-act]');
    if (!target || !el.fileTree.contains(target)) return;
    const act = target.getAttribute('data-act');
    if (act === 'dir') {
      toggleFolder(target, state.filesOpen, true);
      return;
    }
    if (act !== 'file') return;
    const fe = target.closest('.t-file');
    const path = fe && state.files ? state.files[Number(fe.getAttribute('data-f'))] : null;
    if (path == null) return;
    state.navToken += 1;
    state.filesSel = path;
    markFileTreeSelection();
    showOrigins(path, { from: 'files' });
  }

  // 전체 파일 목록을 (다시) 받는다. 낡지 않았으면 다시 묻지 않는다. 받는 동안 이전 목록은 그대로 보여 준다.
  async function ensureFiles() {
    const project = state.project;
    if (!project || !project.git || (state.files && !state.filesStale)) return;
    const seq = ++state.seq.files;
    state.filesStale = false; // 받는 동안 또 부르지 않게 한다. 실패하면 되돌린다.
    if (!state.files) el.fileTree.innerHTML = '<div class="empty">불러오는 중…</div>';
    let data;
    try {
      data = await api(`/api/files?project=${enc(project.id)}`);
    } catch (e) {
      if (seq !== state.seq.files || state.project !== project) return;
      state.filesStale = true;
      if (!state.files) el.fileTree.innerHTML = `<div class="empty error">파일 목록을 불러오지 못했습니다.<br>${esc(e.message)}</div>`;
      if (state.leftTab === 'files') notify(`파일 목록을 불러오지 못했습니다: ${e.message}`);
      return;
    }
    if (seq !== state.seq.files || state.project !== project) return;
    const list = Array.isArray(data.files) ? data.files.filter((x) => typeof x === 'string' && x) : [];
    state.files = list;
    state.fileSet = new Set(list.map(normPath));
    renderFileTree();
    // 비교 머리의 "줄별 출처" 버튼은 이 목록에 그 파일이 있는지에 따라 켜고 끈다.
    if (state.view === 'diff' && state.diff) renderDiffHeader();
  }

  function setLeftTab(tab) {
    const t = tab === 'files' ? 'files' : 'changes';
    state.leftTab = t;
    el.changesBox.hidden = t !== 'changes';
    el.fileTree.hidden = t !== 'files';
    for (const b of el.leftTabs.querySelectorAll('[data-tab]')) {
      const on = b.getAttribute('data-tab') === t;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    if (t === 'files') {
      if (!state.project || state.project.git) ensureFiles();
      else el.fileTree.innerHTML = '<div class="empty">이 프로젝트에는 Git 저장소가 없어 파일 목록을 만들 수 없습니다.</div>';
    }
  }

  function currentFileEntry() {
    if (!state.changes || state.selFile == null) return null;
    return state.changes.files.find((f) => samePath(f.path, state.selFile)) || null;
  }

  // ───────────────────────────── 규칙 검사 표시
  // 서버(cv_rules.check) 결과를 그대로 그린다. 파일 트리의 개수(/api/changes)와 비교 화면의 줄 표시(/api/diff)는
  // 서버에서 같은 검사 결과로 만들므로 서로 다르지 않다. 규칙이 없는 프로젝트는 rules가 없어 아무것도 그리지 않는다.

  const RULE_SEV = Object.assign(Object.create(null), { error: '오류', warning: '주의' });

  // 결과 하나의 설명 글: "오류 · 메시지 (맞은 글자) · 출처". 추정 검사는 "주의(추정)"으로 적는다.
  function ruleText(m) {
    const sev = (RULE_SEV[m.sev] || '규칙') + (m.est ? '(추정)' : '');
    const hit = m.hit ? ` (${m.hit})` : '';
    return `${sev} · ${m.msg || m.id || ''}${hit}${m.src ? ` · ${m.src}` : ''}`;
  }

  // 파일 트리의 파일별 개수. 0이면 그리지 않는다.
  function ruleTagsHtml(rc) {
    if (!rc || !rc.applies) return '';
    const e = Number(rc.error) || 0;
    const w = Number(rc.warning) || 0;
    let h = '';
    if (e) h += `<span class="tag tag-rule-error" title="규칙 오류 ${e}개 (추가·바뀐 줄만 검사)">오류 ${e}</span>`;
    if (w) h += `<span class="tag tag-rule-warning" title="규칙 주의(추정) ${w}개 (추가·바뀐 줄만 검사)">주의 ${w}</span>`;
    return h;
  }

  function ruleSummaryHtml(rules) {
    const e = Number(rules.error) || 0;
    const w = Number(rules.warning) || 0;
    const cls = e ? 'rule-error' : w ? 'rule-warning' : 'rule-ok';
    return `<div class="sum-note ${cls}" title="추가·바뀐 줄만 검사합니다. 주의는 이름·구조를 짐작한 결과입니다.">`
      + `규칙: 오류 ${e} · 주의 ${w}</div>`;
  }

  // 행 번호 → 그 행의 결과 목록
  function ruleMarks(rules) {
    const map = new Map();
    for (const m of (rules && Array.isArray(rules.marks) ? rules.marks : [])) {
      const i = Number(m.row);
      if (Number.isInteger(i) && Array.isArray(m.items) && m.items.length) map.set(i, m.items);
    }
    return map;
  }

  function ruleNoticesHtml(rules) {
    if (!rules) return [];
    if (!rules.applies) return ['<div class="notice muted">규칙 검사 대상이 아닌 파일입니다(확장자).</div>'];
    const e = Number(rules.error) || 0;
    const w = Number(rules.warning) || 0;
    if (!e && !w) return [];
    const out = [`<div class="notice ${e ? 'rule-error' : 'warn'}">규칙: 오류 ${e} · 주의 ${w}`
      + ' <span class="dim">· 추가·바뀐 줄만 검사 · 표시한 줄 번호에 마우스를 올리거나 누르면 내용</span></div>'];
    for (const m of (Array.isArray(rules.file) ? rules.file : [])) {
      out.push(`<div class="notice ${m.sev === 'error' ? 'rule-error' : 'warn'}">${esc(ruleText(m))}</div>`);
    }
    return out;
  }

  // ───────────────────────────── 파일 선택 → 좌우 비교

  async function selectFile(path, hunkIdx) {
    state.selFile = path;
    state.selHunk = Number.isInteger(hunkIdx) ? hunkIdx : null;
    markTreeSelection();
    updateTimelineMarks();
    const key = diffKey(state.project ? state.project.id : '', state.selNode, path);
    if (state.diffKey !== key || !state.diff) {
      const ok = await loadDiff({});
      if (!ok) return;
    } else {
      renderDiffHeader();
    }
    if (state.selHunk != null) jumpToHunk(state.selHunk);
    else if (state.diffKey === key) el.diffBody.scrollTop = 0;
  }

  // 비교 기억의 키. 노드 id(예: git:worktree)는 프로젝트마다 같을 수 있어 프로젝트 id도 넣는다.
  const diffKey = (projectId, nodeId, path) => `${projectId}\n${nodeId}\n${path}`;

  // 한 프로젝트의 한 노드에 대한 비교 기억을 모두 버린다.
  function dropDiffCache(projectId, nodeId) {
    const prefix = diffKey(projectId, nodeId, '');
    for (const k of [...diffCache.keys()]) if (k.startsWith(prefix)) diffCache.delete(k);
  }

  async function loadDiff(opts = {}) {
    const project = state.project;
    const nodeId = state.selNode;
    const path = state.selFile;
    if (!project || !nodeId || path == null) return false;
    const key = diffKey(project.id, nodeId, path);
    const seq = ++state.seq.diff;
    let data = diffCache.get(key);
    if (!data) {
      if (!opts.silent) {
        renderDiffLoading(path);
        // 화면이 "불러오는 중"으로 바뀌었으니 이전 비교는 더 이상 보이지 않는다. 비워 두어야 받는 동안
        // 이전 파일을 다시 골랐을 때 selectFile이 "이미 보이는 비교"로 여기고 건너뛰지 않는다
        // (건너뛰면 늦게 온 이 응답이 그 파일 화면을 덮는다).
        state.diff = null;
        state.diffKey = null;
      }
      try {
        data = await api(`/api/diff?project=${enc(project.id)}&node=${enc(nodeId)}&path=${enc(path)}`);
      } catch (e) {
        if (seq !== state.seq.diff || state.project !== project) return false;
        state.diff = null;
        state.diffKey = null;
        renderDiffError(path, e.message);
        notify(`비교 내용을 불러오지 못했습니다: ${e.message}`);
        return false;
      }
      if (seq !== state.seq.diff || state.project !== project) return false;
      data.rows = Array.isArray(data.rows) ? data.rows : [];
      data.hunks = Array.isArray(data.hunks) ? data.hunks : [];
      diffCache.set(key, data);
      while (diffCache.size > DIFF_CACHE_MAX) diffCache.delete(diffCache.keys().next().value);
    }
    const top = opts.preserveScroll ? el.diffBody.scrollTop : 0;
    state.diff = data;
    state.diffKey = key;
    renderDiff();
    el.diffBody.scrollTop = top;
    return true;
  }

  function renderDiffEmpty() {
    state.diff = null;
    state.diffKey = null;
    el.diffHeader.innerHTML = '<span class="dim">비교</span>';
    el.diffNotices.innerHTML = '';
    const node = state.nodeById.get(state.selNode);
    const hasFiles = state.changes && state.changes.files.length;
    el.diffBody.innerHTML = node && hasFiles
      ? '<div class="empty big">왼쪽에서 파일이나 바뀐 위치를 고르세요.</div>'
      : '<div class="empty big"></div>';
  }

  function renderDiffLoading(path) {
    el.diffHeader.innerHTML = pathHtml(path);
    el.diffNotices.innerHTML = '';
    el.diffBody.innerHTML = '<div class="empty big">불러오는 중…</div>';
  }

  function renderDiffError(path, msg) {
    el.diffHeader.innerHTML = pathHtml(path);
    el.diffNotices.innerHTML = '';
    el.diffBody.innerHTML = `<div class="empty big error">비교 내용을 불러오지 못했습니다.<br>${esc(msg)}</div>`;
  }

  function pathHtml(path) {
    const s = String(path).replace(/\\/g, '/');
    const cut = s.lastIndexOf('/');
    const dir = cut >= 0 ? s.slice(0, cut + 1) : '';
    return `<span class="d-path" title="${esc(s)}"><span class="dim">${esc(dir)}</span><b>${esc(s.slice(cut + 1))}</b></span>`;
  }

  function sideLabels(node, d) {
    let left = '이전';
    let right = '이후';
    if (node) {
      if (d.baseline) {
        left = '이전 · 없음(기준)';
        right = `이후 · 기준 커밋 ${short(node.sha)}`.trim();
      } else if (node.kind === 'worktree') {
        left = '이전 · 마지막 커밋';
        right = '이후 · 지금 파일';
      } else if (node.kind === 'commit') {
        left = '이전 · 부모 커밋';
        right = `이후 · 이 커밋 ${short(node.sha)}`.trim();
      } else if (node.kind === 'ai') {
        left = '이전 · AI 수정 전';
        right = '이후 · AI 수정 후';
      }
    }
    const st = String(d.status || '').toUpperCase();
    if (st === 'A' && !d.baseline) left += ' (파일 없음)';
    if (st === 'D') right += ' (파일 지워짐)';
    return [left, right];
  }

  function renderDiffHeader() {
    const d = state.diff;
    if (!d) return;
    const f = currentFileEntry();
    const st = String(d.status || (f && f.status) || 'M').toUpperCase().charAt(0);
    let add = f ? f.add : null;
    let del = f ? f.del : null;
    if (add == null || del == null) {
      add = 0;
      del = 0;
      for (const r of d.rows) {
        if (r.t === 'add' || r.t === 'mod') add += 1;
        if (r.t === 'del' || r.t === 'mod') del += 1;
      }
    }
    const count = state.fileNodeCount;
    // 줄별 출처는 지금 작업 폴더의 파일만 볼 수 있다. 파일 목록을 아직 못 받았으면 눌러 보게 두고
    // 서버의 답(없는 파일이면 오류)을 보여 준다.
    const path = state.selFile != null ? state.selFile : d.path;
    const noGit = !!state.project && !state.project.git;
    const missing = noGit || (state.fileSet ? !state.fileSet.has(normPath(path)) : false);
    const why = noGit ? '이 프로젝트에는 Git 저장소가 없어 줄별 출처를 볼 수 없습니다'
      : '지금 작업 폴더에 이 파일이 없어 줄별 출처를 볼 수 없습니다';
    const originBtn = `<button type="button" class="mini" data-act="origins"${missing ? ' disabled' : ''}`
      + ` title="${missing ? why : '지금 파일의 각 줄이 어느 AI 요청·커밋에서 왔는지 봅니다'}">줄별 출처</button>`;
    const hasHunks = Array.isArray(d.hunks) && d.hunks.length > 0;
    const hunkBtns = hasHunks
      ? `<span class="diff-tools"><button type="button" class="mini" data-act="prev-hunk" title="이전 변경점 (Shift+F7)">▲ 이전</button>`
        + `<button type="button" class="mini" data-act="next-hunk" title="다음 변경점 (F7)">▼ 다음</button></span>`
      : '';
    el.diffHeader.innerHTML = `<span class="st st-${esc(st)}">${esc(st)}</span>${pathHtml(d.path || state.selFile)}`
      + `<span class="badge">${addDelHtml(add, del)}</span>`
      + `<span class="spacer"></span>`
      + (count ? `<span class="d-nodes" title="타임라인에서 노란 테두리로 표시한 노드">이 파일을 바꾼 노드 ${count}개</span>` : '')
      + hunkBtns
      + originBtn;
  }

  // 확장자 → highlight.js 언어. 줄 단위로 칠하므로 여러 줄 문자열·주석의 색은 근사치다.
  const HL_LANG = { '.c': 'c', '.h': 'cpp', '.hh': 'cpp', '.hpp': 'cpp', '.hxx': 'cpp', '.inl': 'cpp', '.cpp': 'cpp', '.cc': 'cpp',
    '.cxx': 'cpp', '.cs': 'csharp', '.py': 'python', '.pyw': 'python', '.pyi': 'python', '.js': 'javascript', '.mjs': 'javascript',
    '.cjs': 'javascript', '.jsx': 'javascript', '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescript',
    '.java': 'java', '.go': 'go', '.rs': 'rust', '.kt': 'kotlin', '.swift': 'swift', '.rb': 'ruby', '.php': 'php',
    '.json': 'json', '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'ini', '.ini': 'ini', '.md': 'markdown', '.sh': 'bash',
    '.ps1': 'powershell', '.bat': 'dos', '.cmd': 'dos', '.sql': 'sql', '.html': 'xml', '.xml': 'xml', '.css': 'css',
    '.scss': 'scss', '.proto': 'protobuf', '.cmake': 'cmake', '.lua': 'lua', '.dart': 'dart' };
  let diffLang = null;
  function hlLangFor(path) {
    const m = /\.[^./\\]+$/.exec(String(path || '').toLowerCase());
    if (/(^|\/)cmakelists\.txt$/i.test(path || '')) return window.hljs && hljs.getLanguage('cmake') ? 'cmake' : null;
    const lang = m ? HL_LANG[m[0]] : null;
    return lang && window.hljs && hljs.getLanguage(lang) ? lang : null;
  }
  function codeHtml(v) {
    const text = v == null ? '' : String(v);
    if (!diffLang || !text || text.length > 2000) return esc(text);
    try { return hljs.highlight(text, { language: diffLang, ignoreIllegals: true }).value; } catch { return esc(text); }
  }

  function renderDiff() {
    const d = state.diff;
    diffLang = d && Array.isArray(d.rows) && d.rows.length <= 6000 ? hlLangFor(d.path || state.selFile) : null;
    const node = state.nodeById.get(state.selNode);
    const f = currentFileEntry();
    renderDiffHeader();

    // 알림 띠
    const notes = [];
    const noticeText = d.notice ? (Array.isArray(d.notice) ? d.notice : [d.notice]).map(String) : [];
    for (const n of noticeText) notes.push(`<div class="notice info">${esc(n)}</div>`);
    const said = noticeText.join(' ');
    if (d.baseline) {
      const lead = said.includes('기준') ? '' : '기준 커밋의 파일입니다. ';
      notes.push(`<div class="notice info">${lead}비교할 이전 내용이 없어서 모든 줄을 같은 줄로 보여 줍니다(전부 새로 추가했다는 뜻이 아닙니다).</div>`);
    }
    // 서버 안내문에 이미 같은 내용이 있으면 되풀이하지 않는다.
    const eol = eolText(d.eol);
    if (eol && !said.includes(eol)) notes.push(`<div class="notice warn">줄바꿈 바뀜: ${esc(eol)}</div>`);
    if (d.binary && !said.includes('바이너리')) notes.push('<div class="notice warn">바이너리 파일이라 내용 비교를 할 수 없습니다.</div>');
    if (f && f.state && STATE_INFO[f.state] && f.state !== 'present') {
      notes.push(`<div class="notice ${f.state === 'gone' ? 'muted' : 'info'}">${esc(STATE_INFO[f.state].long)}</div>`);
    }
    const marks = ruleMarks(d.rules);
    notes.push(...ruleNoticesHtml(d.rules));
    el.diffNotices.innerHTML = notes.join('');

    if (d.binary) {
      el.diffBody.innerHTML = '<div class="empty big">바이너리 파일 · 내용 비교 불가</div>';
      return;
    }
    if (!d.rows.length) {
      el.diffBody.innerHTML = '<div class="empty big">보여 줄 줄이 없습니다(내용이 같거나 빈 파일).</div>';
      return;
    }

    // 줄 번호 칸 너비는 가장 큰 줄 번호에 맞춘다.
    let maxLine = 1;
    for (const r of d.rows) {
      const l = Number(r.l);
      const rr = Number(r.r);
      if (l > maxLine) maxLine = l;
      if (rr > maxLine) maxLine = rr;
    }
    const lnW = Math.max(3, String(maxLine).length) * 8 + 14;
    const [left, right] = sideLabels(node, d);
    const html = [];
    html.push(`<table class="diff" style="--ln:${lnW}px"><colgroup><col class="c-ln"><col class="c-cd"><col class="c-ln"><col class="c-cd"></colgroup>`);
    html.push(`<thead><tr><th colspan="2">${esc(left)}</th><th colspan="2">${esc(right)}</th></tr></thead><tbody>`);
    d.rows.forEach((r, i) => html.push(rowHtml(r, i, marks.get(i))));
    html.push('</tbody></table>');
    el.diffBody.innerHTML = html.join('');
  }

  // mk: 이 행의 규칙 검사 결과(이후 쪽 add·mod 행에만 온다). 이후 쪽 줄 번호 칸에 표시하고 설명을 붙인다.
  function rowHtml(r, i, mk) {
    const txt = (v) => codeHtml(v);
    const mkCls = mk ? (mk.some((m) => m.sev === 'error') ? ' mk-error' : ' mk-warning') : '';
    const mkAttr = mk ? ` data-act="rule" title="${esc(mk.map(ruleText).join('\n'))}"` : '';
    switch (r.t) {
      case 'del':
        return `<tr class="r del" data-i="${i}"><td class="ln old">${num(r.l)}</td><td class="cd old">${txt(r.lt)}</td>`
          + '<td class="ln none"></td><td class="cd none"></td></tr>';
      case 'add':
        return `<tr class="r add${mkCls}" data-i="${i}"><td class="ln none"></td><td class="cd none"></td>`
          + `<td class="ln new"${mkAttr}>${num(r.r)}</td><td class="cd new">${txt(r.rt)}</td></tr>`;
      case 'mod': {
        const [a, b] = inlineHtml(r.lt == null ? '' : String(r.lt), r.rt == null ? '' : String(r.rt));
        return `<tr class="r mod${mkCls}" data-i="${i}"><td class="ln old">${num(r.l)}</td><td class="cd old">${a}</td>`
          + `<td class="ln new"${mkAttr}>${num(r.r)}</td><td class="cd new">${b}</td></tr>`;
      }
      case 'gap':
        return `<tr class="r gap" data-i="${i}"><td colspan="4"><span class="gap-dots">⋯</span> ${Number(r.n) || 0}줄 같음</td></tr>`;
      case 'hunk':
        return `<tr class="r hunk" data-i="${i}"><td colspan="4">${txt(r.label)}</td></tr>`;
      default: // ctx 및 모르는 종류는 같은 줄로 보여 준다.
        return `<tr class="r ctx" data-i="${i}"><td class="ln">${num(r.l)}</td><td class="cd">${txt(r.lt)}</td>`
          + `<td class="ln">${num(r.r)}</td><td class="cd">${txt(r.rt != null ? r.rt : r.lt)}</td></tr>`;
    }
  }

  // 바뀐 줄 안에서 앞뒤 같은 부분을 빼고 가운데 다른 부분만 진하게 칠한다.
  function inlineHtml(a, b) {
    if (a === b || a.length + b.length > 4000) return [esc(a), esc(b)];
    const n = Math.min(a.length, b.length);
    let p = 0;
    while (p < n && a.charCodeAt(p) === b.charCodeAt(p)) p += 1;
    if (p > 0 && p < n && isHighSurrogate(a.charCodeAt(p - 1))) p -= 1;
    let s = 0;
    while (s < n - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s += 1;
    if (s > 0 && isLowSurrogate(a.charCodeAt(a.length - s))) s -= 1;
    if (p === 0 && s === 0) return [esc(a), esc(b)];
    const wrap = (t) => {
      const mid = t.slice(p, t.length - s);
      return esc(t.slice(0, p)) + (mid ? `<span class="hl">${esc(mid)}</span>` : '') + esc(t.slice(t.length - s));
    };
    return [wrap(a), wrap(b)];
  }

  const isHighSurrogate = (c) => c >= 0xd800 && c <= 0xdbff;
  const isLowSurrogate = (c) => c >= 0xdc00 && c <= 0xdfff;

  // 트리에서 고른 위치(파일 안 순번)로 비교 화면을 옮기고 잠깐 깜빡인다.
  function jumpToHunk(hidx) {
    const d = state.diff;
    const f = currentFileEntry();
    if (!d || !f) return;
    const want = (f.hunks || [])[hidx];
    let h = want && want.id != null ? d.hunks.find((x) => x.id === want.id) : null;
    if (!h) h = d.hunks[hidx] || null;
    let row = h && Number.isInteger(h.row) ? h.row : -1;
    if (row < 0 && want && want.id != null) row = d.rows.findIndex((r) => r.t === 'hunk' && r.h === want.id);
    if (row < 0 || row >= d.rows.length) {
      notify('그 위치를 비교 화면에서 찾지 못했습니다.', 'warn');
      return;
    }
    const tr = el.diffBody.querySelector(`tr[data-i="${row}"]`);
    if (!tr) return;
    scrollToRow(tr);

    // 깜빡일 범위: 그 위치의 시작 행부터 다음 위치·생략 줄 전까지(뒤쪽 같은 줄은 뺀다)
    const starts = d.hunks.map((x) => x.row).filter((x) => Number.isInteger(x) && x > row).sort((x, y) => x - y);
    let end = Math.min(starts.length ? starts[0] : d.rows.length, d.rows.length, row + 400);
    for (let i = row + 1; i < end; i += 1) {
      if (d.rows[i].t === 'gap' || d.rows[i].t === 'hunk') { end = i; break; }
    }
    while (end - 1 > row && d.rows[end - 1].t === 'ctx') end -= 1;
    const trs = [];
    for (let i = row; i < Math.max(end, row + 1); i += 1) {
      const x = el.diffBody.querySelector(`tr[data-i="${i}"]`);
      if (x) trs.push(x);
    }
    flashRows(trs);
  }

  // 오른쪽 칸(비교·파일 전체·줄별 출처 모두)에서 그 행이 머리 줄 아래 조금 내려온 곳에 오게 스크롤한다.
  function scrollToRow(tr) {
    const body = el.diffBody;
    const top = tr.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
    const head = body.querySelector('thead');
    const offset = (head ? head.offsetHeight : 0) + Math.min(80, body.clientHeight * 0.15);
    body.scrollTop = Math.max(0, top - offset);
  }

  // 행들을 잠깐 깜빡인다. 이전 깜빡임은 지운다.
  function flashRows(trs) {
    const body = el.diffBody;
    for (const old of body.querySelectorAll('tr.flash')) old.classList.remove('flash');
    void body.offsetWidth; // 같은 위치를 다시 눌러도 애니메이션이 처음부터 돌도록 한다.
    for (const x of trs) x.classList.add('flash');
    clearTimeout(flashRows._t);
    flashRows._t = setTimeout(() => { for (const x of trs) x.classList.remove('flash'); }, 1800);
  }

  // 비교 rows에서 오른쪽(이후) 줄 번호가 line인 행. near면 없을 때 가장 가까운 줄의 행을 고른다.
  function diffRowOfLine(d, line, near) {
    const has = (r) => r.t !== 'del' && r.t !== 'gap' && r.t !== 'hunk' && r.r != null && Number.isFinite(Number(r.r));
    const hit = d.rows.findIndex((r) => has(r) && Number(r.r) === line);
    if (hit >= 0 || !near) return hit;
    let best = -1;
    let bestGap = Infinity;
    d.rows.forEach((r, i) => {
      if (!has(r)) return;
      const g = Math.abs(Number(r.r) - line);
      if (g < bestGap) { best = i; bestGap = g; }
    });
    return best;
  }

  // 비교의 행 idx가 속한 위치(파일 항목 f.hunks의 순번). 그 행과 위치 시작 사이에 생략 줄·다른 위치
  // 머리가 끼어 있으면 같은 위치가 아니다. 가장 가까운 위치를 고르고, 없으면 null.
  function hunkOfRow(d, f, idx) {
    // 시작 행이 그 행 이하인 마지막 위치가 그 행을 담는 위치다. 그런 위치가 없으면(위치 시작 전의 같은 줄)
    // 바로 뒤에서 시작하는 위치를 고른다. 둘 다 사이에 생략 줄·다른 위치 머리가 끼면 같은 위치가 아니다.
    let before = null;
    let after = null;
    d.hunks.forEach((h, k) => {
      let row = Number.isInteger(h.row) ? h.row : -1;
      if (row < 0 && h.id != null) row = d.rows.findIndex((r) => r.t === 'hunk' && r.h === h.id);
      if (row < 0) return;
      const a = Math.min(row, idx);
      const b = Math.max(row, idx);
      for (let i = a + 1; i < b; i += 1) {
        const t = d.rows[i] && d.rows[i].t;
        if (t === 'gap' || t === 'hunk') return;
      }
      if (row <= idx) { if (!before || row > before.row) before = { h, k, row }; }
      else if (!after || row < after.row) after = { h, k, row };
    });
    const best = before || after;
    if (!best) return null;
    const list = Array.isArray(f.hunks) ? f.hunks : [];
    const byId = best.h.id != null ? list.findIndex((x) => x && x.id === best.h.id) : -1;
    if (byId >= 0) return byId;
    return list[best.k] ? best.k : null;
  }

  // AI 노드처럼 비교 줄 번호가 지금 파일과 다를 수 있는 노드에서, 지금 파일 줄에 가장 가까운 위치.
  function nearestHunk(f, line) {
    const list = Array.isArray(f.hunks) ? f.hunks : [];
    let best = null;
    let bestGap = Infinity;
    list.forEach((h, k) => {
      const l = Number(h && h.line);
      if (!Number.isFinite(l)) return;
      const g = Math.abs(l - line);
      if (g < bestGap) { best = k; bestGap = g; }
    });
    return best;
  }

  // 그 노드의 바뀐 파일 f를 비교로 열고 오른쪽 줄 번호 line인 행으로 옮겨 깜빡인다.
  // 돌려주는 값: 'row' 옮김, 'noline' 비교에 그 줄이 없음(생략된 같은 줄 등), 'aborted' 그 사이 다른 것을 고름.
  async function openFileAtLine(f, line, token, opts = {}) {
    setLeftTab('changes');
    setView('diff');
    await selectFile(f.path, null);
    if (token !== state.navToken || state.view !== 'diff' || !samePath(state.selFile, f.path) || !state.diff) return 'aborted';
    const d = state.diff;
    const idx = diffRowOfLine(d, line, !!opts.near);
    if (idx < 0) return 'noline';
    const tr = el.diffBody.querySelector(`tr[data-i="${idx}"]`);
    if (!tr) return 'noline';
    state.selHunk = hunkOfRow(d, f, idx);
    markTreeSelection();
    const sel = el.tree.querySelector('.t-hunk.sel') || el.tree.querySelector('.t-file.sel');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
    // 같은 비교에서 진단을 여러 번 눌러도 띠가 쌓이지 않게 먼저 지운다.
    for (const x of el.diffNotices.querySelectorAll('.stale-build')) x.remove();
    if (opts.stale) el.diffNotices.insertAdjacentHTML('afterbegin', `<div class="notice warn stale-build">${esc(STALE_BUILD_TEXT)}</div>`);
    scrollToRow(tr);
    flashRows([tr]);
    return 'row';
  }

  // ───────────────────────────── 오른쪽 보기 전환

  // 오른쪽 칸의 보기를 바꾼다. 떠나는 보기의 늦은 응답이 새 보기를 덮지 않게 그 순번을 올린다.
  // 비교를 떠날 때는 비교 결과도 비워서, 돌아올 때 selectFile이 다시 그리게 한다.
  function showClassGraph() {
    if (state.project && savedHistory.selected) {
      classGraph.load(state.project.id,savedHistory.selected,state.liveSig,true);
      return;
    }
    const node = state.nodeById.get(state.selNode);
    if (!state.project || !node) return;
    const revision = node.kind === 'commit' ? node.id
      : [state.liveSig, node.edits, node.endTime, node.add, node.del].join('|');
    classGraph.load(state.project.id, node.id, revision);
  }

  function historyRevision(id) {
    const node = state.nodeById.get(id);
    if (!node) return null;
    if (node.kind === 'commit') return node.id;
    if (node.kind === 'worktree') return state.liveSig || node.id;
    return JSON.stringify([node.edits,node.endTime,node.add,node.del,node.files]);
  }

  async function revealHistoryDiff(scope, place) {
    if (state.project?.id !== scope.project) return;
    if (scope.id) {
      // 보관된 변경은 변경 관계도에서 그 기록을 열고, 해당 파일·행을 강조한다.
      const token = ++state.navToken;
      setView('graph');
      await classGraph.load(scope.project,scope.id,state.liveSig,true);
      if (token !== state.navToken || state.project?.id !== scope.project || state.view !== 'graph') return;
      if (!classGraph.reveal(scope.project,scope.id,place)) notify('이 기록의 변경 줄을 변경 관계도에서 찾지 못했습니다.', 'warn');
      return;
    }
    const token = ++state.navToken;
    if (state.selNode !== scope.node || !state.changes) await selectNode(scope.node,{force:true});
    if (token !== state.navToken || state.project?.id !== scope.project || state.selNode !== scope.node) return;
    const f = place?.path ? changedEntry(place.path) : state.changes?.files?.[0];
    if (!f) return;
    setView('diff');
    await selectFile(f.path,null);
    if (token !== state.navToken || state.selFile !== f.path || !state.diff) return;
    const i = historyDiffIndex(state.diff.rows, place);
    const row = el.diffBody.querySelector('tr[data-i="'+i+'"]');
    if (row) { scrollToRow(row); flashRows([row]); }
  }

  function inspectHistory(selector, title, list) {
    const scope = {project:state.project.id,...selector};
    const findRow = list && (() => list.querySelector('button[data-id="'+CSS.escape(selector.id || selector.node)+'"]'));
    historyDetail.select(scope,title,place => revealHistoryDiff(scope,place),{owner:list, findRow, revision:historyRevision(scope.node)});
  }

  let stagePinnedOpen = false;
  let stageManualHide = false;
  let activeHunkCursor = -1;
  let aihudTabOpen = false;  // 범용판에는 AI 계측 HUD(특정 프로젝트 전용 하위 프로그램)가 없다
  let lastNonHudView = 'structure';

  function syncAiHudTabControls() {
    const wrap = $('aihudTabWrap');
    if (wrap) wrap.hidden = !aihudTabOpen;
    const btn = $('aihudToggleBtn');
    if (btn) {
      btn.setAttribute('aria-pressed', String(aihudTabOpen && state.view === 'aihud'));
      btn.classList.toggle('on', aihudTabOpen && state.view === 'aihud');
    }
  }

  function openAiHudTab() {
    aihudTabOpen = true;
    setView('aihud');
    syncAiHudTabControls();
  }

  function closeAiHudTab() {
    aihudTabOpen = false;
    aiHudView.deactivate();
    if (state.view === 'aihud') {
      const target = lastNonHudView && lastNonHudView !== 'aihud' ? lastNonHudView : 'structure';
      setView(target);
      if (target === 'graph') showClassGraph();
      else if (target === 'structure' || target === 'runtime' || target === 'deps' || target === 'protocol') refreshProjectView();
      else if (currentFileEntry()) selectFile(state.selFile, state.selHunk);
      else renderDiffEmpty();
    }
    syncAiHudTabControls();
  }

  function toggleAiHudTab() {
    if (!aihudTabOpen || state.view !== 'aihud') openAiHudTab();
    else closeAiHudTab();
  }

  function applyStageFocus(v = state.view) {
    const projectView = v === 'structure' || v === 'runtime' || v === 'deps' || v === 'protocol' || v === 'aihud';
    const focus = projectView ? !stagePinnedOpen : stageManualHide;
    document.body.classList.toggle('cv-stage-focus', focus);
    const btn = $('sidebarToggleBtn');
    if (btn) {
      btn.setAttribute('aria-pressed', String(!focus));
      btn.classList.toggle('on', !focus);
    }
  }

  function toggleSidebar() {
    const v = state.view;
    const projectView = v === 'structure' || v === 'runtime' || v === 'deps' || v === 'protocol' || v === 'aihud';
    if (projectView) stagePinnedOpen = !stagePinnedOpen;
    else stageManualHide = !stageManualHide;
    applyStageFocus(v);
    fitTimelineWidth();
  }

  function jumpHunkDelta(delta) {
    const d = state.diff;
    if (!d || !Array.isArray(d.hunks) || !d.hunks.length) return;
    if (activeHunkCursor < 0 || activeHunkCursor >= d.hunks.length) {
      activeHunkCursor = delta > 0 ? 0 : d.hunks.length - 1;
    } else {
      activeHunkCursor = (activeHunkCursor + delta + d.hunks.length) % d.hunks.length;
    }
    const h = d.hunks[activeHunkCursor];
    const row = h && Number.isInteger(h.row) ? h.row : -1;
    if (row < 0) return;
    const tr = el.diffBody.querySelector(`tr[data-i="${row}"]`);
    if (tr) {
      scrollToRow(tr);
      flashRows([tr]);
    }
  }

  function setView(v) {
    if (v === 'aihud' && !aihudTabOpen) aihudTabOpen = true;
    if (v !== 'aihud') lastNonHudView = v;
    if (state.view === v) {
      applyStageFocus(v);
      if (v === 'aihud') aiHudView.activate();
      syncAiHudTabControls();
      return;
    }
    state.view = v;
    activeHunkCursor = -1;
    const graph = v === 'graph';
    $('diffPane').classList.toggle('class-mode', graph);
    const projectView = v === 'structure' || v === 'runtime' || v === 'deps' || v === 'protocol' || v === 'aihud';
    $('diffPane').classList.toggle('project-mode', projectView);
    $('structureView').hidden = v !== 'structure';
    $('runtimeView').hidden = v !== 'runtime';
    $('dependencyView').hidden = v !== 'deps';
    $('protocolView').hidden = v !== 'protocol';
    if ($('aihudView')) $('aihudView').hidden = v !== 'aihud';
    if (v === 'aihud') aiHudView.activate();
    else aiHudView.deactivate();
    for (const button of $('changeViews').querySelectorAll('[data-view]')) {
      const active = button.dataset.view === (projectView || graph ? v : 'diff');
      button.classList.toggle('on', active);
      button.setAttribute('aria-pressed', String(active));
    }
    applyStageFocus(v);
    syncAiHudTabControls();
    if (v !== 'source') state.seq.source += 1;
    if (v !== 'origins') state.seq.origins += 1;
    if (v !== 'diff') {
      state.seq.diff += 1;
      state.diff = null;
      state.diffKey = null;
    }
  }

  function refreshProjectView() {
    if (!state.project) return;
    if (state.view === 'structure') {
      projectStructure.load(state.project.id);
      structureArchive.refresh();
    }
    if (state.view === 'graph') graphArchive.refresh();
    if (state.view === 'deps') {
      dependencyView.load(state.project.id);
      dependencyArchive.refresh();
    }
    if (state.view === 'runtime') runtimeObjects.load(state.project.id);
    if (state.view === 'protocol') protocolView.load(state.project.id);
  }

  function openArchivedEntry(id) {
    if (!state.project || !id) return;
    state.navToken += 1;
    setView('graph');
    classGraph.load(state.project.id,id,state.liveSig,true);
  }

  // 사람이 타임라인·상황 요약·←/→로 노드를 고를 때. 노드를 고른다는 것은 그 노드의 변경을 보겠다는 뜻이라
  // 왼쪽은 바뀐 파일 탭, 오른쪽은 비교 보기로 돌린다(진단·출처 칩 이동은 selectNode를 바로 쓴다).
  function userSelectNode(id, opts = {}) {
    if (!state.nodeById.has(id)) return;
    historyDetail.clear();
    if (savedHistory.selected) {
      savedHistory.selected = null;
      markHistorySelection();
    }
    state.navToken += 1;
    setLeftTab('changes');
    if (state.view === 'graph' || state.view === 'structure') {
      setView('graph');
      selectNode(id, opts);
      showClassGraph();
      return;
    }
    const wasOther = state.view !== 'diff';
    if (wasOther) {
      const same = id === state.selNode && !!state.changes;
      setView('diff');
      if (same) {
        if (opts.reveal) revealColumn(state.nodeCol.get(id));
        const f = currentFileEntry();
        if (f) selectFile(f.path, state.selHunk); else renderDiffEmpty();
        return;
      }
    }
    selectNode(id, opts);
    // 변경 목록이 올 때까지 이전 파일 전체·줄별 출처 화면(과 그 칩·버튼)이 남아 눌리지 않게 바로 비운다.
    // selectNode의 동기 부분이 changes를 비운 뒤라 "불러오는 중" 쪽 빈 화면이 된다.
    if (wasOther) renderDiffEmpty();
  }

  // 파일 전체·줄별 출처 보기에서 같은 파일의 비교로 돌아간다(지금 고른 노드의 바뀐 파일에 있을 때만).
  function backToDiff(path) {
    if (!state.changes) return; // 변경 목록을 받는 중이면 받은 뒤 머리가 다시 그려진다.
    const f = state.changes.files.find((x) => samePath(x.path, path));
    if (!f) {
      notify('지금 고른 노드의 바뀐 파일에 이 파일이 없습니다.', 'warn');
      return;
    }
    state.navToken += 1;
    const hunk = samePath(state.selFile, f.path) ? state.selHunk : null;
    setLeftTab('changes');
    setView('diff');
    selectFile(f.path, hunk);
  }

  const changedEntry = (path) => (state.changes && path != null ? state.changes.files.find((x) => samePath(x.path, path)) || null : null);

  function backBtnHtml(path, label) {
    return `<button type="button" class="mini" data-act="back-diff" data-path="${esc(path)}" title="고른 노드에서 이 파일의 좌우 비교를 봅니다">${esc(label)}</button>`;
  }

  function onDiffHeaderClick(ev) {
    const b = ev.target.closest('[data-act]');
    if (!b || !el.diffHeader.contains(b) || b.disabled) return;
    const act = b.getAttribute('data-act');
    if (act === 'origins' && state.selFile != null) {
      state.navToken += 1;
      state.filesSel = state.selFile;
      markFileTreeSelection();
      showOrigins(state.selFile, { from: 'changes' });
    } else if (act === 'back-diff') {
      backToDiff(b.getAttribute('data-path'));
    } else if (act === 'prev-hunk') {
      jumpHunkDelta(-1);
    } else if (act === 'next-hunk') {
      jumpHunkDelta(1);
    }
  }

  // ───────────────────────────── 파일 전체 보기 (그 Git 노드 상태의 파일 한 칸)

  // opts.line: 옮겨 갈 줄, opts.marks: 표시할 줄 [{line, sev, text}], opts.stale: 빌드 뒤 파일이 바뀐 결과
  // opts.silent: 보이는 화면을 지우지 않고 받아서 바꾼다(타임라인을 다시 불러온 뒤). 스크롤을 지키고 깜빡이지 않는다.
  async function showSource(nodeId, path, opts = {}) {
    const project = state.project;
    if (!project || !nodeId || path == null) return;
    setView('source');
    const seq = ++state.seq.source;
    const top = opts.silent ? el.diffBody.scrollTop : null;
    const next = { nodeId, path, line: opts.line || null, marks: opts.marks || [], stale: !!opts.stale, sourceHash: opts.sourceHash, data: null };
    if (!opts.silent) {
      state.source = next;
      renderSourceHeader();
      el.diffNotices.innerHTML = '';
      el.diffBody.innerHTML = '<div class="empty big">불러오는 중…</div>';
    }
    let data;
    try {
      const revision = opts.sourceHash ? '&sourceHash=' + enc(opts.sourceHash) : '';
      data = await api(`/api/source?project=${enc(project.id)}&node=${enc(nodeId)}&path=${enc(path)}${revision}`);
    } catch (e) {
      if (seq !== state.seq.source || state.project !== project || state.view !== 'source') return;
      if (opts.sourceHash && (e.status === 404 || e.status === 409)) {
        notify('선언이 변경되어 현재 구조를 다시 읽습니다. 갱신된 선언을 선택해 주세요.', 'warn');
        setView('structure');
        refreshProjectView();
        return;
      }
      if (opts.silent) return; // 보이는 내용은 그대로 둔다.
      el.diffBody.innerHTML = `<div class="empty big error">파일 내용을 불러오지 못했습니다.<br>${esc(e.message)}</div>`;
      return;
    }
    if (seq !== state.seq.source || state.project !== project || state.view !== 'source') return;
    data.lines = Array.isArray(data.lines) ? data.lines : [];
    next.data = data;
    state.source = next;
    renderSource(top);
  }

  function renderSourceHeader() {
    const s = state.source;
    if (!s) return;
    const node = state.nodeById.get(s.nodeId);
    const path = (s.data && s.data.path) || s.path;
    // 이 상태가 지금 고른 노드이고 그 노드에서 바뀐 파일이면 비교로 돌아갈 수 있다.
    const back = s.nodeId === state.selNode && changedEntry(path) ? backBtnHtml(path, '비교 보기') : '';
    el.diffHeader.innerHTML = '<span class="view-tag">파일 전체</span>'
      + pathHtml(path)
      + `<span class="dim view-sub">· ${esc(nodeName(node, s.nodeId))} 상태</span>`
      + '<span class="spacer"></span>' + back;
  }

  // keepTop: 숫자면 그 스크롤 위치를 지키고 강조 줄로 옮기거나 깜빡이지 않는다(조용히 다시 받은 경우).
  function renderSource(keepTop = null) {
    const s = state.source;
    const d = s && s.data;
    if (!d) return;
    renderSourceHeader();
    const notes = [];
    if (s.stale) notes.push(`<div class="notice warn">${esc(STALE_BUILD_TEXT)}</div>`);
    for (const n of (d.notice ? (Array.isArray(d.notice) ? d.notice : [d.notice]) : [])) notes.push(`<div class="notice info">${esc(n)}</div>`);
    const marks = new Map(); // 줄 번호 → 그 줄의 진단들
    for (const m of s.marks) {
      const l = Number(m.line);
      if (!Number.isInteger(l) || l < 1) continue;
      if (!marks.has(l)) marks.set(l, []);
      marks.get(l).push(m);
    }
    if (marks.size) notes.push(`<div class="notice muted">이 파일의 빌드 진단 ${s.marks.length}개를 줄 번호 칸에 표시했습니다.</div>`);
    el.diffNotices.innerHTML = notes.join('');
    if (d.binary) {
      el.diffBody.innerHTML = '<div class="empty big">바이너리 파일 · 내용을 보여 줄 수 없습니다</div>';
      return;
    }
    if (!d.lines.length) {
      el.diffBody.innerHTML = '<div class="empty big">빈 파일입니다.</div>';
      return;
    }
    const lnW = Math.max(3, String(d.lines.length).length) * 8 + 14;
    const html = [`<table class="diff one" style="--ln:${lnW}px"><colgroup><col class="c-ln"><col class="c-cd"></colgroup><tbody>`];
    d.lines.forEach((text, i) => {
      const ms = marks.get(i + 1);
      let cls = 'r';
      let title = '';
      if (ms) {
        cls += ms.some((m) => m.sev === 'error') ? ' mk-error' : ' mk-warning';
        title = ` title="${esc(ms.map((m) => m.text).join('\n'))}"`;
      }
      if (s.line === i + 1) cls += ' focus';
      html.push(`<tr class="${cls}" data-i="${i}"><td class="ln"${title}>${i + 1}</td><td class="cd">${esc(text)}</td></tr>`);
    });
    html.push('</tbody></table>');
    el.diffBody.innerHTML = html.join('');
    const tr = s.line ? el.diffBody.querySelector(`tr[data-i="${s.line - 1}"]`) : null;
    if (keepTop != null) {
      el.diffBody.scrollTop = keepTop;
      if (!tr && s.line) el.diffNotices.insertAdjacentHTML('beforeend', `<div class="notice warn">이 상태의 파일에는 ${s.line}번 줄이 없습니다.</div>`);
      return;
    }
    el.diffBody.scrollTop = 0;
    if (tr) {
      scrollToRow(tr);
      flashRows([tr]);
    } else if (s.line) {
      el.diffNotices.insertAdjacentHTML('beforeend', `<div class="notice warn">이 상태의 파일에는 ${s.line}번 줄이 없습니다.</div>`);
    }
  }

  // ───────────────────────────── 줄별 출처 보기 (지금 파일의 각 줄이 어느 AI 요청·커밋에서 왔는지)

  // opts.from: 'changes'(비교 머리에서 옴 → "비교로 돌아가기") 또는 'files'(전체 파일 탭)
  // opts.silent: 지금 화면을 지우지 않고 받아서 바꾼다(색인이 끝난 뒤 다시 받을 때). 스크롤도 유지한다.
  async function showOrigins(path, opts = {}) {
    const project = state.project;
    if (!project || path == null) return;
    setView('origins');
    const seq = ++state.seq.origins;
    const from = opts.from === 'changes' ? 'changes' : 'files';
    const top = opts.silent ? el.diffBody.scrollTop : 0;
    if (!opts.silent) {
      state.origins = null;
      renderOriginsHeader(path, from);
      el.diffNotices.innerHTML = '';
      el.diffBody.innerHTML = '<div class="empty big">불러오는 중…</div>';
    }
    let data;
    try {
      data = await api(`/api/origins?project=${enc(project.id)}&path=${enc(path)}`);
    } catch (e) {
      if (seq !== state.seq.origins || state.project !== project || state.view !== 'origins') return;
      if (opts.silent) return; // 보이는 출처는 그대로 둔다.
      el.diffBody.innerHTML = `<div class="empty big error">줄별 출처를 불러오지 못했습니다.<br>${esc(e.message)}</div>`;
      return;
    }
    if (seq !== state.seq.origins || state.project !== project || state.view !== 'origins') return;
    const arr = (v) => (Array.isArray(v) ? v : []);
    data.lines = arr(data.lines);
    data.refs = arr(data.refs).map((r) => (r && typeof r === 'object' ? r : {}));
    data.git = arr(data.git);
    data.ai = arr(data.ai);
    data.aiGuess = arr(data.aiGuess);
    data.gitLine = arr(data.gitLine);
    data.notes = arr(data.notes).map(String);
    data._path = path;
    data._from = from;
    state.origins = data;
    renderOrigins();
    el.diffBody.scrollTop = top;
  }

  function renderOriginsHeader(path, from) {
    const o = state.origins;
    const p = o ? o.path || o._path : path;
    const f = o ? o._from : from;
    if (p == null) return;
    const back = f === 'changes' && changedEntry(p) ? backBtnHtml(p, '비교로 돌아가기') : '';
    el.diffHeader.innerHTML = '<span class="view-tag og">줄별 출처</span>' + pathHtml(p)
      + '<span class="dim view-sub">· 지금 파일</span><span class="spacer"></span>' + back;
  }

  // refs 색인으로 쓸 수 있는 값이면 그 숫자, 아니면 null.
  function refAt(o, v) {
    return Number.isInteger(v) && v >= 0 && v < o.refs.length ? v : null;
  }

  // 출처의 색 묶음: claude/codex/gemini(AI 레인), git(커밋), work(지금 작업)
  function originLane(ref) {
    if (ref.kind === 'worktree') return 'work';
    if (ref.kind === 'ai') return ref.lane === 'codex' ? 'codex' : (ref.lane === 'gemini' ? 'gemini' : 'claude');
    return 'git';
  }

  function originText(ref) {
    if (ref.kind === 'ai') {
      const lane = LANES.find((l) => l.id === ref.lane);
      return [lane ? lane.name : 'AI', fmtShort(ref.time), cut(ref.title, 24)].filter(Boolean).join(' · ');
    }
    if (ref.kind === 'worktree') return '지금 작업';
    if (ref.root) return '기준 커밋';
    const sha = ref.sha || String(ref.node || '').replace(/^git:/, '');
    return `커밋 ${short(sha)}`;
  }

  // 한 줄의 출처 설명(칩과 출처 칸의 title). AI·Git 출처를 모두 적는다.
  function originTitle(o, i) {
    const rows = [];
    const a = refAt(o, o.ai[i]);
    const g = refAt(o, o.git[i]);
    if (a != null) {
      const r = o.refs[a];
      const lane = LANES.find((l) => l.id === r.lane);
      rows.push(`AI 출처: ${lane ? lane.name : 'AI'} · ${fmtTime(r.time) || '시각 없음'}${o.aiGuess[i] ? ' (추정)' : ''}`);
      if (r.title) rows.push(`  요청: ${cut(r.title, 120)}`);
    }
    if (g != null) {
      const r = o.refs[g];
      const gl = Number(o.gitLine[i]);
      const where = r.kind === 'worktree' ? '지금 작업(커밋하지 않음)' : `${r.root ? '기준 커밋' : '커밋'} ${short(r.sha || String(r.node || '').replace(/^git:/, ''))}`;
      rows.push(`Git 출처: ${where}${r.time ? ` · ${fmtTime(r.time)}` : ''}${Number.isInteger(gl) && gl > 0 && r.kind !== 'worktree' ? ` · 그 커밋의 ${gl}번 줄` : ''}`);
      if (r.title && r.kind !== 'worktree') rows.push(`  ${cut(r.title, 120)}`);
    }
    if (!rows.length) rows.push('출처 정보 없음');
    return rows.join('\n');
  }

  function renderOrigins() {
    const o = state.origins;
    if (!o) return;
    renderOriginsHeader();
    const notes = [];
    const said = o.notes.join(' ');
    if (o.indexing && !said.includes('색인')) notes.push('<div class="notice warn">AI 기록 색인 중이라 일부 출처가 빠질 수 있습니다.</div>');
    for (const n of o.notes) notes.push(`<div class="notice ${n.includes('색인') ? 'warn' : 'muted'}">${esc(n)}</div>`);
    el.diffNotices.innerHTML = notes.join('');
    if (o.binary) {
      el.diffBody.innerHTML = '<div class="empty big">바이너리 파일 · 줄별 출처를 볼 수 없습니다</div>';
      return;
    }
    if (!o.lines.length) {
      el.diffBody.innerHTML = `<div class="empty big">빈 파일입니다.</div><div class="og-foot">${esc(ORIGIN_GUIDE)}</div>`;
      return;
    }
    const lnW = Math.max(3, String(o.lines.length).length) * 8 + 14;
    const html = [`<table class="diff one origins" style="--ln:${lnW}px"><colgroup><col class="c-og"><col class="c-ln"><col class="c-cd"></colgroup><tbody>`];
    let prevKey = null;
    o.lines.forEach((text, i) => {
      const a = refAt(o, o.ai[i]);
      const g = refAt(o, o.git[i]);
      const guess = a != null && !!o.aiGuess[i];
      // AI 출처가 있으면 AI를 앞에 보인다(git 출처는 title에 함께 적는다).
      const k = a != null ? a : g;
      const key = a != null ? `a${a}${guess ? 'g' : ''}` : g != null ? `g${g}` : '-';
      const first = key !== prevKey;
      prevKey = key;
      const ref = k != null ? o.refs[k] : null;
      const lane = ref ? originLane(ref) : 'none';
      const title = originTitle(o, i);
      let chip = '';
      if (first && ref) {
        const off = ref.inTimeline === false;
        const chipLane = lane === 'work' ? 'git' : lane;
        const tip = `${title}\n${off ? '이 출처 노드가 타임라인에 없어(오래된 커밋 등) 옮겨 갈 수 없습니다' : '누르면 그 노드로 옮겨 갑니다'}`;
        chip = `<button type="button" class="og-chip chip lane-${chipLane}${off ? ' off' : ''}" data-act="origin" data-ref="${k}" data-line="${i}"`
          + `${off ? ' aria-disabled="true"' : ''} title="${esc(tip)}">`
          + `<span class="og-text">${esc(originText(ref))}</span>${guess ? '<span class="og-guess">추정</span>' : ''}</button>`;
      }
      html.push(`<tr class="r og og-${lane}${first ? ' og-first' : ''}" data-i="${i}">`
        + `<td class="og-src" title="${esc(title)}">${chip}</td><td class="ln">${i + 1}</td><td class="cd">${esc(text)}</td></tr>`);
    });
    html.push(`</tbody></table><div class="og-foot">${esc(ORIGIN_GUIDE)}</div>`);
    el.diffBody.innerHTML = html.join('');
  }

  // 출처 칩: 그 노드를 고르고, 그 노드의 바뀐 파일에 이 파일이 있으면 비교를 열어 그 줄 근처로 옮긴다.
  // 없으면 출처 보기를 그대로 둔다(칩을 눌러 비교로 넘어갈 때만 보기를 바꾼다).
  async function onOriginChip(btn) {
    const o = state.origins;
    // 출처 보기를 떠난 뒤(다른 노드를 골라 비교로 넘어가는 중 등) 남은 칩은 무시한다.
    if (!o || state.view !== 'origins' || btn.classList.contains('off')) return;
    const k = refAt(o, Number(btn.getAttribute('data-ref')));
    const i = Number(btn.getAttribute('data-line'));
    const ref = k != null ? o.refs[k] : null;
    if (!ref || ref.inTimeline === false || !Number.isInteger(i)) return;
    const nodeId = ref.node;
    if (!state.nodeById.has(nodeId)) {
      notify('이 출처 노드를 타임라인에서 찾지 못했습니다. 새로고침하세요.', 'warn');
      return;
    }
    const token = ++state.navToken;
    const project = state.project;
    const path = o.path || o._path;
    if (state.selNode !== nodeId || !state.changes) {
      await selectNode(nodeId, { force: true, reveal: true });
    } else {
      revealColumn(state.nodeCol.get(nodeId));
    }
    if (token !== state.navToken || state.project !== project || state.selNode !== nodeId || !state.changes) return;
    // 그 사이 다른 보기·다른 파일로 옮겼으면 건드리지 않는다. 같은 파일의 출처를 조용히 다시 받아
    // state.origins 객체만 바뀐 경우(타임라인 다시 불러오기)는 이동을 계속한다.
    if (state.view !== 'origins' || !state.origins || !samePath(state.origins._path, o._path)) return;
    const f = changedEntry(path);
    if (!f) {
      notify(`${nodeName(state.nodeById.get(nodeId), nodeId)}의 바뀐 파일에 ${baseName(path)}이(가) 없어 줄별 출처를 그대로 둡니다.`, 'warn');
      return;
    }
    if (ref.kind === 'ai') {
      // AI 비교의 줄 번호는 그 요청 당시 파일 기준이라, 위치(hunk)의 지금 파일 줄로 가장 가까운 곳을 찾는다.
      setLeftTab('changes');
      setView('diff');
      await selectFile(f.path, nearestHunk(f, i + 1));
      return;
    }
    // 커밋은 그 커밋에서의 줄 번호(gitLine), 지금 작업은 지금 파일의 줄 번호로 찾는다.
    const gl = Number(o.gitLine[i]);
    const line = ref.kind === 'commit' && Number.isInteger(gl) && gl > 0 ? gl : i + 1;
    await openFileAtLine(f, line, token, { near: true });
  }

  // ───────────────────────────── 색인 상태

  function setIndex(idx) {
    state.index = idx || null;
    renderIndex();
    if (idx && idx.state === 'running') schedulePoll(POLL_MS);
    const err = idx && idx.error ? String(idx.error) : null;
    if (err && err !== state.lastIndexError) notify(`AI 기록 색인 오류: ${err}`);
    state.lastIndexError = err;
  }

  function renderIndex() {
    const idx = state.index;
    const text = el.indexStatus.querySelector('.index-text');
    const bar = el.indexStatus.querySelector('.index-bar');
    const fill = el.indexStatus.querySelector('.index-fill');
    el.indexStatus.className = 'index-status';
    if (!idx) {
      text.textContent = '';
      bar.hidden = true;
      return;
    }
    if (idx.state === 'running') {
      const total = Number(idx.total) || 0;
      const done = Number(idx.done) || 0;
      const filesTotal = Number(idx.filesTotal) || 0;
      const filesDone = Number(idx.files) || 0;
      const pct = total > 0 ? Math.max(0, Math.min(100, Math.floor((done / total) * 100))) : 0;
      if (filesTotal === 0 && total === 0) {
        text.textContent = 'AI 기록 변경분 스캔 준비 중…';
        bar.hidden = false;
        fill.style.width = '14%';
      } else {
        text.textContent = `AI 기록 색인 중 ${pct}% (${filesDone}/${filesTotal} 파일)`;
        bar.hidden = false;
        fill.style.width = `${pct}%`;
      }
      el.indexStatus.classList.add('running');
    } else if (idx.state === 'unknown') {
      text.textContent = 'AI 기록 색인 상태 확인 중단 (새로고침하면 다시 확인)';
      bar.hidden = true;
      el.indexStatus.classList.add('error');
    } else if (idx.error) {
      text.textContent = `AI 기록 색인 오류: ${idx.error}`;
      bar.hidden = true;
      el.indexStatus.classList.add('error');
    } else {
      // idle일 때 filesTotal은 마지막 한 번에 읽은 파일 수라서 전체 수처럼 보이지 않게 적지 않는다.
      text.textContent = 'AI 기록 색인 완료';
      bar.hidden = true;
      el.indexStatus.classList.add('idle');
    }
  }

  function schedulePoll(ms) {
    if (state.pollTimer) return;
    state.pollTimer = setTimeout(pollStatus, ms);
  }

  async function pollStatus() {
    state.pollTimer = null;
    let s;
    try {
      s = await api('/api/status');
    } catch (e) {
      // 색인이 진행 중이던 때만 다시 시도한다. 서버가 꺼졌을 때 끝없이 묻지 않도록
      // 연달아 POLL_FAIL_MAX번 실패하면 멈추고, 멈췄다는 것은 한 번만 알린다.
      state.pollFails += 1;
      const running = !!(state.index && state.index.state === 'running');
      if (!running) {
        if (state.pollFails === 1) notify(`색인 상태를 읽지 못했습니다: ${e.message}`);
        return;
      }
      if (state.pollFails < POLL_FAIL_MAX) {
        if (state.pollFails === 1) notify(`색인 상태를 읽지 못했습니다: ${e.message} (${POLL_RETRY_MS / 1000}초 뒤 다시 시도합니다)`, 'warn');
        schedulePoll(POLL_RETRY_MS);
        return;
      }
      if (state.pollFails === POLL_FAIL_MAX) {
        notify(`색인 상태를 ${POLL_FAIL_MAX}번 연달아 읽지 못해 확인을 멈췄습니다: ${e.message} 새로고침을 누르면 다시 확인합니다.`);
        // 진행 막대가 멈춘 채 "색인 중"으로 남지 않게 확인을 멈췄다고 표시한다.
        state.index = Object.assign({}, state.index, { state: 'unknown' });
        renderIndex();
      }
      return;
    }
    state.pollFails = 0;
    setIndex(s && s.index ? s.index : null);
    reloadIfStale();
  }

  // 색인이 끝났고 그 세대가 지금 타임라인을 만든 세대(dataGen)보다 새로우면 타임라인을 한 번 다시 불러온다.
  // refresh=0으로 불러서 서버가 색인을 새로 시작하지 않게 한다(다시 불러오기 → 새 색인 → 다시 불러오기 고리 방지).
  // 한 세대에는 한 번만 부른다. 다시 불러오는 중이거나, 서버 응답이 어긋나 dataGen이 따라오지 않아도 되풀이하지 않는다.
  function reloadIfStale() {
    const idx = state.index;
    if (!idx || idx.state === 'running' || state.dataGen == null) return;
    const gen = Number(idx.gen);
    if (!Number.isInteger(gen) || gen <= state.dataGen) return;
    if (state.reloadGen != null && gen <= state.reloadGen) return;
    state.reloadGen = gen;
    loadTimeline({ keep: true, refresh: false }).then((ok) => {
      if (ok) { state.reloadFails = 0; return; }
      // 실패했거나 다른 불러오기에 밀렸으면 이 세대를 다시 부를 수 있게 되돌리고, 잠시 뒤 상태를 다시 본다.
      // 서버가 계속 실패해도 끝없이 묻지 않도록 RELOAD_FAIL_MAX번까지만 다시 시도한다.
      if (state.reloadGen === gen) state.reloadGen = null;
      state.reloadFails = (state.reloadFails || 0) + 1;
      if (state.reloadFails < RELOAD_FAIL_MAX) schedulePoll(POLL_RETRY_MS);
    });
  }

  // ───────────────────────────── 자동 최신화

  // 화면이 보이는 동안 LIVE_MS마다 지금 작업의 변경 표시와 색인 상태를 묻는다.
  // 변경 표시가 타임라인을 받을 때와 다르면(파일 수정·커밋) 타임라인을 다시 불러온다. 지금 선택과 보기는 유지된다.
  // 새 AI 기록은 서버가 늘어난 부분을 읽어 색인 세대를 올리면 reloadIfStale이 다시 불러온다.
  // 화면이 가려져 있어도 LIVE_HIDDEN_MS마다 물어 다시 볼 때 옛 화면이 남지 않게 하고, 다시 보이면 바로 한 번 묻는다.
  function scheduleLive(ms) {
    clearTimeout(state.liveTimer);
    state.liveTimer = setTimeout(pulse, ms);
  }

  async function pulse() {
    state.liveTimer = null;
    const project = state.project;
    if (!project) return;
    // 불러오기 중이거나 저장 창이 열려 있으면 이번에는 건너뛴다(저장 창은 연 때의 상태를 보여 준다).
    const next = document.hidden ? LIVE_HIDDEN_MS : LIVE_MS;
    if (state.timelineBusy || !el.commitModal.hidden) { scheduleLive(next); return; }
    let data;
    try {
      data = await api(`/api/pulse?project=${enc(project.id)}`);
    } catch (e) {
      if (!state.liveFailed) notify(`자동 최신화 확인에 실패했습니다: ${e.message} (${LIVE_RETRY_MS / 1000}초마다 다시 시도합니다)`, 'warn');
      state.liveFailed = true;
      scheduleLive(LIVE_RETRY_MS);
      return;
    }
    state.liveFailed = false;
    if (state.project !== project) { scheduleLive(next); return; }
    refreshProjectView();
    refreshSavedHistory();
    setIndex(data.index);
    const sig = data.sig == null ? null : String(data.sig);
    const curBuildId = state.lastBuild ? state.lastBuild.id : null;
    const buildChanged = data.lastBuildId !== undefined && data.lastBuildId !== curBuildId;
    if ((sig !== state.liveSig || buildChanged) && !state.timelineBusy && el.commitModal.hidden) {
      await loadTimeline({ keep: true, refresh: false });
    } else {
      reloadIfStale();
    }
    scheduleLive(next);
  }

  // ───────────────────────────── 빌드 확인

  // 진행 중인 빌드가 이 프로젝트 것이면 그 job, 아니면 null(서버는 빌드를 한 번에 하나만 돌린다).
  function ownJob() {
    const j = state.buildJob;
    return j && state.project && j.project === state.project.id ? j : null;
  }

  // "✗ 실패 · 오류 3 · 경고 1" (오류·중지는 이유를 붙인다)
  function buildLine(b) {
    const info = BUILD_STATE[b && b.state];
    if (!info) return '';
    const parts = [`${info.sym} ${info.text}`];
    const errors = Number(b.errors) || 0;
    const warnings = Number(b.warnings) || 0;
    if (b.state === 'ok' || b.state === 'fail' || errors || warnings) parts.push(`오류 ${errors}`, `경고 ${warnings}`);
    if ((b.state === 'error' || b.state === 'cancelled') && b.reason) parts.push(cut(b.reason, 80));
    return parts.join(' · ');
  }

  // 빌드 대상의 짧은 이름: 지금 작업, 기준 커밋, 커밋 3c536dd
  function buildTargetName(nodeId, sha) {
    const node = state.nodeById.get(nodeId);
    if (node) return nodeName(node, nodeId);
    if (nodeId === 'git:worktree') return '지금 작업';
    return sha ? `커밋 ${short(sha)}` : nodeName(null, nodeId);
  }

  // 빌드 결과가 가리키는 타임라인 노드. 그 노드가 없으면(커밋이 300개 밖 등) 같은 내용 키를 가진 Git 노드.
  function buildNodeId(nodeId, key) {
    if (nodeId && state.nodeById.has(nodeId)) return nodeId;
    if (key) {
      const same = state.nodes.find((n) => isGitNode(n) && n.buildKey === key);
      if (same) return same.id;
    }
    return null;
  }

  function jobText(job, mine) {
    const ms = toMs(job.startedAt);
    const clock = ms != null ? fmtClock(Date.now() - ms) : '';
    if (!mine) return `다른 프로젝트 빌드 중${job.project ? ` (${projectName(job.project)})` : ''}${clock ? ` ${clock}` : ''}`;
    if (state.buildUnknown) return '빌드 상태 확인 중단 (새로고침하면 다시 확인)';
    let what = '';
    if (job.phase === 'copy') what = '복사본 만드는 중';
    else if (job.phase === 'cleanup') what = '정리 중';
    else if (job.config || (job.phase && job.phase !== 'build')) {
      // 계약 v2는 phase "build" + config, 처음 계획은 phase에 구성 이름을 넣었다. 둘 다 읽는다.
      what = String(job.config || job.phase);
      const i = Number(job.configIndex);
      const n = Number(job.configCount);
      if (i > 0 && n > 0) what += ` (${i}/${n})`;
    }
    return `빌드 중${clock ? ` ${clock}` : ''}${what ? ` · ${what}` : ''}`;
  }

  // 머리 막대의 빌드 버튼과 진행 표시를 지금 상태에 맞춘다.
  function syncBuildControls() {
    const p = state.project;
    const job = state.buildJob;
    const mine = ownJob();
    const node = state.nodeById.get(state.selNode);
    el.buildProgress.hidden = !job;
    el.buildBtn.hidden = !!mine;
    el.buildCancel.hidden = !mine;
    el.buildCancel.disabled = state.buildCancelling;
    el.buildProgress.classList.toggle('other', !!job && !mine);
    el.buildProgress.classList.toggle('stuck', !!mine && state.buildUnknown);
    if (job) {
      el.buildProgText.textContent = jobText(job, !!mine);
      const tail = Array.isArray(job.logTail) ? job.logTail.slice(-6).map(String) : [];
      el.buildProgress.title = [job.title ? `대상: ${job.title}` : '', ...tail].filter(Boolean).join('\n');
    }
    let reason = null;
    if (!p) reason = '프로젝트를 고르세요';
    else if (!state.buildEnabled) reason = '이 프로젝트에는 빌드 설정(config.json의 build)이 없습니다';
    else if (job && !mine) reason = '다른 프로젝트 빌드 중입니다. 끝난 뒤 다시 누르세요';
    else if (state.buildStarting) reason = '빌드를 시작하는 중입니다';
    else if (!node) reason = '타임라인에서 Git 커밋이나 지금 작업을 고르세요';
    else if (!isGitNode(node)) reason = 'AI 노드는 그 시점의 코드 상태가 없어 빌드할 수 없습니다. Git 커밋이나 지금 작업을 고르세요';
    el.buildBtn.disabled = !!reason;
    el.buildBtn.title = reason
      || `${nodeName(node, node.id)} 상태를 임시 복사본에 풀어 빌드합니다(원본 폴더는 건드리지 않습니다)`;
  }

  // 빌드 진행 상태를 받는다(타임라인·상태 조회·시작 응답). 이 화면이 지켜보던 이 프로젝트의 빌드가
  // 끝났으면(job이 비었거나 다른 job으로 바뀜) 그 기록을 돌려준다.
  function setBuildState(job, last) {
    const project = state.project;
    const prev = state.buildWatch;
    state.buildJob = job && typeof job === 'object' ? job : null;
    if (last !== undefined) state.lastBuild = last && typeof last === 'object' ? last : null;
    state.buildUnknown = false;
    const mine = ownJob();
    state.buildWatch = mine ? { id: mine.id, project: mine.project, nodeId: mine.nodeId } : null;
    const finished = prev && project && prev.project === project.id && (!mine || mine.id !== prev.id) ? prev : null;
    syncBuildControls();
    updateTimelineMarks();
    renderStatusLine();
    // 진행 중이면 경과 시간을 1초마다 고치고 1.5초마다 상태를 묻는다. 다른 프로젝트 빌드도 끝나야 버튼을 켜므로 묻는다.
    if (state.buildJob) {
      if (!state.buildTick) {
        state.buildTick = setInterval(() => {
          if (state.buildJob && !state.buildUnknown) el.buildProgText.textContent = jobText(state.buildJob, !!ownJob());
        }, 1000);
      }
      scheduleBuildPoll(BUILD_POLL_MS);
    } else {
      clearInterval(state.buildTick);
      state.buildTick = null;
      clearTimeout(state.buildTimer);
      state.buildTimer = null;
    }
    return finished;
  }

  // buildSeq: 그 응답을 부른 요청의 순서 번호(state.buildReqSeq). 이미 더 나중에 보낸 요청의 응답을
  // 적용했으면 이 응답의 빌드 상태는 버린다(타임라인의 노드 등 다른 내용은 따로 적용된다).
  function applyBuildState(buildSeq, job, last) {
    if (buildSeq < state.buildApplied) return null;
    state.buildApplied = buildSeq;
    return setBuildState(job, last);
  }

  function scheduleBuildPoll(ms) {
    if (state.buildTimer) return;
    state.buildTimer = setTimeout(pollBuild, ms);
  }

  async function pollBuild() {
    clearTimeout(state.buildTimer);
    state.buildTimer = null;
    const project = state.project;
    if (!project) return;
    const seq = ++state.seq.buildStatus;
    const buildSeq = ++state.buildReqSeq;
    let s;
    try {
      s = await api(`/api/build/status?project=${enc(project.id)}`);
    } catch (e) {
      if (seq !== state.seq.buildStatus || state.project !== project) return;
      // 지켜볼 빌드가 있을 때만 다시 묻는다. 서버가 꺼졌을 때 끝없이 묻지 않게 색인 조회처럼 횟수를 센다.
      state.buildFails += 1;
      if (!state.buildJob) {
        if (state.buildFails === 1) notify(`빌드 상태를 읽지 못했습니다: ${e.message}`, 'warn');
        return;
      }
      if (state.buildFails < POLL_FAIL_MAX) {
        if (state.buildFails === 1) notify(`빌드 상태를 읽지 못했습니다: ${e.message} (${POLL_RETRY_MS / 1000}초 뒤 다시 시도합니다)`, 'warn');
        scheduleBuildPoll(POLL_RETRY_MS);
        return;
      }
      if (state.buildFails === POLL_FAIL_MAX) {
        notify(`빌드 상태를 ${POLL_FAIL_MAX}번 연달아 읽지 못해 확인을 멈췄습니다: ${e.message} 새로고침을 누르면 다시 확인합니다.`);
        state.buildUnknown = true;
        clearInterval(state.buildTick);
        state.buildTick = null;
        syncBuildControls();
      }
      return;
    }
    if (seq !== state.seq.buildStatus || state.project !== project) return;
    state.buildFails = 0;
    const finished = applyBuildState(buildSeq, s ? s.job : null, s ? s.lastBuild : null);
    if (finished) {
      notifyBuildFinished(finished);
      // 노드의 ✓/✗ 표시와 결과 칸을 새 결과로 바꾼다. AI 색인은 새로 시작하지 않는다.
      await loadTimeline({ keep: true, refresh: false });
    }
  }

  function notifyBuildFinished(prev) {
    const b = state.lastBuild;
    const info = BUILD_STATE[b && b.state];
    // lastBuild가 다른 화면이 시작한 빌드일 수도 있어 노드가 같을 때만 그 결과로 알린다.
    if (!info || (prev.nodeId && b.nodeId && b.nodeId !== prev.nodeId)) {
      notify('빌드가 끝났습니다.', 'ok');
      return;
    }
    const target = buildTargetName(b.nodeId || prev.nodeId, b.sha);
    const dur = fmtDur(b.durationMs);
    // 실패는 코드 쪽 결과라 화면 오류(error, 콘솔에도 남김)가 아니라 경고로 알린다.
    notify(`빌드 ${buildLine(b)} · ${target}${dur ? ` · ${dur}` : ''}`, b.state === 'ok' ? 'ok' : 'warn');
  }

  async function startBuild() {
    const project = state.project;
    const node = state.nodeById.get(state.selNode);
    if (el.buildBtn.disabled || !project || !isGitNode(node)) return;
    state.buildStarting = true;
    syncBuildControls();
    let res;
    try {
      res = await api('/api/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: project.id, node: node.id }),
      });
    } catch (e) {
      state.buildStarting = false;
      syncBuildControls();
      // 409는 이미 진행 중·다른 ChangeViewer가 빌드 중 같은 상태 문제라 경고로 알리고 상태를 바로 다시 읽는다.
      notify(`빌드를 시작하지 못했습니다: ${e.message}`, e.status === 409 ? 'warn' : 'error');
      if (state.project === project) pollBuild();
      return;
    }
    state.buildStarting = false;
    if (state.project !== project) {
      syncBuildControls(); // 그 사이 바뀐 프로젝트의 버튼이 "시작하는 중"으로 꺼진 채 남지 않게 한다.
      return;
    }
    // 순서 번호는 응답을 받은 지금 매긴다. POST를 보낸 뒤에 나갔지만 서버가 job 등록 전에 처리한
    // 타임라인·상태 응답(빌드 전 상태)도 이보다 작은 번호라 늦게 와도 버려진다. 시작 응답의 job이 가장 새롭다.
    if (res && res.job && typeof res.job === 'object') applyBuildState(++state.buildReqSeq, res.job);
    else pollBuild();
    syncBuildControls();
  }

  async function cancelBuild() {
    const project = state.project;
    if (!project || !ownJob() || state.buildCancelling) return;
    state.buildCancelling = true;
    syncBuildControls();
    try {
      await api('/api/build/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: project.id }),
      });
      notify('빌드 중지를 요청했습니다.', 'warn');
    } catch (e) {
      notify(`빌드를 중지하지 못했습니다: ${e.message}`, e.status === 409 ? 'warn' : 'error');
    }
    state.buildCancelling = false;
    syncBuildControls();
    if (state.project === project) pollBuild();
  }

  // 빌드 결과 칸에 보여 줄 결과. 그 노드 내용(buildKey)의 결과가 있으면 그것, 없으면 이 노드에서
  // 마지막으로 돌린 빌드(그 뒤 파일이 바뀌어 낡은 결과 — 줄 번호가 다를 수 있다고 띠를 붙인다).
  function panelBuildFor(node) {
    if (!isGitNode(node)) return null;
    if (node.build && node.build.id != null) return { sum: node.build, stale: false };
    const lb = state.lastBuild;
    if (lb && lb.id != null && lb.nodeId === node.id) {
      const stale = lb.key != null && node.buildKey != null ? lb.key !== node.buildKey : lb.stale === true;
      return { sum: lb, stale };
    }
    return null;
  }

  const buildCacheKey = (projectId, id) => `${projectId}\n${id}`;

  function normBuildResult(r) {
    const arr = (v) => (Array.isArray(v) ? v : []);
    r.diagnostics = arr(r.diagnostics).filter((d) => d && typeof d === 'object');
    r.configs = arr(r.configs).filter((c) => c && typeof c === 'object');
    r.unparsed = arr(r.unparsed).map(String);
    r.notes = arr(r.notes).map(String);
    r.hiddenWarnings = r.hiddenWarnings && typeof r.hiddenWarnings === 'object' ? r.hiddenWarnings : {};
    // 계약 v2는 구성별 객체, 처음 계획은 배열이었다. 배열이 오면 이름 없는 구성 하나로 읽는다.
    if (Array.isArray(r.logTail)) r.logTail = r.logTail.length ? { '': r.logTail } : {};
    else if (!r.logTail || typeof r.logTail !== 'object') r.logTail = {};
    return r;
  }

  // 고른 노드의 빌드 결과 칸을 그린다. 요약은 바로, 진단 목록은 /api/build/result로 받아 채운다.
  async function renderBuildPanel(node, opts = {}) {
    const seq = ++state.seq.build;
    const project = state.project;
    const pick = node ? panelBuildFor(node) : null;
    if (!pick || !project) {
      state.buildPanel = null;
      el.buildPanel.innerHTML = '';
      return;
    }
    const ck = buildCacheKey(project.id, pick.sum.id);
    const cached = buildResultCache.get(ck) || null;
    const old = state.buildPanel;
    // 같은 결과를 다시 그릴 때(타임라인 다시 불러오기)는 진단 목록 스크롤을 지킨다.
    const keepTop = old && old.nodeId === node.id && old.sum.id === pick.sum.id ? el.buildPanel.scrollTop : 0;
    state.buildPanel = { nodeId: node.id, sum: pick.sum, stale: pick.stale, res: cached, diags: [], error: null };
    drawBuildPanel();
    el.buildPanel.scrollTop = keepTop;
    if (cached) return;
    if (opts.delay) {
      await wait(opts.delay);
      if (seq !== state.seq.build) return;
    }
    let res;
    try {
      res = await api(`/api/build/result?project=${enc(project.id)}&id=${enc(pick.sum.id)}`);
    } catch (e) {
      if (seq !== state.seq.build || state.project !== project) return;
      state.buildPanel.error = e.message;
      drawBuildPanel();
      return;
    }
    if (seq !== state.seq.build || state.project !== project) return;
    normBuildResult(res);
    buildResultCache.set(ck, res);
    while (buildResultCache.size > BUILD_RESULT_MAX) buildResultCache.delete(buildResultCache.keys().next().value);
    state.buildPanel.res = res;
    drawBuildPanel();
  }

  function drawBuildPanel() {
    const bp = state.buildPanel;
    if (!bp) {
      el.buildPanel.innerHTML = '';
      return;
    }
    const res = bp.res;
    const sum = res || bp.sum; // 결과 본문이 오면 그쪽이 더 자세하다.
    const info = BUILD_STATE[sum.state] || { sym: '?', text: '알 수 없음', cls: 'other' };
    const h = [];
    const meta = [];
    const errors = Number(sum.errors) || 0;
    const warnings = Number(sum.warnings) || 0;
    if (sum.state === 'ok' || sum.state === 'fail' || errors || warnings) meta.push(`오류 ${errors}`, `경고 ${warnings}`);
    if (sum.finishedAt) meta.push(fmtShort(sum.finishedAt));
    if (sum.durationMs != null) meta.push(fmtDur(sum.durationMs));
    h.push(`<div class="bp-head bs-${info.cls}"><span class="bp-sym">${esc(info.sym)}</span><span class="bp-title">빌드 ${esc(info.text)}</span>`
      + `<span class="bp-meta">${esc(meta.filter(Boolean).join(' · '))}</span></div>`);
    if (sum.reason && sum.state !== 'ok') h.push(`<div class="bp-reason">${esc(sum.reason)}</div>`);
    // 내용이 같은 다른 노드에서 돌린 결과면(예: 커밋 직후, 변경 없는 지금 작업) 어디서 돌렸는지 적는다.
    if (res && res.nodeId && res.nodeId !== bp.nodeId) {
      h.push(`<div class="bp-sub">내용이 같은 ${esc(buildTargetName(res.nodeId, res.sha))}에서 빌드한 결과입니다.</div>`);
    }
    const configs = Array.isArray(sum.configs) ? sum.configs : [];
    if (configs.length) {
      h.push('<div class="bp-configs">');
      for (const c of configs) {
        const ci = BUILD_STATE[c.state] || (c.ok === true ? BUILD_STATE.ok : c.ok === false ? BUILD_STATE.fail : null);
        const t = [c.name, ci ? ci.text : '', `오류 ${Number(c.errors) || 0}`, `경고 ${Number(c.warnings) || 0}`, fmtDur(c.durationMs)].filter(Boolean).join(' · ');
        h.push(`<span class="bp-cfg bs-${ci ? ci.cls : 'other'}" title="${esc(t)}">${esc(c.name || '?')} ${esc(ci ? ci.sym : '–')}</span>`);
      }
      h.push('</div>');
    }
    if (bp.stale) h.push(`<div class="notice warn bp-stale">${esc(STALE_BUILD_TEXT)}</div>`);
    if (!res) {
      h.push(bp.error
        ? `<div class="bp-msg error">진단 목록을 불러오지 못했습니다: ${esc(bp.error)}</div>`
        : '<div class="bp-msg dim">진단 목록 불러오는 중…</div>');
      el.buildPanel.innerHTML = h.join('');
      return;
    }
    // 오류를 먼저, 같은 심각도 안에서는 서버 순서대로.
    const sevRank = (d) => (d.severity === 'error' ? 0 : 1);
    bp.diags = res.diagnostics.map((d, k) => ({ d, k })).sort((a, b) => sevRank(a.d) - sevRank(b.d) || a.k - b.k).map((x) => x.d);
    const allCfg = configs.length;
    if (bp.diags.length) {
      h.push('<div class="bd-list">');
      bp.diags.forEach((d, i) => h.push(diagHtml(d, i, allCfg)));
      h.push('</div>');
    } else if (sum.state === 'ok' || sum.state === 'fail') {
      h.push('<div class="bp-msg dim">진단 없음</div>');
    }
    const hidden = Object.entries(res.hiddenWarnings).filter(([, n]) => Number(n) > 0);
    if (hidden.length) h.push(`<div class="bp-msg dim">목록에서 뺀 경고: ${esc(hidden.map(([c, n]) => `${c} ${Number(n)}개`).join(', '))}</div>`);
    for (const n of res.notes) h.push(`<div class="bp-note">${esc(n)}</div>`);
    if (res.unparsed.length) {
      h.push(`<details class="bp-more"><summary>형식을 읽지 못한 오류 줄 ${res.unparsed.length}개</summary><pre>${esc(res.unparsed.join('\n'))}</pre></details>`);
    }
    for (const [cfg, lines] of Object.entries(res.logTail)) {
      if (!Array.isArray(lines) || !lines.length) continue;
      h.push(`<details class="bp-more"><summary>로그 끝${cfg ? ` · ${esc(cfg)}` : ''}</summary><pre>${esc(lines.map(String).join('\n'))}</pre></details>`);
    }
    el.buildPanel.innerHTML = h.join('');
  }

  function diagHtml(d, i, allCfg) {
    const sev = d.severity === 'error' ? 'error' : 'warning';
    const file = typeof d.file === 'string' && d.file ? d.file : null;
    const line = num(d.line);
    const col = num(d.col);
    const raw = d.rawFile ? String(d.rawFile) : '';
    const loc = file ? `${baseName(file)}${line ? `:${line}` : ''}` : (raw ? baseName(raw) : (d.project ? baseName(String(d.project)) : '(위치 없음)'));
    const cfgs = Array.isArray(d.configs) ? d.configs.map(String) : [];
    const tags = [];
    // 일부 구성에서만 난 진단은 [Release] 같은 표시를 붙인다.
    if (cfgs.length && allCfg > 1 && cfgs.length < allCfg) tags.push(`<span class="bd-tag">[${esc(cfgs.map((c) => c.split('|')[0]).join(', '))}]</span>`);
    if (Number(d.count) > 1) tags.push(`<span class="bd-tag">×${Number(d.count)}</span>`);
    if (d.env) tags.push('<span class="bd-tag env" title="빌드 환경(복사본) 때문에 난 것일 수 있는 진단입니다">환경</span>');
    // 서버가 MSBuild 로그에서 글자가 깨진 줄이라고 표시한 진단. 위치는 맞지만 메시지는 읽을 수 없을 수 있다.
    if (d.garbled) tags.push('<span class="bd-tag env" title="MSBuild 로그에 잘못된 문자 인코딩으로 남아 메시지 글자가 깨졌습니다">글자 깨짐</span>');
    const title = [
      `${sev === 'error' ? '오류' : '경고'}${d.code ? ` ${d.code}` : ''}: ${d.message || ''}`,
      file ? `${file}${line ? `:${line}` : ''}${col ? `:${col}` : ''}` : (raw ? `파일 밖: ${raw}` : ''),
      d.project ? `프로젝트: ${d.project}` : '',
      cfgs.length ? `구성: ${cfgs.join(', ')}` : '',
      file ? '누르면 그 줄로 옮겨 갑니다' : '파일 위치가 없는 진단이라 옮겨 갈 수 없습니다',
    ].filter(Boolean).join('\n');
    return `<div class="bd-row sev-${sev}${file ? '' : ' off'}"${file ? ` data-act="diag" data-i="${i}" role="button" tabindex="0"` : ''} title="${esc(title)}">`
      + `<div class="bd-top"><span class="bd-ico">${sev === 'error' ? '✗' : '⚠'}</span><span class="bd-loc">${esc(loc)}</span>`
      + (d.code ? `<span class="bd-code">${esc(d.code)}</span>` : '') + tags.join('') + '</div>'
      + `<div class="bd-msg">${esc(d.message || '')}</div></div>`;
  }

  // 진단을 누르면 그 상태의 그 줄로 옮긴다.
  // 1) 바뀐 파일에 있고 비교에 그 줄이 보이면 비교에서 그 행으로, 2) 아니면 그 상태의 파일 전체 보기에서 그 줄로.
  // 받는 동안 사람이 다른 것을 고르면(navToken·selNode가 바뀜) 멈춘다.
  async function gotoDiag(i) {
    const bp = state.buildPanel;
    const res = bp && bp.res;
    const d = res && bp.diags[i];
    if (!d || typeof d.file !== 'string' || !d.file) return;
    const token = ++state.navToken;
    const project = state.project;
    // 칸에 보이는 결과는 고른 노드의 것이다(내용 키가 같거나 그 노드의 마지막 빌드). 그 밖이면 결과 노드로 옮긴다.
    let nodeId = bp.nodeId;
    if (!state.nodeById.has(nodeId)) nodeId = buildNodeId(res.nodeId, res.key);
    if (!nodeId) {
      notify('이 빌드 결과의 노드를 타임라인에서 찾지 못했습니다. 새로고침하세요.', 'warn');
      return;
    }
    if (state.selNode !== nodeId || !state.changes) {
      await selectNode(nodeId, { force: true, reveal: true });
      if (token !== state.navToken || state.project !== project || state.selNode !== nodeId || !state.changes) return;
    }
    const node = state.nodeById.get(nodeId);
    const stale = (bp.nodeId === nodeId && bp.stale) || !!(res.key && node && node.buildKey && res.key !== node.buildKey);
    const line = Number(d.line) > 0 ? Number(d.line) : null;
    const f = changedEntry(d.file);
    const deleted = f && String(f.status || '').toUpperCase().charAt(0) === 'D';
    if (f && !deleted) {
      if (!line) {
        setLeftTab('changes');
        setView('diff');
        await selectFile(f.path, null);
        return;
      }
      const r = await openFileAtLine(f, line, token, { stale });
      if (r !== 'noline') return;
    }
    if (token !== state.navToken || state.project !== project || state.selNode !== nodeId) return;
    // 같은 파일의 다른 진단 줄도 함께 표시한다.
    const marks = res.diagnostics
      .filter((x) => x && typeof x.file === 'string' && samePath(x.file, d.file) && Number(x.line) > 0)
      .map((x) => ({ line: Number(x.line), sev: x.severity === 'error' ? 'error' : 'warning', text: `${x.severity === 'error' ? '오류' : '경고'}${x.code ? ` ${x.code}` : ''}: ${x.message || ''}` }));
    // 고른 파일을 이 파일로 옮긴다. 트리 선택과 타임라인의 "고른 파일을 바꾼 노드" 링이 오른쪽에 보이는
    // 파일과 어긋나지 않게 한다(바뀐 파일에 없으면 트리에는 선택이 없고, 링은 이 파일을 바꾼 노드에 붙는다).
    state.selFile = f ? f.path : d.file;
    state.selHunk = null;
    markTreeSelection();
    updateTimelineMarks();
    setLeftTab('changes');
    await showSource(nodeId, f ? f.path : d.file, { line, marks, stale });
  }

  function onBuildPanelClick(ev) {
    const row = ev.target.closest('[data-act="diag"]');
    if (!row || !el.buildPanel.contains(row)) return;
    gotoDiag(Number(row.getAttribute('data-i')));
  }

  // ───────────────────────────── 현재 상황 요약 (머리 막대 아래 한 줄)

  // 타임라인 응답만으로 만든다. 각 항목을 누르면 그 노드를 고른다.
  function renderStatusLine() {
    const p = state.project;
    if (!p) {
      el.statusLine._html = '';
      el.statusLine.innerHTML = '';
      return;
    }
    const items = [];
    const item = (label, html, nodeId, title, cls = '') => {
      const inner = `<span class="sl-label">${esc(label)}</span><span class="sl-val">${html}</span>`;
      return nodeId
        ? `<button type="button" class="sl-item ${cls}" data-node="${esc(nodeId)}" title="${esc(title)}">${inner}</button>`
        : `<span class="sl-item off ${cls}" title="${esc(title)}">${inner}</span>`;
    };
    let lastCommit = null;
    let lastAi = null;
    let work = null;
    for (const n of state.nodes) {
      if (n.kind === 'commit') lastCommit = n;
      else if (n.kind === 'ai' && (!lastAi || changeTime(n) >= changeTime(lastAi))) lastAi = n;
      else if (n.kind === 'worktree') work = n;
    }

    if (lastCommit) {
      const t = `${short(lastCommit.sha)} · ${lastCommit.title || '(제목 없음)'} · ${fmtTime(lastCommit.time)}`;
      items.push(item('마지막 커밋', `<span class="mono">${esc(short(lastCommit.sha))}</span> ${esc(cut(lastCommit.title || '(제목 없음)', 40))} · ${esc(fmtShort(lastCommit.time))}`,
        lastCommit.id, `${t}\n누르면 이 커밋을 고릅니다`));
    } else {
      items.push(item('마지막 커밋', p.git === false ? 'Git 저장소 없음' : '없음', null, p.git === false ? '이 프로젝트에는 Git 저장소가 없습니다' : '아직 커밋이 없습니다'));
    }

    if (work) {
      const files = fileCount(work);
      items.push(item('커밋하지 않은 변경', files ? `파일 ${files}개 (${addDelHtml(work.add, work.del)})` : '없음',
        work.id, files ? `마지막 커밋 이후 바뀐 파일 ${files}개\n누르면 지금 작업을 고릅니다` : '마지막 커밋과 같습니다\n누르면 지금 작업을 고릅니다'));
    } else {
      items.push(item('커밋하지 않은 변경', '—', null, 'Git 저장소가 없어 알 수 없습니다'));
    }

    if (lastAi) {
      const lane = LANES.find((l) => l.id === lastAi.lane);
      const st = STATE_INFO[lastAi.state];
      const stHtml = st ? ` · <span class="sl-state state-${esc(lastAi.state)}">${esc(st.short)}</span>` : '';
      items.push(item('마지막 AI 작업',
        `<span class="sl-lane lane-${esc(lane ? lane.id : 'claude')}">${esc(lane ? lane.name : 'AI')}</span> ${esc(cut(lastAi.title || '(제목 없음)', 36))} · 파일 ${fileCount(lastAi)}개 · ${esc(fmtShort(changeTime(lastAi)))}${stHtml}`,
        lastAi.id, `${lane ? lane.name : 'AI'} · ${timeRange(lastAi)}\n${lastAi.title || ''}${st ? `\n${st.long}` : ''}\n누르면 이 AI 작업을 고릅니다`));
    } else {
      items.push(item('마지막 AI 작업', '없음', null, '이 프로젝트의 AI 수정 기록이 없습니다'));
    }

    const job = ownJob();
    const lb = state.lastBuild;
    if (job) {
      const target = buildTargetName(job.nodeId, job.sha);
      items.push(item('마지막 빌드', `<span class="sl-run">빌드 중</span> · ${esc(target)}`, buildNodeId(job.nodeId, null),
        `${target} 빌드 중\n누르면 그 노드를 고릅니다`, 'bs-run'));
    } else if (!state.buildEnabled) {
      items.push(item('마지막 빌드', '빌드 설정 없음', null, '이 프로젝트에는 빌드 설정(config.json의 build)이 없습니다'));
    } else if (lb && BUILD_STATE[lb.state]) {
      const info = BUILD_STATE[lb.state];
      const target = buildTargetName(lb.nodeId, lb.sha);
      const same = lb.stale ? `${target} 기준 · 지금 파일과 다름` : '지금 파일과 같음';
      const nodeId = buildNodeId(lb.nodeId, lb.key);
      const html = `<span class="sl-sym bs-${info.cls}">${esc(info.sym)}</span> ${lb.stale ? '' : `${esc(target)} · `}${esc(fmtShort(lb.finishedAt))} · <span class="${lb.stale ? 'sl-stale' : 'dim'}">${esc(same)}</span>`;
      items.push(item('마지막 빌드', html, nodeId,
        `빌드 ${buildLine(lb)} · ${target} · ${fmtTime(lb.finishedAt)}${lb.durationMs != null ? ` · ${fmtDur(lb.durationMs)}` : ''}\n${lb.stale ? '빌드 뒤 파일이 바뀌었습니다' : '지금 파일과 같은 내용을 빌드한 결과입니다'}${nodeId ? '\n누르면 그 노드를 고릅니다' : ''}`,
        `bs-${info.cls}`));
    } else {
      items.push(item('마지막 빌드', '없음', null, '아직 빌드 확인을 돌리지 않았습니다'));
    }
    // 빌드 중에는 1.5초마다 불린다. 내용이 같으면 다시 그리지 않아 누르는 중인 항목·키보드 포커스를 지킨다.
    const html = items.join('<span class="sl-sep" aria-hidden="true"></span>');
    if (el.statusLine._html !== html) {
      el.statusLine._html = html;
      el.statusLine.innerHTML = html;
    }
  }

  function onStatusLineClick(ev) {
    const b = ev.target.closest('button[data-node]');
    if (!b || !el.statusLine.contains(b)) return;
    userSelectNode(b.getAttribute('data-node'), { reveal: true });
  }

  // ───────────────────────────── 기준 저장(커밋) 모달

  // project: 창을 연 때의 프로젝트. 미리 보기와 저장은 이 프로젝트에만 한다.
  const commit = { project: null, preview: null, previewError: null, loading: false, saving: false, seq: 0, returnFocus: null };

  function openCommit() {
    if (!state.project || !state.project.git || !el.commitModal.hidden) return;
    commit.project = state.project;
    commit.returnFocus = document.activeElement;
    el.commitModal.hidden = false;
    el.commitError.hidden = true;
    hideTip();
    syncTopControls();
    loadPreview();
    setTimeout(() => el.commitMsg.focus(), 0);
  }

  function closeCommit() {
    if (commit.saving) return;
    commit.seq += 1; // 진행 중인 목록 조회 결과는 버린다.
    commit.loading = false;
    el.commitModal.hidden = true;
    syncTopControls();
    const back = commit.returnFocus;
    commit.returnFocus = null;
    if (back && back.isConnected && typeof back.focus === 'function') back.focus();
  }

  // 저장 창이 열린 동안 Tab 포커스가 창 밖(뒤의 화면)으로 나가지 않게 처음과 끝에서 돌린다.
  function trapTab(ev) {
    const items = [...el.commitModal.querySelectorAll('button, textarea, input, select, a[href], [tabindex]')]
      .filter((x) => !x.disabled && x.tabIndex >= 0 && x.getClientRects().length > 0);
    if (!items.length) {
      ev.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const cur = document.activeElement;
    if (!el.commitModal.contains(cur)) {
      ev.preventDefault();
      (ev.shiftKey ? last : first).focus();
    } else if (ev.shiftKey && cur === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && cur === last) {
      ev.preventDefault();
      first.focus();
    }
  }

  async function loadPreview() {
    const project = commit.project;
    if (!project) return;
    const seq = ++commit.seq;
    commit.loading = true;
    commit.preview = null;
    commit.previewError = null;
    renderPreview();
    updateSave();
    try {
      const p = await api(`/api/commit/preview?project=${enc(project.id)}`);
      if (seq !== commit.seq) return;
      p.files = Array.isArray(p.files) ? p.files : [];
      p.blocked = Array.isArray(p.blocked) ? p.blocked : [];
      commit.preview = p;
    } catch (e) {
      if (seq !== commit.seq) return;
      commit.previewError = e.message;
    }
    commit.loading = false;
    renderPreview();
    updateSave();
  }

  function renderPreview() {
    if (commit.loading) {
      el.previewBox.innerHTML = '<div class="dim">들어갈 파일을 확인하는 중…</div>';
      return;
    }
    if (commit.previewError) {
      el.previewBox.innerHTML = `<div class="pv-alert danger">들어갈 파일 목록을 읽지 못했습니다: ${esc(commit.previewError)}</div>`;
      return;
    }
    const p = commit.preview;
    if (!p) {
      el.previewBox.innerHTML = '';
      return;
    }
    const h = [];
    if (p.lock) {
      h.push('<div class="pv-alert danger">다른 Git 작업이 진행 중입니다(index.lock). 그 작업이 끝난 뒤 “목록 다시 읽기”를 누르세요.</div>');
    }
    if (p.blocked.length) {
      h.push('<div class="pv-alert danger"><div>다음 파일 때문에 저장할 수 없습니다. .gitignore에 넣거나 파일을 줄인 뒤 “목록 다시 읽기”를 누르세요.</div><ul class="pv-blocked">');
      for (const b of p.blocked) {
        h.push(`<li><span class="mono">${esc(b.path)}</span> <span class="dim">${esc(fmtSize(b.size))}</span> · ${esc(b.reason || '')}</li>`);
      }
      h.push('</ul></div>');
    }
    // index.lock이면 서버가 목록을 읽지 않아 files가 비어 오므로 "변경 없음"으로 읽지 않는다.
    if (p.empty || (!p.lock && !p.files.length && !p.blocked.length)) {
      h.push('<div class="pv-alert info">저장할 변경이 없습니다.</div>');
    }
    if (p.files.length) {
      const adds = p.files.filter((x) => x.action !== 'remove').length;
      const removes = p.files.length - adds;
      const total = p.files.reduce((s, x) => s + (Number(x.size) || 0), 0);
      h.push(`<div class="pv-sum">들어갈 파일 ${p.files.length}개 (추가·변경 ${adds}, 삭제 ${removes}) · 합계 ${esc(fmtSize(total))}</div>`);
      h.push('<div class="pv-list">');
      for (const x of p.files) {
        const rm = x.action === 'remove';
        h.push(`<div class="pv-row"><span class="pv-act ${rm ? 'remove' : 'add'}">${rm ? '삭제' : '추가·변경'}</span>`
          + `<span class="pv-path mono" title="${esc(x.path)}">${esc(x.path)}</span>`
          + `<span class="pv-size">${rm ? '' : esc(fmtSize(x.size))}</span></div>`);
      }
      h.push('</div>');
    }
    el.previewBox.innerHTML = h.join('');
  }

  // 저장을 막는 이유. 없으면 null.
  function saveBlockReason() {
    if (commit.saving) return '저장 중입니다';
    if (commit.loading) return '들어갈 파일을 확인하는 중입니다';
    const p = commit.preview;
    if (!p) return '들어갈 파일 목록을 읽지 못했습니다';
    if (p.lock) return '다른 Git 작업이 진행 중입니다(index.lock)';
    if (p.blocked.length) return '저장할 수 없는 파일이 있습니다';
    if (p.empty || !p.files.length) return '저장할 변경이 없습니다';
    if (!el.commitMsg.value.trim()) return '메시지를 입력하세요';
    return null;
  }

  function updateSave() {
    const reason = saveBlockReason();
    el.commitSave.disabled = !!reason;
    el.commitSave.title = reason || '이 내용으로 커밋을 만듭니다';
    el.commitSave.textContent = commit.saving ? '저장 중…' : '저장';
    el.commitCancel.disabled = commit.saving;
    el.commitClose.disabled = commit.saving;
    el.previewReload.disabled = commit.saving || commit.loading;
  }

  function showCommitError(msg) {
    el.commitError.textContent = `저장하지 못했습니다: ${msg}`;
    el.commitError.hidden = false;
  }

  async function doCommit() {
    if (saveBlockReason()) return;
    const project = commit.project;
    // 창을 연 뒤 프로젝트가 바뀌었으면(보통은 막혀 있다) 다른 프로젝트에 저장하지 않는다.
    if (!project || state.project !== project) {
      showCommitError('창을 연 뒤 프로젝트가 바뀌었습니다. 창을 닫고 다시 여세요.');
      return;
    }
    const message = el.commitMsg.value.trim();
    commit.saving = true;
    el.commitError.hidden = true;
    updateSave();
    let res = null;
    let error = null;
    try {
      res = await api('/api/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: project.id, message }),
      });
      if (!res || res.ok !== true) error = (res && (res.error || res.message)) || '서버가 성공을 알리지 않았습니다';
    } catch (e) {
      error = e.message;
    }
    commit.saving = false;
    if (error) {
      updateSave();
      showCommitError(error);
      // 그 사이 파일이나 잠금 상태가 바뀌었을 수 있으니 들어갈 목록을 다시 읽는다.
      loadPreview();
      return;
    }
    el.commitMsg.value = '';
    closeCommit();
    updateSave();
    notify(`기준 저장 완료: ${short(res.sha) || '커밋 생성'}`, 'ok');
    if (state.project === project) {
      // 새 커밋을 고르는 것은 사람이 그 노드를 고른 것과 같으니 오른쪽은 비교, 왼쪽은 바뀐 파일 탭으로 돌린다.
      if (state.view !== 'diff' && state.view !== 'graph') {
        state.navToken += 1;
        setView('diff');
        renderDiffEmpty();
      }
      setLeftTab('changes');
      // 새 커밋을 걸어 두면, 색인 완료 등으로 겹친 다른 불러오기가 이겨도 그 노드를 고른다.
      if (res.sha) state.pendingSelect = { id: `git:${res.sha}`, sha: res.sha };
      await loadTimeline({ keep: true });
    }
  }

  // ───────────────────────────── 이벤트 연결과 시작

  function wire() {
    $('openRepoBtn').addEventListener('click', openRepoDialog);
    $('openRepoForm').addEventListener('submit', submitOpenRepo);
    $('openRepoCancel').addEventListener('click', () => $('openRepoDialog').close());
    $('historyMode').addEventListener('click', () => switchHistoryView(false));
    $('timelineMode').addEventListener('click', () => switchHistoryView(true));
    for (const [id, event] of [['historyQuery', 'input'], ['historyHour', 'change']]) {
      $(id).addEventListener(event, () => {
        $('historyRows').scrollTop = 0;
        refreshSavedHistory();
      });
    }
    $('historyRows').addEventListener('click', (event) => {
      const page = event.target.closest('button[data-time-page]');
      if (page) { turnHistoryPage(page.dataset.timePage === 'older'); return; }
      const row = event.target.closest('button[data-id]');
      if (!row) return;
      if (row.getAttribute('aria-expanded') === 'true') {
        historyDetail.clear(event.currentTarget);
        return;
      }
      if (row.dataset.lane === 'worktree') {
        savedHistory.selected = row.dataset.id;
        markHistorySelection();
        openArchivedEntry(row.dataset.id);
        inspectHistory({id:row.dataset.id},row.querySelector('b')?.textContent,event.currentTarget);
      } else {
        userSelectNode(row.dataset.id, { reveal: true });
        inspectHistory({node:row.dataset.id},state.nodeById.get(row.dataset.id)?.title,event.currentTarget);
      }
    });
    $('changeViews').addEventListener('click', (event) => {
      if (event.target.closest('#aihudTabClose')) {
        event.stopPropagation();
        closeAiHudTab();
        return;
      }
      const view = event.target.closest('[data-view]')?.dataset.view;
      if (!view || view === state.view) return;
      historyDetail.clear();
      state.navToken += 1;
      if (view === 'diff' && savedHistory.selected) {
        // 작업 폴더 감지 기록은 Git 비교 노드가 없어 변경 관계도에서 변경 줄을 보여 준다.
        openArchivedEntry(savedHistory.selected); return;
      }
      setView(view);
      if (view === 'graph') showClassGraph();
      else if (view === 'structure' || view === 'runtime' || view === 'deps' || view === 'protocol') refreshProjectView();
      else if (view === 'aihud') aiHudView.refresh();
      else if (currentFileEntry()) selectFile(state.selFile, state.selHunk);
      else renderDiffEmpty();
    });
    const sidebarToggleBtn = $('sidebarToggleBtn');
    if (sidebarToggleBtn) sidebarToggleBtn.addEventListener('click', toggleSidebar);
    const aihudToggleBtn = $('aihudToggleBtn');
    if (aihudToggleBtn) aihudToggleBtn.addEventListener('click', toggleAiHudTab);

    const cmdBackdrop = $('cmdPaletteBackdrop');
    const cmdInput = $('cmdPaletteInput');
    const cmdList = $('cmdPaletteList');
    let cmdCursor = 0;
    let cmdMatches = [];
    const cmdItems = () => [
      { id: 'v-diff', label: '비교 보기 (Diff)', hint: '변경 줄 비교', run: () => { setView('diff'); if (currentFileEntry()) selectFile(state.selFile, state.selHunk); else renderDiffEmpty(); } },
      { id: 'v-graph', label: '변경 관계도', hint: '커밋·작업 단위 클래스 변경', run: () => { setView('graph'); showClassGraph(); } },
      { id: 'v-structure', label: '클래스 구조 · 상속 트리', hint: '전체 클래스 계층', run: () => { setView('structure'); projectStructure.setMode('tree'); refreshProjectView(); } },
      { id: 'v-diagram', label: '클래스 구조 · UML 구조도', hint: '클래스 멤버·관계도', run: () => { setView('structure'); projectStructure.setMode('diagram'); refreshProjectView(); } },
      { id: 'v-deps', label: '의존 관계 그래프', hint: '헤더·호출·상속 의존성', run: () => { setView('deps'); refreshProjectView(); } },
      { id: 'v-runtime', label: '실행 중 객체 (Runtime)', hint: '콜트리·시퀀스·객체 그래프·서버 로그', run: () => { setView('runtime'); refreshProjectView(); } },
      { id: 'v-proto', label: '프로토콜 · 스키마 뷰어', hint: '.proto 패킷·메시지·열거형', run: () => { setView('protocol'); refreshProjectView(); } },
      { id: 'v-tester', label: '프로토콜 · 패킷 테스터 열기', hint: 'TCP Protobuf 실시간 송수신', run: () => { setView('protocol'); refreshProjectView(); setTimeout(() => { document.querySelector('#protocolView [data-subtab="tester"]')?.click(); }, 40); } },
      { id: 'a-sidebar', label: '이력·파일 패널 표시/숨기기', hint: 'Ctrl+B', run: toggleSidebar },
      { id: 'a-refresh', label: '프로젝트 새로고침', hint: '타임라인 및 현재 뷰 갱신', run: () => { if (!state.timelineBusy && el.commitModal.hidden) { refreshProjectView(); loadTimeline({ keep: true }); } } },
      { id: 'a-build', label: '빌드 확인 실행', hint: '현재 프로젝트 컴파일 검증', run: startBuild },
      { id: 'a-commit', label: '지금 작업 저장 (Commit)', hint: '기준 커밋 생성', run: openCommit },
    ];
    const renderCmdList = () => {
      if (!cmdList || !cmdInput) return;
      const q = cmdInput.value.trim().toLowerCase();
      cmdMatches = cmdItems().filter((item) => !q || item.label.toLowerCase().includes(q) || item.hint.toLowerCase().includes(q));
      if (cmdCursor >= cmdMatches.length) cmdCursor = Math.max(0, cmdMatches.length - 1);
      cmdList.innerHTML = cmdMatches.length
        ? cmdMatches.map((item, idx) => `<button type="button" class="cmd-item${idx === cmdCursor ? ' active' : ''}" data-cmd-idx="${idx}"><span>${esc(item.label)}</span><kbd>${esc(item.hint)}</kbd></button>`).join('')
        : '<div class="empty">일치하는 명령이 없습니다.</div>';
    };
    const closeCmdPalette = () => { if (cmdBackdrop) cmdBackdrop.hidden = true; };
    const openCmdPalette = () => {
      if (!cmdBackdrop || !cmdInput) return;
      cmdBackdrop.hidden = false;
      cmdInput.value = '';
      cmdCursor = 0;
      renderCmdList();
      cmdInput.focus();
    };
    const cmdBtn = $('cmdPaletteBtn');
    if (cmdBtn) cmdBtn.addEventListener('click', openCmdPalette);
    if (cmdBackdrop) {
      cmdBackdrop.addEventListener('click', (ev) => {
        if (ev.target === cmdBackdrop) closeCmdPalette();
      });
    }
    if (cmdList) {
      cmdList.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-cmd-idx]');
        if (!b) return;
        const item = cmdMatches[Number(b.dataset.cmdIdx)];
        closeCmdPalette();
        if (item) item.run();
      });
    }
    if (cmdInput) {
      cmdInput.addEventListener('input', () => { cmdCursor = 0; renderCmdList(); });
      cmdInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); closeCmdPalette(); return; }
        if (ev.key === 'ArrowDown') { ev.preventDefault(); if (cmdMatches.length) { cmdCursor = (cmdCursor + 1) % cmdMatches.length; renderCmdList(); } return; }
        if (ev.key === 'ArrowUp') { ev.preventDefault(); if (cmdMatches.length) { cmdCursor = (cmdCursor - 1 + cmdMatches.length) % cmdMatches.length; renderCmdList(); } return; }
        if (ev.key === 'Enter') {
          ev.preventDefault();
          const item = cmdMatches[cmdCursor];
          closeCmdPalette();
          if (item) item.run();
        }
      });
    }
    el.projectSelect.addEventListener('change', () => {
      // 저장 창이 열려 있으면 바꾸지 않는다(창은 연 때의 프로젝트에 저장한다).
      if (!el.commitModal.hidden) {
        if (state.project) el.projectSelect.value = state.project.id;
        return;
      }
      selectProject(el.projectSelect.value);
    });
    el.refreshBtn.addEventListener('click', () => {
      if (!state.timelineBusy && el.commitModal.hidden) {
        refreshProjectView();
        loadTimeline({ keep: true });
      }
    });
    el.commitBtn.addEventListener('click', openCommit);
    el.buildBtn.addEventListener('click', startBuild);
    el.buildCancel.addEventListener('click', cancelBuild);
    el.statusLine.addEventListener('click', onStatusLineClick);
    el.leftTabs.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-tab]');
      if (b) setLeftTab(b.getAttribute('data-tab'));
    });
    el.fileTree.addEventListener('click', onFileTreeClick);
    el.buildPanel.addEventListener('click', onBuildPanelClick);
    el.buildPanel.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const row = ev.target.closest('[data-act="diag"]');
      if (!row) return;
      ev.preventDefault();
      gotoDiag(Number(row.getAttribute('data-i')));
    });
    el.diffHeader.addEventListener('click', onDiffHeaderClick);
    el.diffBody.addEventListener('click', (ev) => {
      const chip = ev.target.closest('[data-act="origin"]');
      if (chip && el.diffBody.contains(chip)) onOriginChip(chip);
      // 규칙 표시가 있는 줄 번호를 누르면 그 줄의 결과를 알림으로 보여 준다(마우스를 올리면 같은 글이 뜬다).
      const mark = ev.target.closest('[data-act="rule"]');
      if (mark && el.diffBody.contains(mark)) {
        const items = ruleMarks(state.diff && state.diff.rules).get(Number(mark.closest('tr').getAttribute('data-i')));
        if (items) {
          const kind = items.some((m) => m.sev === 'error') ? 'warn' : 'info';
          notify(`${mark.textContent}줄 · ${items.map(ruleText).join(' / ')}`, kind);
        }
      }
    });

    el.timeline.addEventListener('mousemove', (ev) => {
      const g = ev.target.closest('g.node');
      const nd = g ? state.nodeById.get(g.getAttribute('data-id')) : null;
      if (nd) showTip(nd, ev.clientX, ev.clientY); else hideTip();
    });
    el.timeline.addEventListener('mouseleave', hideTip);
    el.timeline.addEventListener('click', (ev) => {
      const g = ev.target.closest('g.node');
      if (g) {
        const id = g.getAttribute('data-id');
        userSelectNode(id);
        inspectHistory({node:id},state.nodeById.get(id)?.title);
      }
    });
    // 세로 휠을 가로 스크롤로 바꾼다(타임라인은 세로로 움직일 게 없다).
    el.timelineScroll.addEventListener('wheel', (ev) => {
      if (ev.shiftKey || Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;
      el.timelineScroll.scrollLeft += ev.deltaY;
      ev.preventDefault();
    }, { passive: false });
    el.timelineScroll.addEventListener('scroll', hideTip);

    el.tree.addEventListener('click', onTreeClick);

    el.commitCancel.addEventListener('click', closeCommit);
    el.commitClose.addEventListener('click', closeCommit);
    el.previewReload.addEventListener('click', () => { if (!commit.saving) loadPreview(); });
    el.commitSave.addEventListener('click', doCommit);
    el.commitMsg.addEventListener('input', updateSave);
    el.commitMsg.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        doCommit();
      }
    });

    document.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && (ev.key === 'k' || ev.key === 'K')) {
        ev.preventDefault();
        if (cmdBackdrop && !cmdBackdrop.hidden) closeCmdPalette();
        else openCmdPalette();
        return;
      }
      if (cmdBackdrop && !cmdBackdrop.hidden) {
        if (ev.key === 'Escape') { ev.preventDefault(); closeCmdPalette(); }
        return;
      }
      if (!el.commitModal.hidden) {
        if (ev.key === 'Escape') closeCommit();
        else if (ev.key === 'Tab') trapTab(ev);
        return;
      }
      const tag = ev.target && ev.target.tagName;
      const inEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !inEditable && (ev.key === 'b' || ev.key === 'B')) {
        ev.preventDefault();
        toggleSidebar();
        return;
      }
      if (ev.key === 'F7' && !ev.ctrlKey && !ev.metaKey && !ev.altKey && state.view === 'diff') {
        ev.preventDefault();
        jumpHunkDelta(ev.shiftKey ? -1 : 1);
        return;
      }
      if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
      if (inEditable || ev.target.closest?.('[data-split], .project-view, #changeViews')) return;
      if ($('historyRows').contains(ev.target)) {
        if (ev.target.matches('button.history-entry') && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
          const rows = [...$('historyRows').querySelectorAll('button[data-id]')];
          const next = rows[rows.indexOf(ev.target) + (ev.key === 'ArrowDown' ? 1 : -1)];
          if (next) next.focus();
          ev.preventDefault();
        }
        return;
      }
      // ←/→: 타임라인에서 이전·다음 노드를 고른다.
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
        const i = state.nodeCol.get(state.selNode);
        if (i == null) return;
        const j = i + (ev.key === 'ArrowLeft' ? -1 : 1);
        if (j < 0 || j >= state.nodes.length) return;
        ev.preventDefault();
        // 강조는 바로 옮기고, 변경 목록은 마지막 키 입력 뒤 NAV_DELAY_MS가 지나면 한 번만 부른다.
        // 노드를 옮기면 오른쪽은 비교 보기로 돌아간다(userSelectNode).
        userSelectNode(state.nodes[j].id, { reveal: true, delay: NAV_DELAY_MS });
      }
    });

    window.addEventListener('resize', fitTimelineWidth);
    window.addEventListener('hashchange', () => {
      const hash=location.hash==='#archive' ? '#graph' : location.hash;  // 압축 보관함 탭은 없어졌다
      historyDetail.clear();
      if (hash==='#graph' || hash==='#deps' || hash==='#runtime' || hash==='#protocol') {
        if (hash === '#aihud') openAiHudTab();
        else {
          setView(hash.slice(1));
          if (hash==='#graph') showClassGraph(); else refreshProjectView();
        }
        return;
      }
      if (hash!=='#diagram' && hash!=='#structure') return;
      setView('structure');
      projectStructure.setMode(hash==='#diagram'?'diagram':'tree');
      refreshProjectView();
    });
    window.addEventListener('error', (ev) => notify(`화면 스크립트 오류: ${ev.message || ev}`));
    window.addEventListener('unhandledrejection', (ev) => {
      const r = ev.reason;
      notify(`처리하지 못한 오류: ${(r && r.message) || r}`);
    });
  }

  function init() {
    wire();
    renderLaneLabels();
    renderTimeline();
    renderDiffEmpty();
    syncBuildControls();
    if (!TOKEN || TOKEN === TOKEN_PLACEHOLDER) {
      notify('접근 토큰이 없습니다. ChangeViewer 서버를 통해 이 화면을 여세요.', 'warn');
    }
    loadProjects().finally(() => scheduleLive(LIVE_MS));
    // 다른 창을 보다가 돌아오면 기다리지 않고 바로 확인한다.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleLive(0); });
  }

  const historyDetail = createHistoryDetail($('historyDetail'), api, esc, LIVE_MS);
  const graphArchive = createArchiveHistory(api, rowHtml, esc, historyDetail);
  const structureArchive = createArchiveHistory(api, rowHtml, esc, historyDetail);
  const dependencyArchive = createArchiveHistory(api, rowHtml, esc, historyDetail);
  const classGraph = createChangeGraph($('classGraph'), api, rowHtml, esc, graphArchive,
    (nodeId,path,line,sourceHash) => showSource(nodeId,path,{line,sourceHash}));
  const openCurrentLine = (path, line, sourceHash) => showSource('git:worktree', path, {line, sourceHash});
  const projectStructure = createStructureView($('structureView'), api, esc, openCurrentLine, structureArchive);
  const dependencyView = createDependencyView($('dependencyView'), api, esc, openCurrentLine, dependencyArchive);
  async function openRuntimeMember(id, stillSelected) {
    const projectId=state.project?.id;
    if (!projectId) return;
    await projectStructure.load(projectId);
    if (state.project?.id!==projectId || !stillSelected()) return;
    const returnTo=() => { setView('runtime'); refreshProjectView(); };
    setView('structure');
    if (!projectStructure.selectId(id,{returnTo})) {
      returnTo();
      notify('현재 소스에서 해당 클래스 선언을 찾을 수 없습니다.', 'warn');
    }
  }
  const runtimeObjects = createRuntimeView($('runtimeView'), api, esc, openCurrentLine, openRuntimeMember);
  const protocolView = createProtocolView($('protocolView'), api, esc, openCurrentLine);
  const aiHudView = { activate() {}, deactivate() {}, refresh() {} };
  syncAiHudTabControls();
  // 자동 둘러보기(tour.js)와 테스트가 쓰는 최소한의 읽기·이동 함수
  window.CV_APP = { state, setView, refreshProjectView, showClassGraph, userSelectNode, selectFile, selectProject,
    switchHistoryView, notify };
  init();
})();
