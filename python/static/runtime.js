'use strict';

/* ChangeViewer 객체·호출 기록 4-Zone 워크벤치 컨트롤러.
   Zone A(컨텍스트·미니맵) / Zone B(객체 레지스트리) / Zone C(콜트리·시퀀스·복합 그래프·로그) / Zone D(인스펙터·스텝 플레이어) */
function createRuntimeView(root, api, esc, openLine, openMember) {
  const M = window.ChangeViewerRuntimeModel;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const picker = root.querySelector('.runtime-process');
  const statusEl = root.querySelector('.pv-status');
  const rangeBadge = root.querySelector('.rt-range-badge');
  const olderBtn = root.querySelector('[data-block="older"]');
  const newerBtn = root.querySelector('[data-block="newer"]');
  const latestBtn = root.querySelector('[data-block="latest"]');
  const wideBtn = root.querySelector('[data-action="wide"]');
  const minimapTrack = root.querySelector('.rt-minimap-track');
  const minimapSlice = root.querySelector('.rt-minimap-slice');
  const minimapMarkers = root.querySelector('.rt-minimap-markers');
  const zoneB = root.querySelector('.rt-zone-b');
  const zoneC = root.querySelector('.rt-zone-c');
  const zoneD = root.querySelector('.rt-zone-d');
  const aiBackdrop = root.querySelector('.rt-ai-backdrop');
  const aiPreview = root.querySelector('.rt-ai-preview');
  const aiMeta = root.querySelector('.rt-ai-meta');
  const aiTokenBadge = root.querySelector('.rt-ai-token-badge');
  const aiCopyBtn = root.querySelector('[data-ai-copy]');

  const kinds = {
    create: '생성',
    destroy: '소멸',
    call: '호출',
    post: '비동기 등록',
    callback: '콜백 실행',
    end: '기록 종료',
  };
  const lifeLabels = {
    entry: '진입점',
    construct: '생성/초기화',
    normal: '일반 호출',
    teardown: '종료/해제',
    destruct: '소멸자',
  };
  const timeFormat = new Intl.DateTimeFormat('ko-KR', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  });
  const dateFormat = new Intl.DateTimeFormat('ko-KR', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const blockSize = 128;
  let project = '';
  let run = '';
  let runTitle = '';
  let signature = '';
  let busy = null;
  let available = false;
  let logAvailable = false;
  let logCounts = { total: 0, INFO: 0, WARNING: 0, ERROR: 0 };
  let logMarkers = [];
  let logEntries = [];
  let logSignature = '';
  let logLevel = '';
  let logQuery = '';
  let logTotal = 0;
  let logFiltered = 0;
  let logSearchTimer = null;

  let stats = {};
  let cursor = null;
  let cursorParam = 'start';
  let jumpSeq = 0;
  let rawEvents = [];
  let rawParents = [];
  let model = M.buildCallHierarchy([], [], []);

  // UI 상태
  let viewMode = 'tree'; // 'tree' | 'sequence' | 'graph' | 'logs'
  let rawSubMode = 'logs'; // 'logs' | 'events'
  let sortAsc = true;
  let onlyCross = false;
  let onlyAsync = false;
  let onlyWarn = false;
  let hideGraphSelf = false;
  let foldBaseDtors = true;
  let seqDensity = 'standard'; // 'compact' | 'standard' | 'wide'
  let treeQuery = '';
  let objQuery = '';
  let objOnlyWarn = false;
  let objOnlyDestruct = false;
  let railCollapsed = false;
  let pinnedObjKey = null;
  let hoveredObjKey = null;
  let collapsedSeqs = new Set();
  let inspected = null; // { seq } | { objectKey } | { log }
  let aiFormat = 'tree';
  let aiOpts = { maxDepth: 8, sourceStyle: 'short', foldWorkers: true, hideBaseDtors: true, preset: 'none' };
  let graphZoom = 1;
  let graphPanZoom = null;

  // 스텝 재생 컨트롤러 상태
  let playTimer = null;
  let playSpeed = 1;
  let warnCycleIdx = 0;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v != null) node.setAttribute(k, String(v));
      }
    }
    return node;
  }

  function runKey(proc) {
    return proc ? String(proc.pid) + '/' + String(proc.runId) : '';
  }

  function runLabel(proc) {
    const name = String(proc.exe || 'ServerApp').split(/[\\/]/).pop();
    let started = '';
    if (/^\d+$/.test(proc.runId)) {
      const ms = Number((BigInt(proc.runId) - 116444736000000000n) / 10000n);
      if (ms > 0 && ms <= 8.64e15) started = ' · ' + dateFormat.format(ms) + ' ' + timeFormat.format(ms);
    }
    return (
      (proc.running === false ? '저장 기록' : '실행 중') +
      ' · ' +
      name +
      ' · PID ' +
      proc.pid +
      started +
      (proc.available ? (proc.logAvailable ? ' · 추적+로그' : '') : proc.logAvailable ? ' · 로그만' : ' · 기록 대기')
    );
  }

  function stamp(e) {
    return Number.isFinite(e?.time) && e.time > 0 ? timeFormat.format(e.time) : '시각 미기록';
  }

  function circledNum(n) {
    if (n >= 1 && n <= 20) return String.fromCharCode(0x245f + n);
    return '#' + n;
  }

  function stopPlayback() {
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
  }

  // ── Zone B 골격 생성
  zoneB.innerHTML =
    '<div class="rt-rail-head">' +
    '<span class="rt-rail-title">활성 객체 <small class="rt-obj-count"></small></span>' +
    '<button type="button" data-rail-toggle="" title="객체 목록 접기/펼치기">◀</button>' +
    '</div>' +
    '<div class="rt-rail-filters">' +
    '<input type="search" class="rt-obj-search" placeholder="객체 필터 (#ID · 클래스)…" aria-label="객체 필터">' +
    '<div class="rt-rail-toggles">' +
    '<button type="button" class="rt-chip-btn" data-obj-filter="warn" aria-pressed="false">⚠️ 경고만</button>' +
    '<button type="button" class="rt-chip-btn" data-obj-filter="destruct" aria-pressed="false">~ 소멸만</button>' +
    '</div>' +
    '</div>' +
    '<div class="rt-obj-list"></div>';

  const railToggleBtn = zoneB.querySelector('[data-rail-toggle]');
  const objCountBadge = zoneB.querySelector('.rt-obj-count');
  const objSearchInput = zoneB.querySelector('.rt-obj-search');
  const objListEl = zoneB.querySelector('.rt-obj-list');

  // ── Zone C 골격 생성 (간결한 비줄바꿈 탭 명칭)
  zoneC.innerHTML =
    '<div class="rt-view-bar">' +
    '<div class="rt-seg-tabs" role="tablist" aria-label="호출 시각화 방식">' +
    '<button type="button" data-mode="tree" aria-pressed="true" title="단축키 1">1. 콜트리</button>' +
    '<button type="button" data-mode="sequence" aria-pressed="false" title="단축키 2">2. 시퀀스</button>' +
    '<button type="button" data-mode="graph" aria-pressed="false" title="단축키 3">3. 객체 그래프</button>' +
    '<button type="button" data-mode="logs" aria-pressed="false" title="단축키 4">4. 서버 로그</button>' +
    '</div>' +
    '<div class="rt-subcontrols"></div>' +
    '</div>' +
    '<div class="rt-pin-banner" hidden></div>' +
    '<div class="rt-viewport"></div>';

  const modeButtons = [...zoneC.querySelectorAll('[data-mode]')];
  const subControls = zoneC.querySelector('.rt-subcontrols');
  const pinBanner = zoneC.querySelector('.rt-pin-banner');
  const viewport = zoneC.querySelector('.rt-viewport');

  // ── 필터 판정 도우미
  function nodeMatchesPin(node) {
    if (!pinnedObjKey) return true;
    return node.callee.key === pinnedObjKey || node.caller?.key === pinnedObjKey;
  }

  function nodeMatchesTreeFilters(node) {
    if (!nodeMatchesPin(node)) return false;
    if (onlyCross && !node.isCrossObject) return false;
    if (onlyAsync && node.callType !== 'async' && node.callType !== 'post') return false;
    if (onlyWarn && !node.hasWarning) return false;
    if (treeQuery) {
      const q = treeQuery.toLowerCase();
      const hay =
        `${node.callee.className}::${node.callee.methodName} #${node.callee.instanceId || ''} ` +
        `${node.caller?.className || ''}::${node.caller?.methodName || ''} #${node.caller?.instanceId || ''} ` +
        `#${node.seq} ${node.attachedLogs.map((l) => l.msg).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function subtreeHasMatch(node) {
    if (!node.isContextRoot && nodeMatchesTreeFilters(node)) return true;
    for (const c of node.children) {
      if (subtreeHasMatch(c)) return true;
    }
    return false;
  }

  function activeStepsForPlayback() {
    return model.windowNodes.filter((n) => n.kind !== 'end' && nodeMatchesPin(n));
  }

  // ── Zone A 렌더링 (미니맵 & 지표)
  function renderZoneA() {
    const total = Number(stats.total || 0);
    const first = Number(stats.firstSeq || 0);
    const last = Number(stats.lastSeq || 0);

    olderBtn.disabled = !available || stats.earlierCursor == null;
    newerBtn.disabled = !available || stats.laterCursor == null;
    latestBtn.disabled = !available || cursor === null;

    if (available && first && last) {
      rangeBadge.textContent = `#${first}–#${last} / ${total}` + (cursor === null ? ' · 최신' : '');
      rangeBadge.hidden = false;
    } else {
      rangeBadge.textContent = '';
      rangeBadge.hidden = true;
    }

    // 미니맵 슬라이스 & 마커
    if (available && total > 0 && first && last) {
      const leftPct = ((first - 1) / total) * 100;
      const widthPct = Math.max(2, ((last - first + 1) / total) * 100);
      minimapSlice.style.left = leftPct.toFixed(2) + '%';
      minimapSlice.style.width = Math.min(100 - leftPct, widthPct).toFixed(2) + '%';
      minimapSlice.hidden = false;
      minimapTrack.setAttribute('aria-valuemin', '1');
      minimapTrack.setAttribute('aria-valuemax', String(total));
      minimapTrack.setAttribute('aria-valuenow', String(last));

      const frag = document.createDocumentFragment();
      for (const m of logMarkers) {
        if (!m.traceSeq || m.traceSeq > total) continue;
        const pin = el('button', `rt-mm-pin lvl-${m.level}`);
        pin.type = 'button';
        pin.style.left = ((m.traceSeq / total) * 100).toFixed(2) + '%';
        pin.dataset.jumpSeq = String(m.traceSeq);
        pin.title = `[${m.level}] #${m.traceSeq} · ${m.msg}`;
        frag.append(pin);
      }
      minimapMarkers.replaceChildren(frag);
    } else {
      minimapSlice.hidden = true;
      minimapMarkers.replaceChildren();
    }

    // 상단 지표 배지
    const s = model.summary;
    const pills = [];
    if (available) {
      pills.push(`<span class="rt-pill">이벤트 <b>${s.eventCount}</b></span>`);
      pills.push(`<span class="rt-pill">객체 <b>${s.objectCount}</b></span>`);
      pills.push(`<span class="rt-pill">호출 관계 <b>${s.uniqueLinkCount}</b></span>`);
      pills.push(`<span class="rt-pill">타 객체 이동 <b>${s.crossObjectCount}</b></span>`);
    }
    const errN = Number(logCounts.ERROR || 0);
    const warnN = Number(logCounts.WARNING || 0);
    const logN = Number(logCounts.total || 0);
    if (errN > 0) {
      pills.push(`<button type="button" class="rt-pill err" data-next-warn="" title="다음 오류/경고 시점으로 이동 (단축키 W)">❌ 오류 ${errN}</button>`);
    }
    if (warnN > 0) {
      pills.push(`<button type="button" class="rt-pill warn" data-next-warn="" title="다음 경고 시점으로 이동 (단축키 W)">⚠️ 경고 ${warnN}</button>`);
    } else if (logAvailable && logN > 0) {
      pills.push(`<button type="button" class="rt-pill" data-mode="logs">로그 ${logN}건</button>`);
    }
    if (stats.orderlyEnd) {
      pills.push('<span class="rt-pill ok">정상 종료 확인</span>');
    }
    statusEl.innerHTML = pills.join('');

    // 4번 탭 배지 업데이트
    for (const b of modeButtons) {
      b.setAttribute('aria-pressed', String(b.dataset.mode === viewMode));
      if (b.dataset.mode === 'logs') {
        const suffix = errN ? ` · 오류 ${errN}` : warnN ? ` · 경고 ${warnN}` : '';
        b.textContent = logN > 0 ? `4. 서버 로그 (${logN}${suffix})` : '4. 서버 로그';
      } else {
        b.disabled = !available;
      }
    }
  }

  // ── Zone B 렌더링 (객체 인스턴스 레지스트리)
  function renderZoneB() {
    zoneB.classList.toggle('collapsed', railCollapsed);
    railToggleBtn.textContent = railCollapsed ? '▶' : '◀';

    const list = [...model.objects.values()]
      .filter((o) => o.inWindow)
      .sort((a, b) => {
        if (a.isStatic !== b.isStatic) return a.isStatic ? 1 : -1;
        const warnDiff = (b.errorCount * 10 + b.warningCount) - (a.errorCount * 10 + a.warningCount);
        if (warnDiff !== 0) return warnDiff;
        return Number(a.instanceId || 0) - Number(b.instanceId || 0) || b.callCountInWindow - a.callCountInWindow;
      });

    objCountBadge.textContent = `(${list.length})`;
    const q = objQuery.toLowerCase();
    const filtered = list.filter((o) => {
      if (objOnlyWarn && !o.warningCount && !o.errorCount) return false;
      if (objOnlyDestruct && !o.hasDestructorInWindow) return false;
      if (q && !(`${o.className} #${o.instanceId || ''}`.toLowerCase().includes(q))) return false;
      return true;
    });

    const maxCalls = Math.max(1, ...list.map((o) => o.callCountInWindow));
    const frag = document.createDocumentFragment();
    for (const o of filtered) {
      const card = el('button', 'rt-obj-card');
      card.type = 'button';
      card.dataset.pinObj = o.key;
      card.style.setProperty('--obj-c', o.colorToken);
      card.setAttribute('aria-pressed', String(pinnedObjKey === o.key));
      const pct = Math.max(8, Math.round((o.callCountInWindow / maxCalls) * 100));
      let badges = '';
      if (o.errorCount) badges += `<span class="rt-badge-mini err" title="오류 로그 ${o.errorCount}건">❌${o.errorCount}</span>`;
      if (o.warningCount) badges += `<span class="rt-badge-mini warn" title="경고 로그 ${o.warningCount}건">⚠️${o.warningCount}</span>`;
      if (o.hasConstructorInWindow) badges += '<span class="rt-badge-mini construct" title="이 구간에서 생성됨">+</span>';
      if (o.hasDestructorInWindow) badges += '<span class="rt-badge-mini destruct" title="이 구간에서 소멸자(~) 호출됨">~</span>';
      card.innerHTML =
        '<div class="rt-obj-top">' +
        '<span class="rt-obj-dot"></span>' +
        `<span class="rt-obj-id">${esc(o.instanceId ? '#' + o.instanceId : 'static')}</span>` +
        `<span class="rt-obj-name" title="${esc(o.label)}">${esc(o.className)}</span>` +
        `<span class="rt-obj-badges">${badges}</span>` +
        '</div>' +
        '<div class="rt-obj-bar-row">' +
        `<div class="rt-obj-bar-bg"><div class="rt-obj-bar-fill" style="width:${pct}%"></div></div>` +
        `<span>${o.callCountInWindow}건</span>` +
        '</div>';
      frag.append(card);
    }
    if (!filtered.length) {
      const empty = el('div', 'rt-empty-state', available ? '조건에 맞는 객체가 없습니다.' : '추적 데이터 없음');
      frag.append(empty);
    }
    objListEl.replaceChildren(frag);
  }

  // Hover 하이라이트는 DOM 재생성 없이 클래스만 토글한다.
  function applyHoverDimming() {
    const key = hoveredObjKey;
    // Mode 1: 콜트리
    viewport.querySelectorAll('.rt-tree-row[data-from-key]').forEach((row) => {
      const match = !key || row.dataset.fromKey === key || row.dataset.toKey === key;
      row.classList.toggle('is-dimmed', !match);
    });
    // Mode 2: 시퀀스
    viewport.querySelectorAll('.rt-seq-lane-head[data-lane-key]').forEach((h) => {
      h.classList.toggle('is-dimmed', Boolean(key && h.dataset.laneKey !== key));
    });
    viewport.querySelectorAll('.rt-seq-step[data-from-key]').forEach((st) => {
      const match = !key || st.dataset.fromKey === key || st.dataset.toKey === key;
      st.classList.toggle('is-dimmed', !match);
    });
    // Mode 3: 그래프
    viewport.querySelectorAll('.rt-gbox[data-box-key]').forEach((box) => {
      box.classList.toggle('is-dimmed', Boolean(key && box.dataset.boxKey !== key));
    });
    viewport.querySelectorAll('.rt-gedge[data-from-key]').forEach((edge) => {
      const match = !key || edge.dataset.fromKey === key || edge.dataset.toKey === key;
      edge.classList.toggle('is-dimmed', !match);
    });
  }

  // ── Pin 배너 & 서브 컨트롤 바
  function renderSubControls() {
    if (pinnedObjKey && model.objects.has(pinnedObjKey)) {
      const o = model.objects.get(pinnedObjKey);
      pinBanner.hidden = false;
      pinBanner.innerHTML =
        `<span class="rt-obj-dot" style="background:${esc(o.colorToken)}"></span>` +
        `<span><b>${esc(o.label)}</b> 중심 Ego-Network 필터 활성화 (직접 호출·수신 경로만 표시)</span>` +
        '<button type="button" data-unpin="">필터 해제</button>';
    } else {
      pinBanner.hidden = true;
      pinBanner.replaceChildren();
    }

    if (viewMode === 'tree') {
      subControls.innerHTML =
        `<button type="button" class="rt-chip-btn" data-tree-sort="" aria-pressed="${!sortAsc}" title="호출 시간 정렬 방향 전환">${sortAsc ? '시간 정순 ↓' : '최신순 ↑'}</button>` +
        `<button type="button" class="rt-chip-btn" data-tree-filter="cross" aria-pressed="${onlyCross}" title="객체 경계를 넘는 호출만 표시">타 객체 이동만</button>` +
        `<button type="button" class="rt-chip-btn" data-tree-filter="async" aria-pressed="${onlyAsync}" title="비동기 Post/Callback만 표시">비동기만</button>` +
        `<button type="button" class="rt-chip-btn" data-tree-filter="warn" aria-pressed="${onlyWarn}" title="로그/경고가 연결된 호출만 표시">경고·로그만</button>` +
        '<button type="button" class="rt-chip-btn" data-tree-expand="all">모두 펼치기</button>' +
        '<button type="button" class="rt-chip-btn" data-tree-expand="none">모두 접기</button>' +
        `<input type="search" class="rt-tree-search" value="${esc(treeQuery)}" placeholder="메서드 · 클래스 · 로그 검색…" aria-label="호출 트리 검색">`;
    } else if (viewMode === 'sequence') {
      subControls.innerHTML =
        `<button type="button" class="rt-chip-btn" data-tree-filter="cross" aria-pressed="${onlyCross}">타 객체 이동만</button>` +
        `<button type="button" class="rt-chip-btn" data-tree-filter="async" aria-pressed="${onlyAsync}">비동기만</button>` +
        `<button type="button" class="rt-chip-btn" data-seq-density="" title="시퀀스 컬럼 밀도 전환">밀도: ${seqDensity === 'compact' ? '좁게' : seqDensity === 'wide' ? '넓게' : '보통'}</button>` +
        '<span class="dim" style="font-size:11px;margin-left:auto">가로: 객체 라이프라인 · 세로: 전역 불변 순번 (#seq) · ✕ 소멸</span>';
    } else if (viewMode === 'graph') {
      subControls.innerHTML =
        `<button type="button" class="rt-chip-btn" data-graph-self="" aria-pressed="${hideGraphSelf}">내부 호출 숨김</button>` +
        `<button type="button" class="rt-chip-btn" data-graph-dtor="" aria-pressed="${foldBaseDtors}" title="C++ 기반 소멸자 체인(~UCharacter/~UPawn/~UActor)을 1줄로 접습니다">기반 소멸자 접기</button>` +
        '<div class="map-scale" role="group" aria-label="그래프 배율">' +
        '<button type="button" data-gzoom="out">−</button>' +
        `<output class="zoom-level">${Math.round(graphZoom * 100)}%</output>` +
        '<button type="button" data-gzoom="in">+</button>' +
        '<button type="button" data-gzoom="reset">100%</button>' +
        '<button type="button" data-gzoom="fit" title="단축키 F">전체 맞춤</button>' +
        '</div>' +
        '<span class="dim" style="font-size:11px;margin-left:auto">드래그 이동 · Ctrl+휠 확대 · ▶ 재생 연동</span>';
    } else {
      subControls.innerHTML =
        `<button type="button" class="rt-chip-btn" data-raw-sub="logs" aria-pressed="${rawSubMode === 'logs'}">서버 로그 (.cvlog)</button>` +
        `<button type="button" class="rt-chip-btn" data-raw-sub="events" aria-pressed="${rawSubMode === 'events'}" ${available ? '' : 'disabled'}>원본 이벤트 (${model.summary.eventCount})</button>` +
        (rawSubMode === 'logs'
          ? [['', '전체'], ['ERROR', 'ERROR'], ['WARNING', 'WARNING'], ['INFO', 'INFO']]
              .map(([lv, label]) => {
                const cnt = lv ? Number(logCounts[lv] || 0) : Number(logCounts.total || 0);
                return `<button type="button" class="rt-chip-btn" data-log-level="${lv}" aria-pressed="${logLevel === lv}">${label} (${cnt})</button>`;
              })
              .join('') +
            `<input type="search" class="rt-log-search-in" value="${esc(logQuery)}" placeholder="로그 메시지 · 객체 ID 검색…" aria-label="서버 로그 검색">`
          : '');
    }
  }

  // ── Mode 1: 계층형 콜트리 & 객체 이동 뷰
  function renderCallTree() {
    const wrap = el('div', 'rt-tree-wrap');
    const selectedSeq = inspected?.seq || 0;
    const hasFilter = Boolean(pinnedObjKey || onlyCross || onlyAsync || onlyWarn || treeQuery);

    const orderedRoots = sortAsc ? model.roots : [...model.roots].reverse();
    let renderedCount = 0;

    function buildRow(node, depth, isLastSibling, ancestorFlags) {
      const visibleChildren = node.children.filter((c) => !hasFilter || subtreeHasMatch(c));
      const selfMatches = !hasFilter || nodeMatchesTreeFilters(node);
      if (hasFilter && !selfMatches && !visibleChildren.length) return null;

      renderedCount++;
      const holder = el('div', 'rt-tree-node');
      const isCollapsed = collapsedSeqs.has(node.seq) && !hasFilter;
      const row = el('div', 'rt-tree-row');
      row.style.setProperty('--depth', String(depth));
      row.dataset.seq = String(node.seq);
      row.dataset.fromKey = node.caller ? node.caller.key : node.callee.key;
      row.dataset.toKey = node.callee.key;
      if (node.isCrossObject) row.classList.add('is-cross');
      if (node.isContextRoot) row.classList.add('is-context');
      if (node.seq === selectedSeq) row.classList.add('is-selected');

      // 트리 가이드 선
      if (depth > 0) {
        const guides = el('div', 'rt-tree-guides');
        for (let i = 0; i < depth; i++) {
          const g = el('span', 'rt-guide-col');
          if (i === depth - 1) {
            g.classList.add('branch');
            if (isLastSibling) g.classList.add('last');
          } else if (ancestorFlags[i]) {
            g.style.visibility = 'hidden';
          }
          guides.append(g);
        }
        row.append(guides);
      }

      // 접기/펼치기 버튼
      if (visibleChildren.length) {
        const tog = el('button', 'rt-toggle-btn', isCollapsed ? '▸' : '▾');
        tog.type = 'button';
        tog.dataset.toggleSeq = String(node.seq);
        tog.title = isCollapsed ? '하위 호출 펼치기' : '하위 호출 접기';
        row.append(tog);
      } else {
        row.append(el('span', 'rt-toggle-spacer'));
      }

      // 전역 불변 시퀀스 ID 단일 표기 (OpenTelemetry Span ID 일관성 — #65 vs #234 이중 혼선 제거)
      const stepLabel = node.isContextRoot ? `↑#${node.seq}` : `#${node.seq}`;
      const stepEl = el('span', 'rt-step-num', stepLabel);
      stepEl.title = `전역 이벤트 순번 #${node.seq}` + (node.stepNumber ? ` (구간 ${node.stepNumber}/${model.summary.eventCount})` : ' (상위 컨텍스트)');
      row.append(stepEl);

      // 생명주기 컬러 도트
      const dot = el('span', `rt-life-dot rt-life-${node.lifecycle}`);
      dot.title = lifeLabels[node.lifecycle] || node.lifecycle;
      row.append(dot);

      // 호출 표현식 (반복 텍스트 완전 제거 + Self-Call / Cross-Object 시각적 차별화)
      const expr = el('div', 'rt-call-expr');
      const arrowClass = node.callType === 'async' || node.callType === 'post' ? 'rt-arrow-sym async' : 'rt-arrow-sym';
      const arrowText =
        node.callType === 'async' ? '╌⚡▶ ASYNC' :
        node.callType === 'post' ? '╌⚡▶ POST' :
        '──▶';

      if (node.isCrossObject && node.caller) {
        const fromChip = el('span', 'rt-inst-chip');
        fromChip.style.setProperty('--obj-c', node.caller.colorToken);
        fromChip.innerHTML = node.caller.instanceId
          ? `<span class="rt-chip-id">#${esc(node.caller.instanceId)}</span><span class="rt-chip-cls">${esc(node.caller.className)}</span>`
          : `<span class="rt-chip-cls">${esc(node.caller.className)}</span>`;
        const toChip = el('span', 'rt-inst-chip');
        toChip.style.setProperty('--obj-c', node.callee.colorToken);
        toChip.innerHTML = node.callee.instanceId
          ? `<span class="rt-chip-id">#${esc(node.callee.instanceId)}</span><span class="rt-chip-cls">${esc(node.callee.className)}</span>`
          : `<span class="rt-chip-cls">${esc(node.callee.className)}</span>`;
        const meth = el('span', 'rt-method-ref');
        meth.innerHTML = `<span class="rt-cls-dim">::</span><span class="rt-meth-bold life-${node.lifecycle}">${esc(node.callee.methodName)}()</span>`;
        expr.append(fromChip, el('span', arrowClass, arrowText), toChip, meth);
      } else if (node.isSelfCall) {
        const sym = el('span', arrowClass + ' self', node.callType === 'async' || node.callType === 'post' ? arrowText : '↳');
        const meth = el('span', 'rt-method-ref');
        meth.innerHTML = `<span class="rt-meth-bold life-${node.lifecycle}">${esc(node.callee.methodName)}()</span>`;
        const idHint = el('span', 'rt-cls-dim', node.callee.instanceId ? ` · #${node.callee.instanceId}` : '');
        expr.append(sym, meth, idHint);
      } else {
        // 루트 진입점
        const chip = el('span', 'rt-inst-chip');
        chip.style.setProperty('--obj-c', node.callee.colorToken);
        chip.innerHTML =
          `<span class="rt-chip-id">${esc(node.callee.instanceId ? '#' + node.callee.instanceId : 'root')}</span>` +
          `<span class="rt-chip-cls">${esc(node.callee.className)}</span>`;
        const meth = el('span', 'rt-method-ref');
        meth.innerHTML = `<span class="rt-cls-dim">::</span><span class="rt-meth-bold life-${node.lifecycle}">${esc(node.callee.methodName)}()</span>`;
        expr.append(chip, meth);
      }

      if (node.threadSwitched) {
        expr.append(el('span', 'rt-thread-hop', `T${node.parentThread} → T${node.thread}`));
      }
      if (node.lifecycle === 'destruct') {
        expr.append(el('span', 'rt-tag-pill rt-tag-destruct', '✕ 소멸'));
      }
      if (node.repeatCount > 1) {
        const rep = el('span', 'rt-tag-pill rt-tag-repeat', `×${node.repeatCount}회`);
        rep.title = `연속 동일 호출 ${node.repeatCount}회 병합 (#${node.repeatSeqs[0]}–#${node.repeatSeqs[node.repeatSeqs.length - 1]})`;
        expr.append(rep);
      }
      if (isCollapsed && node.descendantCount > 0) {
        const colBadge = el('span', 'rt-tag-pill rt-tag-collapse', `하위 ${node.descendantCount}건 ▾`);
        expr.append(colBadge);
      }
      if (node.hasError || (isCollapsed && node.hasErrorInSubtree)) {
        expr.append(el('span', 'rt-tag-pill rt-tag-err', '❌ 오류'));
      } else if (node.hasWarning || (isCollapsed && node.hasWarningInSubtree)) {
        expr.append(el('span', 'rt-tag-pill rt-tag-warn', '⚠️ 경고'));
      }

      row.append(expr);

      // 우측 컴팩트 메타 (스레드 ID만 표기 — 순번 중복 제거)
      const meta = el('span', 'rt-row-meta');
      meta.textContent = `T${node.thread}`;
      row.append(meta);
      holder.append(row);

      // 인라인 서버 로그 / 경고 배너
      for (const log of node.attachedLogs) {
        const icon = log.level === 'ERROR' ? '❌' : log.level === 'WARNING' ? '⚠️' : 'ℹ️';
        const banner = el('div', `rt-inline-log lvl-${log.level}`);
        banner.style.setProperty('--depth', String(depth));
        banner.dataset.logSeq = String(log.seq);
        banner.dataset.logTraceSeq = String(node.seq);
        banner.innerHTML = `<b>${icon} [${esc(log.level)}]</b> <span>${esc(log.msg)}</span>`;
        holder.append(banner);
      }

      if (!isCollapsed && visibleChildren.length) {
        const kids = sortAsc ? visibleChildren : [...visibleChildren].reverse();
        const nextFlags = [...ancestorFlags, isLastSibling];
        kids.forEach((child, idx) => {
          const childEl = buildRow(child, depth + 1, idx === kids.length - 1, nextFlags);
          if (childEl) holder.append(childEl);
        });
      }
      return holder;
    }

    orderedRoots.forEach((r, idx) => {
      const rEl = buildRow(r, 0, idx === orderedRoots.length - 1, []);
      if (rEl) wrap.append(rEl);
    });

    if (!renderedCount) {
      wrap.append(el('div', 'rt-empty-state', '현재 필터 조건에 해당하는 호출 흐름이 없습니다. 필터를 해제하거나 다른 구간을 선택하세요.'));
    }
    viewport.replaceChildren(wrap);
    applyHoverDimming();
  }

  // ── Mode 2: 객체 라이프라인 시퀀스 뷰 (Object Swimlane Sequence Diagram)
  function renderSequenceSwimlane() {
    const { lanes: rawLanes, steps: rawSteps, activations } = model.lifelines;
    const steps = rawSteps.filter((st) => {
      if (!nodeMatchesPin(st.node)) return false;
      if (onlyCross && st.isSelf) return false;
      if (onlyAsync && st.callType !== 'async' && st.callType !== 'post') return false;
      return true;
    });

    const activeLaneKeys = new Set();
    for (const st of steps) {
      activeLaneKeys.add(st.fromKey);
      activeLaneKeys.add(st.toKey);
    }
    const lanes = rawLanes.filter((l) => activeLaneKeys.has(l.key));

    if (!lanes.length || !steps.length) {
      viewport.replaceChildren(el('div', 'rt-empty-state', '시퀀스 다이어그램에 표시할 호출이 없습니다.'));
      return;
    }

    const GUTTER = 64;
    const LANE_W = seqDensity === 'compact' ? 118 : seqDensity === 'wide' ? 196 : 148;
    const ROW_H = 34;
    const PAD_TOP = 14;
    const PAD_BOT = 34;
    const totalW = GUTTER + lanes.length * LANE_W + 32;
    const totalH = PAD_TOP + steps.length * ROW_H + PAD_BOT;
    const laneX = new Map(lanes.map((l, i) => [l.key, GUTTER + i * LANE_W + LANE_W / 2]));
    const selectedSeq = inspected?.seq || 0;

    const wrap = el('div', 'rt-seq-wrap');

    // Sticky 헤더
    const sticky = el('div', 'rt-seq-sticky');
    sticky.style.width = totalW + 'px';
    sticky.append(el('div', 'rt-seq-gutter-head', '순서'));
    for (const lane of lanes) {
      const head = el('div', 'rt-seq-lane-head');
      head.style.width = LANE_W + 'px';
      head.style.setProperty('--obj-c', lane.colorToken);
      head.dataset.laneKey = lane.key;
      head.dataset.pinObj = lane.key;
      head.title = `${lane.label} 클릭 시 Ego-Network 필터`;
      head.innerHTML =
        `<span class="lane-id">${esc(lane.instanceId ? '#' + lane.instanceId : 'static')}${lane.hasDestructor ? ' ~' : ''}</span>` +
        `<span class="lane-cls">${esc(lane.className)}</span>`;
      sticky.append(head);
    }
    wrap.append(sticky);

    // SVG 다이어그램
    const svg = svgEl('svg', {
      class: 'rt-seq-svg',
      width: totalW,
      height: totalH,
      viewBox: `0 0 ${totalW} ${totalH}`,
    });

    const defs = svgEl('defs');
    function makeArrow(id, color) {
      const m = svgEl('marker', {
        id,
        viewBox: '0 0 10 10',
        refX: '8.5',
        refY: '5',
        markerWidth: '6.5',
        markerHeight: '6.5',
        orient: 'auto-start-reverse',
      });
      m.append(svgEl('path', { d: 'M 0 1.2 L 9 5 L 0 8.8 z', fill: color }));
      defs.append(m);
    }
    makeArrow('rt-arr-sync', '#38BDF8');
    makeArrow('rt-arr-async', '#A78BFA');
    makeArrow('rt-arr-destruct', '#F43F5E');
    makeArrow('rt-arr-teardown', '#F59E0B');
    makeArrow('rt-arr-construct', '#10B981');
    svg.append(defs);

    // 수직 라이프라인 (점선)
    const rowIndexMap = new Map(steps.map((st, idx) => [st.rowIndex, idx]));
    for (const lane of lanes) {
      const cx = laneX.get(lane.key);
      const endRow = lane.destroyedAtRow >= 0 && rowIndexMap.has(lane.destroyedAtRow)
        ? rowIndexMap.get(lane.destroyedAtRow)
        : steps.length - 1;
      const endY = PAD_TOP + (endRow + 1) * ROW_H;
      svg.append(svgEl('line', {
        x1: cx,
        y1: 0,
        x2: cx,
        y2: endY,
        stroke: lane.colorToken,
        'stroke-opacity': '0.32',
        'stroke-width': '1.5',
        'stroke-dasharray': '4 4',
      }));
      // 소멸자 완료 지점에 ✕ 마커 표시
      if (lane.destroyedAtRow >= 0 && rowIndexMap.has(lane.destroyedAtRow)) {
        const dy = endY + 4;
        const gX = svgEl('g', { stroke: '#F43F5E', 'stroke-width': '2.4', 'stroke-linecap': 'round' });
        gX.append(svgEl('line', { x1: cx - 7, y1: dy - 7, x2: cx + 7, y2: dy + 7 }));
        gX.append(svgEl('line', { x1: cx + 7, y1: dy - 7, x2: cx - 7, y2: dy + 7 }));
        svg.append(gX);
      }
    }

    // 활성화 막대 (8px 폭)
    for (const act of activations) {
      if (!laneX.has(act.key)) continue;
      let minVis = Infinity;
      let maxVis = -1;
      for (let i = 0; i < steps.length; i++) {
        const r = steps[i].rowIndex;
        if (r >= act.startRow && r <= act.endRow && (steps[i].toKey === act.key || steps[i].fromKey === act.key)) {
          if (i < minVis) minVis = i;
          if (i > maxVis) maxVis = i;
        }
      }
      if (maxVis < minVis) continue;
      const cx = laneX.get(act.key);
      const y1 = PAD_TOP + minVis * ROW_H + 6;
      const h = Math.max(18, (maxVis - minVis + 1) * ROW_H - 12);
      const lane = lanes.find((l) => l.key === act.key);
      svg.append(svgEl('rect', {
        x: cx - 4,
        y: y1,
        width: 8,
        height: h,
        rx: 3,
        fill: lane ? lane.colorToken : '#38BDF8',
        'fill-opacity': '0.38',
        stroke: lane ? lane.colorToken : '#38BDF8',
        'stroke-opacity': '0.75',
        'stroke-width': '1',
      }));
    }

    // 수평 호출 화살표 & 순번 배지
    steps.forEach((st, idx) => {
      const y = PAD_TOP + idx * ROW_H + ROW_H / 2;
      const x1 = laneX.get(st.fromKey);
      const x2 = laneX.get(st.toKey);
      const g = svgEl('g', {
        class: 'rt-seq-step' + (st.node.seq === selectedSeq ? ' is-selected' : ''),
        'data-seq': st.node.seq,
        'data-from-key': st.fromKey,
        'data-to-key': st.toKey,
      });

      g.append(svgEl('rect', {
        class: 'rt-seq-row-bg',
        x: 2,
        y: y - ROW_H / 2 + 1,
        width: totalW - 4,
        height: ROW_H - 2,
        rx: 4,
        fill: idx % 2 ? 'rgba(255,255,255,0.015)' : 'transparent',
      }));

      // 왼쪽 전역 불변 순번 (#seq)
      const seqTxt = svgEl('text', {
        x: 32,
        y: y + 4,
        'text-anchor': 'middle',
        fill: '#94A3B8',
        'font-family': 'Consolas, monospace',
        'font-size': '10.5',
      });
      seqTxt.textContent = `#${st.node.seq}`;
      g.append(seqTxt);

      const isAsync = st.callType === 'async' || st.callType === 'post';
      const strokeColor =
        st.lifecycle === 'destruct' ? '#F43F5E' :
        isAsync ? '#A78BFA' :
        st.lifecycle === 'teardown' ? '#F59E0B' :
        st.lifecycle === 'construct' ? '#10B981' : '#38BDF8';
      const markerId =
        st.lifecycle === 'destruct' ? 'url(#rt-arr-destruct)' :
        isAsync ? 'url(#rt-arr-async)' :
        st.lifecycle === 'teardown' ? 'url(#rt-arr-teardown)' :
        st.lifecycle === 'construct' ? 'url(#rt-arr-construct)' : 'url(#rt-arr-sync)';

      if (st.isSelf) {
        const loopPath = `M ${x1 + 5} ${y - 6} C ${x1 + 36} ${y - 6}, ${x1 + 36} ${y + 9}, ${x1 + 6} ${y + 9}`;
        g.append(svgEl('path', {
          d: loopPath,
          fill: 'none',
          stroke: strokeColor,
          'stroke-width': '1.6',
          'stroke-dasharray': isAsync ? '4 3' : null,
          'marker-end': markerId,
        }));
        const lbl = svgEl('text', {
          x: x1 + 36,
          y: y + 3,
          fill: '#E2E8F0',
          'font-family': 'Consolas, monospace',
          'font-size': '11',
          'font-weight': '600',
        });
        lbl.textContent = (isAsync ? '⚡ ' : '') + st.methodName + '()';
        g.append(lbl);
      } else {
        const dir = x2 > x1 ? 1 : -1;
        const sx = x1 + dir * 5;
        const ex = x2 - dir * 7;
        g.append(svgEl('line', {
          x1: sx,
          y1: y + 2,
          x2: ex,
          y2: y + 2,
          stroke: strokeColor,
          'stroke-width': '1.8',
          'stroke-dasharray': isAsync ? '5 3' : null,
          'marker-end': markerId,
        }));
        const midX = (x1 + x2) / 2;
        const labelStr = (isAsync ? '⚡ ' : '') + st.methodName + '()';
        const pillW = Math.min(Math.abs(x2 - x1) - 16, Math.max(54, labelStr.length * 6.8 + 14));
        g.append(svgEl('rect', {
          x: midX - pillW / 2,
          y: y - 14,
          width: pillW,
          height: 15,
          rx: 4,
          fill: '#0B0E14',
          stroke: strokeColor,
          'stroke-opacity': '0.45',
          'stroke-width': '0.8',
        }));
        const lbl = svgEl('text', {
          x: midX,
          y: y - 3,
          'text-anchor': 'middle',
          fill: '#F8FAFC',
          'font-family': 'Consolas, monospace',
          'font-size': '10.5',
          'font-weight': '600',
        });
        lbl.textContent = labelStr.length > 26 ? labelStr.slice(0, 25) + '…' : labelStr;
        g.append(lbl);
      }

      // 인라인 경고/오류 마커
      if (st.attachedLogs.length) {
        const hasErr = st.attachedLogs.some((l) => l.level === 'ERROR');
        const hasWarn = st.attachedLogs.some((l) => l.level === 'WARNING');
        const badgeTxt = svgEl('text', {
          x: Math.max(x1, x2) + 12,
          y: y + 4,
          fill: hasErr ? '#FDA4AF' : hasWarn ? '#FCD34D' : '#7DD3FC',
          'font-size': '12',
        });
        badgeTxt.textContent = hasErr ? '❌' : hasWarn ? '⚠️' : 'ℹ️';
        g.append(badgeTxt);
      }

      svg.append(g);
    });

    wrap.append(svg);
    viewport.replaceChildren(wrap);
    applyHoverDimming();
  }

  // ── Mode 3: 인터랙티브 복합 노드 객체 그래프 (Compound Node Flow Graph)
  function renderObjectGraph() {
    const gm = model.graphModel;
    const visibleEdges = gm.edges.filter((e) => {
      if (hideGraphSelf && e.isSelf) return false;
      if (pinnedObjKey && e.fromKey !== pinnedObjKey && e.toKey !== pinnedObjKey) return false;
      return true;
    });
    const visibleBoxKeys = new Set();
    if (pinnedObjKey) {
      visibleBoxKeys.add(pinnedObjKey);
      for (const e of visibleEdges) {
        visibleBoxKeys.add(e.fromKey);
        visibleBoxKeys.add(e.toKey);
      }
    } else {
      for (const b of gm.boxList) visibleBoxKeys.add(b.key);
    }
    const visibleBoxes = gm.boxList.filter((b) => visibleBoxKeys.has(b.key));

    if (!visibleBoxes.length) {
      viewport.replaceChildren(el('div', 'rt-empty-state', '객체 그래프에 표시할 노드가 없습니다.'));
      return;
    }

    const scroller = el('div', 'rt-graph-scroller');
    const selectedSeq = inspected?.seq || 0;
    const selectedNode = selectedSeq ? model.nodeBySeq.get(selectedSeq) : null;
    const activeEdgeId =
      selectedNode && selectedNode.caller
        ? `${selectedNode.caller.key}|${selectedNode.caller.methodName}|${selectedNode.callee.key}|${selectedNode.callee.methodName}|${selectedNode.callType}`
        : '';

    const svg = svgEl('svg', {
      class: 'rt-graph-svg',
      width: Math.round(gm.width * graphZoom),
      height: Math.round(gm.height * graphZoom),
      viewBox: `0 0 ${gm.width} ${gm.height}`,
    });

    const defs = svgEl('defs');
    function makeGraphArrow(id, color) {
      const m = svgEl('marker', {
        id,
        viewBox: '0 0 10 10',
        refX: '8.5',
        refY: '5',
        markerWidth: '6.5',
        markerHeight: '6.5',
        orient: 'auto',
      });
      m.append(svgEl('path', { d: 'M 0 1 L 9 5 L 0 9 z', fill: color }));
      defs.append(m);
    }
    makeGraphArrow('rt-ga-sync', '#60A5FA');
    makeGraphArrow('rt-ga-async', '#A78BFA');
    makeGraphArrow('rt-ga-destruct', '#F43F5E');
    makeGraphArrow('rt-ga-teardown', '#F59E0B');
    makeGraphArrow('rt-ga-active', '#38BDF8');
    svg.append(defs);

    const edgeLayer = svgEl('g');
    const boxLayer = svgEl('g');
    svg.append(edgeLayer, boxLayer);

    // 1. Compound Parent Boxes + Inner Method Port Rows
    const HEADER_H = 34;
    const PORT_H = 24;
    for (const box of visibleBoxes) {
      const isGlow =
        selectedNode &&
        (selectedNode.callee.key === box.key || selectedNode.caller?.key === box.key);
      const g = svgEl('g', {
        class: 'rt-gbox' + (isGlow ? ' is-glow' : ''),
        'data-box-key': box.key,
        'data-pin-obj': box.key,
        style: `--obj-c:${box.colorToken}`,
      });

      // 본체 박스
      g.append(svgEl('rect', {
        class: 'rt-gbox-rect',
        x: box.x,
        y: box.y,
        width: box.w,
        height: box.h,
        rx: 8,
        fill: '#171E2C',
        stroke: isGlow ? box.colorToken : '#2E3B52',
        'stroke-width': isGlow ? '2.4' : '1.4',
      }));

      // 상단 컬러 헤더 바
      g.append(svgEl('path', {
        d: `M ${box.x + 8} ${box.y} H ${box.x + box.w - 8} Q ${box.x + box.w} ${box.y} ${box.x + box.w} ${box.y + 8} V ${box.y + HEADER_H} H ${box.x} V ${box.y + 8} Q ${box.x} ${box.y} ${box.x + 8} ${box.y} Z`,
        fill: '#1E293B',
      }));
      g.append(svgEl('rect', {
        x: box.x,
        y: box.y,
        width: box.w,
        height: 3.5,
        rx: 2,
        fill: box.colorToken,
      }));

      // 객체 ID + 클래스명
      const idTxt = svgEl('text', {
        x: box.x + 10,
        y: box.y + 22,
        fill: box.colorToken,
        'font-family': 'Consolas, monospace',
        'font-size': '11.5',
        'font-weight': '700',
      });
      idTxt.textContent = box.instanceId ? `#${box.instanceId}` : 'static';
      g.append(idTxt);

      const clsTxt = svgEl('text', {
        x: box.x + (box.instanceId ? 44 : 58),
        y: box.y + 22,
        fill: '#F1F5F9',
        'font-family': 'Consolas, monospace',
        'font-size': '11.5',
        'font-weight': '600',
      });
      clsTxt.textContent = box.className.length > 20 ? box.className.slice(0, 19) + '…' : box.className;
      g.append(clsTxt);

      // 우측 상태 마커 (~ 소멸, ⚠️ 경고)
      if (box.hasDestructor || box.warningCount || box.errorCount) {
        const stTxt = svgEl('text', {
          x: box.x + box.w - 10,
          y: box.y + 22,
          'text-anchor': 'end',
          fill: box.errorCount ? '#FDA4AF' : box.warningCount ? '#FCD34D' : '#F43F5E',
          'font-family': 'Consolas, monospace',
          'font-size': '11',
          'font-weight': '700',
        });
        stTxt.textContent = (box.errorCount ? '❌' : box.warningCount ? '⚠️' : '') + (box.hasDestructor ? ' ~' : '');
        g.append(stTxt);
      }

      // 내부 메서드 포트 행 (기반 소멸자 체인 접기 옵션 적용)
      const rawPorts = box.methodList;
      let foldedBaseCount = 0;
      const portsToDraw = foldBaseDtors
        ? rawPorts.filter((p) => {
            const isBase = p.lifecycle === 'destruct' && p.name.startsWith('~') && p.name.slice(1) !== box.className;
            if (isBase && !p.hasWarning) { foldedBaseCount++; return false; }
            return true;
          })
        : rawPorts;
      const drawPorts = portsToDraw.length ? portsToDraw : rawPorts;
      const displayH = HEADER_H + Math.max(1, drawPorts.length) * PORT_H + 8;
      if (displayH !== box.h) {
        g.querySelector('.rt-gbox-rect')?.setAttribute('height', String(displayH));
      }
      drawPorts.forEach((port, pIdx) => {
        const py = box.y + HEADER_H + pIdx * PORT_H + PORT_H / 2;
        const isPortActive = selectedNode && selectedNode.callee.key === box.key && selectedNode.callee.methodName === port.name;
        const pg = svgEl('g', {
          class: 'rt-gport',
          'data-seq': port.lastSeq,
        });
        pg.append(svgEl('rect', {
          x: box.x + 5,
          y: py - PORT_H / 2 + 2,
          width: box.w - 10,
          height: PORT_H - 4,
          rx: 4,
          fill: isPortActive ? 'rgba(30, 58, 138, 0.7)' : 'rgba(11, 14, 20, 0.55)',
          stroke: isPortActive ? '#3B82F6' : 'rgba(148, 163, 184, 0.14)',
          'stroke-width': '1',
        }));

        const dotColor =
          port.lifecycle === 'destruct' ? '#F43F5E' :
          port.lifecycle === 'teardown' ? '#F59E0B' :
          port.lifecycle === 'construct' ? '#10B981' : '#38BDF8';
        pg.append(svgEl('circle', { cx: box.x + 15, cy: py, r: 3.5, fill: dotColor }));

        const mTxt = svgEl('text', {
          x: box.x + 24,
          y: py + 4,
          fill: port.lifecycle === 'destruct' ? '#FDA4AF' : '#E2E8F0',
          'font-family': 'Consolas, monospace',
          'font-size': '11',
        });
        const suffix = (foldedBaseCount > 0 && port.lifecycle === 'destruct' && port.name === '~' + box.className)
          ? ` (+${foldedBaseCount})`
          : '';
        const dispName = port.name + suffix;
        mTxt.textContent = dispName.length > 22 ? dispName.slice(0, 21) + '…' : dispName;
        pg.append(mTxt);

        if (port.count > 1 || port.hasWarning) {
          const cTxt = svgEl('text', {
            x: box.x + box.w - 11,
            y: py + 4,
            'text-anchor': 'end',
            fill: port.hasWarning ? '#FCD34D' : '#94A3B8',
            'font-family': 'Consolas, monospace',
            'font-size': '10',
          });
          cTxt.textContent = (port.hasWarning ? '⚠️ ' : '') + (port.count > 1 ? `×${port.count}` : '');
          pg.append(cTxt);
        }
        g.append(pg);
      });

      boxLayer.append(g);
    }

    // 2. 포트 간 베지어 간선 (호출 횟수 비례 두께 + 순번 배지 + 스텝 재생 애니메이션)
    for (const edge of visibleEdges) {
      const fromBox = gm.boxes.get(edge.fromKey);
      const toBox = gm.boxes.get(edge.toKey);
      if (!fromBox || !toBox) continue;
      const fromPort = fromBox.methods.get(edge.fromMethod);
      const toPort = toBox.methods.get(edge.toMethod);
      const sy = fromBox.y + (fromPort ? fromPort.yOffset : HEADER_H / 2);
      const ty = toBox.y + (toPort ? toPort.yOffset : HEADER_H / 2);

      const isActive = edge.id === activeEdgeId;
      const isAsync = edge.callType === 'async' || edge.callType === 'post';
      const strokeColor =
        isActive ? '#38BDF8' :
        edge.lifecycle === 'destruct' ? '#F43F5E' :
        isAsync ? '#A78BFA' :
        edge.lifecycle === 'teardown' ? '#F59E0B' : '#60A5FA';
      const markerEnd =
        isActive ? 'url(#rt-ga-active)' :
        edge.lifecycle === 'destruct' ? 'url(#rt-ga-destruct)' :
        isAsync ? 'url(#rt-ga-async)' :
        edge.lifecycle === 'teardown' ? 'url(#rt-ga-teardown)' : 'url(#rt-ga-sync)';

      let pathD = '';
      let midX = 0;
      let midY = 0;

      if (edge.isSelf) {
        const sx = fromBox.x + fromBox.w;
        const bulge = 32 + Math.min(28, Math.abs(ty - sy) * 0.25);
        pathD = `M ${sx} ${sy} C ${sx + bulge} ${sy}, ${sx + bulge} ${ty}, ${sx + 2} ${ty}`;
        midX = sx + bulge * 0.78;
        midY = (sy + ty) / 2;
      } else {
        const goRight = toBox.x >= fromBox.x;
        const sx = goRight ? fromBox.x + fromBox.w : fromBox.x;
        const tx = goRight ? toBox.x - 2 : toBox.x + toBox.w + 2;
        const dx = Math.max(42, Math.abs(tx - sx) * 0.48);
        const c1x = goRight ? sx + dx : sx - dx;
        const c2x = goRight ? tx - dx : tx + dx;
        pathD = `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${ty}, ${tx} ${ty}`;
        midX = (sx + tx) / 2;
        midY = (sy + ty) / 2;
      }

      const strokeW = Math.min(4.2, 1.4 + Math.log2(edge.count) * 0.85);
      const eg = svgEl('g', {
        class: 'rt-gedge' + (isActive ? ' is-active' : ''),
        'data-seq': edge.lastSeq,
        'data-from-key': edge.fromKey,
        'data-to-key': edge.toKey,
      });

      const title = svgEl('title');
      title.textContent = `${fromBox.className}::${edge.fromMethod} → ${toBox.className}::${edge.toMethod} (${edge.count}회, 순번 #${edge.firstSeq})`;
      eg.append(title);

      // 클릭 히트 영역
      eg.append(svgEl('path', {
        d: pathD,
        fill: 'none',
        stroke: 'transparent',
        'stroke-width': '12',
      }));
      eg.append(svgEl('path', {
        class: 'rt-gedge-line',
        d: pathD,
        fill: 'none',
        stroke: strokeColor,
        'stroke-width': strokeW.toFixed(2),
        'stroke-opacity': isActive ? '1' : '0.72',
        'stroke-dasharray': isAsync && !isActive ? '5 4' : null,
        'marker-end': markerEnd,
      }));

      // 중앙 순번/횟수 배지
      const badgeLabel = edge.count > 1 ? `#${edge.firstStep}×${edge.count}` : `#${edge.firstStep}`;
      const bw = Math.max(24, badgeLabel.length * 6.5 + 8);
      eg.append(svgEl('rect', {
        x: midX - bw / 2,
        y: midY - 8,
        width: bw,
        height: 16,
        rx: 8,
        fill: isActive ? '#1E3A8A' : '#0B0E14',
        stroke: strokeColor,
        'stroke-width': isActive ? '1.5' : '1',
      }));
      const bTxt = svgEl('text', {
        x: midX,
        y: midY + 3.5,
        'text-anchor': 'middle',
        fill: '#F8FAFC',
        'font-family': 'Consolas, monospace',
        'font-size': '9.5',
        'font-weight': '600',
      });
      bTxt.textContent = badgeLabel;
      eg.append(bTxt);

      edgeLayer.append(eg);
    }

    scroller.append(svg);
    viewport.replaceChildren(scroller);

    // 기존 panzoom.js 연동
    if (typeof attachPanZoom === 'function') {
      graphPanZoom = attachPanZoom(scroller, {
        zoomBy(factor) {
          const next = Math.max(0.35, Math.min(2.4, graphZoom * factor));
          if (Math.abs(next - graphZoom) < 0.01) return false;
          graphZoom = next;
          svg.setAttribute('width', String(Math.round(gm.width * graphZoom)));
          svg.setAttribute('height', String(Math.round(gm.height * graphZoom)));
          const out = subControls.querySelector('.zoom-level');
          if (out) out.textContent = Math.round(graphZoom * 100) + '%';
          return true;
        },
      });
    }
    applyHoverDimming();
  }

  function fitGraphView() {
    const gm = model.graphModel;
    const scroller = viewport.querySelector('.rt-graph-scroller');
    if (!scroller || !gm.width || !gm.height) return;
    const rw = (scroller.clientWidth - 16) / gm.width;
    const rh = (scroller.clientHeight - 16) / gm.height;
    graphZoom = Math.max(0.35, Math.min(1.5, Math.min(rw, rh)));
    renderSubControls();
    renderObjectGraph();
  }

  // ── Mode 4: 서버 로그 & 원본 이벤트 테이블
  function levelClass(level) {
    if (level === 'ERROR') return 'rt-lvl rt-lvl-error';
    if (level === 'WARNING') return 'rt-lvl rt-lvl-warning';
    return 'rt-lvl rt-lvl-info';
  }

  function renderRawLogsView() {
    const wrap = el('div', 'rt-raw-wrap');
    if (rawSubMode === 'events') {
      if (!model.windowNodes.length) {
        wrap.append(el('div', 'rt-empty-state', '표시할 이벤트가 없습니다.'));
        viewport.replaceChildren(wrap);
        return;
      }
      const table = el('table', 'rt-log');
      table.innerHTML =
        '<thead><tr><th>순번</th><th>시각</th><th>종류</th><th>스레드</th><th>객체</th><th>호출 메서드</th></tr></thead><tbody></tbody>';
      const tbody = table.querySelector('tbody');
      const list = sortAsc ? model.windowNodes : [...model.windowNodes].reverse();
      const selectedSeq = inspected?.seq || 0;
      for (const n of list) {
        const tr = el('tr');
        tr.dataset.seq = String(n.seq);
        if (n.seq === selectedSeq) tr.className = 'rt-log-selected';
        tr.innerHTML =
          `<td>#${n.seq}</td>` +
          `<td>${esc(stamp(n))}</td>` +
          `<td>${esc(kinds[n.kind] || n.kind)}</td>` +
          `<td>${n.thread}</td>` +
          `<td>${esc(n.callee.instanceId ? `#${n.callee.instanceId} ${n.callee.className}` : 'static')}</td>` +
          `<td class="rt-log-msg">${esc(n.callee.className + '::' + n.callee.methodName)}</td>`;
        tbody.append(tr);
      }
      wrap.append(table);
      viewport.replaceChildren(wrap);
      return;
    }

    if (!logEntries.length) {
      wrap.append(
        el(
          'div',
          'rt-empty-state',
          !logAvailable
            ? '이 실행의 서버 로그(.cvlog)가 아직 없습니다. ULogger로 기록된 로그가 생기면 여기에 표시됩니다.'
            : '현재 필터 조건에 맞는 서버 로그가 없습니다.'
        )
      );
      viewport.replaceChildren(wrap);
      return;
    }

    const table = el('table', 'rt-log');
    table.innerHTML =
      '<thead><tr><th>순번</th><th>시각</th><th>레벨</th><th>스레드</th><th>내용</th><th>호출 추적</th></tr></thead><tbody></tbody>';
    const tbody = table.querySelector('tbody');
    for (const entry of logEntries) {
      const tr = el('tr');
      tr.dataset.logSeq = String(entry.seq);
      if (inspected?.log?.seq === entry.seq) tr.className = 'rt-log-selected';
      const actions = [];
      if (available && entry.traceSeq > 0) {
        actions.push(`<button type="button" data-jump-seq="${Number(entry.traceSeq)}" title="콜트리에서 #${Number(entry.traceSeq)} 시점으로 이동">#${Number(entry.traceSeq)} 호출 보기</button>`);
      }
      if (available && entry.objectId && entry.objectId !== '0') {
        actions.push(`<button type="button" data-pin-obj="${esc(entry.objectId)}">객체 #${esc(entry.objectId)}</button>`);
      }
      tr.innerHTML =
        `<td>#${Number(entry.seq)}</td>` +
        `<td>${esc(stamp(entry))}</td>` +
        `<td><span class="${levelClass(entry.level)}">${esc(entry.level)}</span></td>` +
        `<td>${entry.thread ? Number(entry.thread) : '-'}</td>` +
        `<td class="rt-log-msg">${esc(entry.msg)}</td>` +
        `<td><div class="rt-log-actions">${actions.join('')}</div></td>`;
      tbody.append(tr);
    }
    wrap.append(table);
    viewport.replaceChildren(wrap);
  }

  function renderMainViewport() {
    renderSubControls();
    if (!available && !logAvailable) {
      viewport.replaceChildren(
        el(
          'div',
          'rt-empty-state',
          '실행 중인 프로세스와 저장된 실행 기록이 없습니다. 프로젝트를 빌드해 실행하면 ChangeViewerTrace에 기록합니다.'
        )
      );
      return;
    }
    if (viewMode === 'tree') renderCallTree();
    else if (viewMode === 'sequence') renderSequenceSwimlane();
    else if (viewMode === 'graph') renderObjectGraph();
    else renderRawLogsView();
  }

  // ── Zone D: 우측 상세 인스펙터 & 스텝 플레이어
  function playerBarHtml() {
    const steps = activeStepsForPlayback();
    const curSeq = inspected?.seq || 0;
    const idx = steps.findIndex((s) => s.seq === curSeq);
    const curLabel = idx >= 0 ? `스텝 ${idx + 1} / ${steps.length} (#${curSeq})` : `전체 ${steps.length} 스텝`;
    const isPlaying = Boolean(playTimer);
    return (
      '<div class="rt-player">' +
      '<div class="rt-player-row">' +
      '<button type="button" data-play="first" title="첫 스텝">⏮</button>' +
      '<button type="button" data-play="prev" title="이전 스텝 (↑)">◀</button>' +
      `<button type="button" data-play="toggle" class="${isPlaying ? 'playing' : ''}" title="자동 재생/일시정지">${isPlaying ? '⏸ 정지' : '▶ 재생'}</button>` +
      '<button type="button" data-play="next" title="다음 스텝 (↓)">▶</button>' +
      '<button type="button" data-play="last" title="마지막 스텝">⏭</button>' +
      '<select data-play-speed="" aria-label="재생 속도">' +
      `<option value="0.5" ${playSpeed === 0.5 ? 'selected' : ''}>0.5x</option>` +
      `<option value="1" ${playSpeed === 1 ? 'selected' : ''}>1x</option>` +
      `<option value="2" ${playSpeed === 2 ? 'selected' : ''}>2x</option>` +
      '</select>' +
      '</div>' +
      `<div class="rt-player-status"><span>${esc(curLabel)}</span><span>단축키 ↑↓ / W 경고</span></div>` +
      '</div>'
    );
  }

  function renderNodeInspector(node) {
    const chain = model.breadcrumbOf(node.seq);
    const bcHtml = chain
      .map(
        (c, i) =>
          `<button type="button" class="rt-bc-item ${c.seq === node.seq ? 'current' : ''}" data-seq="${c.seq}">` +
          `<span class="rt-life-dot rt-life-${c.lifecycle}"></span>` +
          `<span>${i > 0 ? '↳ ' : ''}${esc(c.callee.className)}::<b>${esc(c.callee.methodName)}</b>` +
          `${c.callee.instanceId ? ' · #' + esc(c.callee.instanceId) : ''}</span>` +
          `<span class="rt-bc-seq">#${c.seq}</span></button>`
      )
      .join('');

    let sourceBtn = '<span class="dim">소스 위치 미기록</span>';
    if (node.path && Number.isInteger(node.line) && node.line > 0) {
      const slash = node.path.lastIndexOf('/');
      const dirPart = slash >= 0 ? node.path.slice(0, slash + 1) : '';
      const filePart = slash >= 0 ? node.path.slice(slash + 1) : node.path;
      sourceBtn =
        `<button type="button" class="rt-src-chip" data-source-path="${esc(node.path)}" data-source-line="${node.line}" title="${esc(node.path)}:${node.line}">` +
        `<span class="rt-src-file">${esc(filePart)}:${node.line}</span>` +
        (dirPart ? `<span class="rt-src-dir">${esc(dirPart)}</span>` : '') +
        '</button>';
    }

    const logsHtml = node.attachedLogs.length
      ? '<h4>연관 서버 로그</h4>' +
        node.attachedLogs
          .map(
            (l) =>
              `<div class="rt-inline-log lvl-${l.level}" style="margin:4px 0">` +
              `<b>[${esc(l.level)}]</b> <span>${esc(l.msg)}</span></div>`
          )
          .join('')
      : '';

    // 전후 인접 이벤트
    const idx = model.windowNodes.findIndex((n) => n.seq === node.seq);
    const prevNode = idx > 0 ? model.windowNodes[idx - 1] : null;
    const nextNode = idx >= 0 && idx + 1 < model.windowNodes.length ? model.windowNodes[idx + 1] : null;
    const adjHtml =
      '<h4>전후 인접 실행</h4>' +
      (prevNode
        ? `<div class="rt-row"><span class="dim">이전</span><button type="button" data-seq="${prevNode.seq}">#${prevNode.seq} · ${esc(prevNode.callee.className + '::' + prevNode.callee.methodName)}</button></div>`
        : '') +
      (nextNode
        ? `<div class="rt-row"><span class="dim">다음</span><button type="button" data-seq="${nextNode.seq}">#${nextNode.seq} · ${esc(nextNode.callee.className + '::' + nextNode.callee.methodName)}</button></div>`
        : '');

    const fromObjBtn = node.caller
      ? `<button type="button" data-inspect-obj="${esc(node.caller.key)}">${esc(node.caller.instanceId ? '#' + node.caller.instanceId + ' ' : '')}${esc(node.caller.className)}</button>`
      : '<span class="dim">진입점</span>';
    const toObjBtn = `<button type="button" data-inspect-obj="${esc(node.callee.key)}">${esc(node.callee.instanceId ? '#' + node.callee.instanceId + ' ' : '')}${esc(node.callee.className)}</button>`;

    return (
      `<h3>#${node.seq} · ${esc(node.callee.className)}::${esc(node.callee.methodName)}()</h3>` +
      '<dl class="rt-kv-grid">' +
      `<dt>호출 방식</dt><dd>${esc(node.callType === 'async' ? '비동기 콜백 (ASYNC)' : node.callType === 'post' ? '비동기 등록 (POST)' : kinds[node.kind] || '동기 호출')}</dd>` +
      `<dt>생명주기</dt><dd>${esc(lifeLabels[node.lifecycle] || node.lifecycle)}</dd>` +
      `<dt>계측 근거</dt><dd>${esc(node.scopeLabel)}</dd>` +
      `<dt>발신 → 수신</dt><dd>${fromObjBtn} → ${toObjBtn}</dd>` +
      `<dt>시각 · 스레드</dt><dd>${esc(stamp(node))} · T${node.thread}</dd>` +
      `<dt>반복 병합</dt><dd>${node.repeatCount > 1 ? node.repeatCount + '회 연속' : '1회'}</dd>` +
      `<dt>C++ 소스</dt><dd>${sourceBtn}</dd>` +
      '</dl>' +
      logsHtml +
      '<h4>호출 경로 Breadcrumb</h4>' +
      `<div class="rt-breadcrumb">${bcHtml}</div>` +
      adjHtml
    );
  }

  function renderObjectInspector(objKey) {
    const o = model.objects.get(objKey);
    if (!o) return '<h3>객체 정보 없음</h3><p class="dim">현재 구간에 이 객체의 이벤트가 없습니다.</p>';
    const recent = o.events.slice(-8).reverse();
    const memberHtml = inspected?.memberHtml || '<p class="dim">클래스 선언을 읽는 중…</p>';
    return (
      `<h3><span class="rt-obj-dot" style="display:inline-block;margin-right:6px;background:${esc(o.colorToken)}"></span>${esc(o.label)}</h3>` +
      '<dl class="rt-kv-grid">' +
      `<dt>구간 이벤트</dt><dd>${o.callCountInWindow}건</dd>` +
      `<dt>생성 관찰</dt><dd>${o.created ? '#' + o.created.seq : '이전 구간 생성'}</dd>` +
      `<dt>소멸 관찰</dt><dd>${o.destroyed ? '#' + o.destroyed.seq + ' (소멸됨)' : o.hasDestructorInWindow ? '소멸자(~) 호출' : '활성'}</dd>` +
      `<dt>연관 로그</dt><dd>오류 ${o.errorCount} · 경고 ${o.warningCount}</dd>` +
      '</dl>' +
      `<div style="margin:8px 0"><button type="button" class="rt-chip-btn" data-pin-obj="${esc(o.key)}" aria-pressed="${pinnedObjKey === o.key}">${pinnedObjKey === o.key ? 'Ego-Network 필터 해제' : '이 객체 중심 필터 (Pin)'}</button></div>` +
      `<section class="rt-class-members" aria-label="현재 클래스 선언">${memberHtml}</section>` +
      '<h4>구간 내 최근 호출</h4>' +
      recent
        .map(
          (e) =>
            `<div class="rt-row"><button type="button" data-seq="${e.seq}">#${e.seq} · ${esc(M.splitMethod(e).methodName)}()</button><small>${esc(kinds[e.kind] || e.kind)}</small></div>`
        )
        .join('')
    );
  }

  function renderLogInspector(entry) {
    const when = (Number.isFinite(entry.time) && entry.time > 0 ? dateFormat.format(entry.time) + ' ' : '') + stamp(entry);
    const traceBtn =
      available && entry.traceSeq > 0
        ? `<button type="button" data-jump-seq="${Number(entry.traceSeq)}">#${Number(entry.traceSeq)} 호출 시점으로 이동</button>`
        : '<span class="dim">연결된 호출 순번 없음</span>';
    return (
      `<h3><span class="${levelClass(entry.level)}">${esc(entry.level)}</span> 로그 #${Number(entry.seq)}</h3>` +
      `<p class="dim">${esc(when)}${entry.thread ? ' · T' + Number(entry.thread) : ''}</p>` +
      `<pre class="rt-log-detail-msg">${esc(entry.msg)}</pre>` +
      `<div class="rt-row">${traceBtn}</div>`
    );
  }

  function renderZoneD(refresh = false) {
    const show = Boolean(inspected);
    zoneD.hidden = !show;
    if (!show) {
      zoneD.replaceChildren();
      return;
    }
    if (refresh && zoneD.contains(document.activeElement)) return;

    let bodyHtml = '';
    if (inspected.log) {
      bodyHtml = renderLogInspector(inspected.log);
    } else if (inspected.seq && model.nodeBySeq.has(inspected.seq)) {
      bodyHtml = renderNodeInspector(model.nodeBySeq.get(inspected.seq));
    } else if (inspected.objectKey) {
      bodyHtml = renderObjectInspector(inspected.objectKey);
    } else {
      zoneD.hidden = true;
      return;
    }

    const fullHtml =
      '<div class="rt-insp-head"><span>상세 인스펙터</span><button type="button" data-close-insp="">닫기</button></div>' +
      `<div class="rt-insp-body">${bodyHtml}</div>` +
      (available ? playerBarHtml() : '');
    if (zoneD._content !== fullHtml) {
      zoneD.innerHTML = fullHtml;
      zoneD._content = fullHtml;
    }
  }

  async function refreshMembers() {
    const owner = inspected;
    if (!owner?.objectKey || owner.readingMembers) return;
    const obj = model.objects.get(owner.objectKey);
    if (!obj || obj.isStatic) return;
    owner.readingMembers = true;
    try {
      const type = obj.className;
      if (type && type !== '객체') {
        const query = new URLSearchParams({ project });
        if (owner.graphSignature) query.set('since', owner.graphSignature);
        const graph = await api('/api/structure?' + query);
        if (inspected !== owner || graph.unchanged) return;
        const candidates = graph.nodes.filter((n) => n.label === type || n.label.endsWith('::' + type));
        const node = candidates.length >= 1 ? candidates[0] : null;
        if (node && typeof classMemberSections === 'function') {
          const parents = new Set(graph.edges.filter((e) => e.from === node.id && e.kind === 'inheritance').map((e) => e.to));
          const classButton = (n) => `<button type="button" data-member-type="${esc(n.id)}">${esc(n.label)}</button>`;
          const baseLinks = graph.nodes.filter((n) => parents.has(n.id)).map(classButton).join(' ');
          owner.memberHtml =
            `<h4>현재 클래스 · ${classButton(node)}</h4>` +
            (baseLinks ? `<div class="pv-relation">부모 클래스 ${baseLinks}</div>` : '') +
            classMemberSections(node, esc, classMemberTargets(node, graph));
        } else {
          owner.memberHtml = `<p class="dim">${esc(type)}의 선언을 프로젝트에서 찾지 못했습니다.</p>`;
        }
        owner.graphSignature = graph.signature;
      }
    } catch {
      owner.memberHtml = '<p class="dim">클래스 선언을 읽지 못했습니다.</p>';
    } finally {
      owner.readingMembers = false;
      if (inspected === owner) {
        const panel = zoneD.querySelector('.rt-class-members');
        if (panel && owner.memberHtml) panel.innerHTML = owner.memberHtml;
      }
    }
  }

  // ── 스텝 선택 & 스크롤 동기화
  function selectSeq(seq, scrollIntoView = false) {
    if (!model.nodeBySeq.has(seq)) return;
    inspected = { seq };
    renderMainViewport();
    renderZoneD();
    if (scrollIntoView) {
      const target = viewport.querySelector(`[data-seq="${seq}"]`);
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  }

  function stepPlayback(dir) {
    const steps = activeStepsForPlayback();
    if (!steps.length) return;
    const curSeq = inspected?.seq || 0;
    let idx = steps.findIndex((s) => s.seq === curSeq);
    if (dir === 'first') idx = 0;
    else if (dir === 'last') idx = steps.length - 1;
    else if (dir === 'prev') idx = idx <= 0 ? 0 : idx - 1;
    else if (dir === 'next') idx = idx < 0 ? 0 : idx + 1 >= steps.length ? 0 : idx + 1;
    selectSeq(steps[idx].seq, true);
  }

  function togglePlayback() {
    if (playTimer) {
      stopPlayback();
      renderZoneD();
      return;
    }
    const steps = activeStepsForPlayback();
    if (!steps.length) return;
    if (!inspected?.seq) selectSeq(steps[0].seq, true);
    const intervalMs = Math.max(180, Math.round(750 / playSpeed));
    playTimer = setInterval(() => {
      const curSteps = activeStepsForPlayback();
      if (!curSteps.length) { stopPlayback(); return; }
      const idx = curSteps.findIndex((s) => s.seq === inspected?.seq);
      if (idx + 1 >= curSteps.length) {
        stopPlayback();
        renderZoneD();
        return;
      }
      selectSeq(curSteps[idx + 1].seq, true);
    }, intervalMs);
    renderZoneD();
  }

  function jumpToNextWarning() {
    const warnMarkers = logMarkers.filter((m) => m.traceSeq > 0 && (m.level === 'ERROR' || m.level === 'WARNING'));
    if (!warnMarkers.length) return;
    const target = warnMarkers[warnCycleIdx % warnMarkers.length];
    warnCycleIdx++;
    jumpToSeq(target.traceSeq);
  }

  function jumpToSeq(targetSeq) {
    if (!available || !targetSeq) return;
    const clamped = stats.total && targetSeq > stats.total ? stats.total : targetSeq;
    if (viewMode === 'logs') viewMode = 'tree';
    if (model.nodeBySeq.has(clamped) && clamped >= (stats.firstSeq || 0) && clamped <= (stats.lastSeq || 0)) {
      selectSeq(clamped, true);
      return;
    }
    changeBlock(clamped, clamped, 'at');
  }

  // ── AI Export 모달
  function updateAiModal() {
    const meta = {
      runLabel: runTitle || run,
      firstSeq: stats.firstSeq,
      lastSeq: stats.lastSeq,
      total: stats.total,
      sessionWarnings: Number(logCounts.WARNING || 0),
      sessionErrors: Number(logCounts.ERROR || 0),
    };
    const text =
      aiFormat === 'mermaid'
        ? M.exportMermaidSequence(model, meta, aiOpts)
        : aiFormat === 'json'
        ? M.exportStructuredJson(model, meta, aiOpts)
        : M.exportIndentedCallTree(model, meta, aiOpts);
    aiPreview.textContent = text;
    const estTokens = Math.max(1, Math.round(text.length / 3.6));
    if (aiTokenBadge) {
      aiTokenBadge.textContent = `~${estTokens.toLocaleString()} tokens`;
      aiTokenBadge.classList.toggle('warn', estTokens > 4000);
    }
    aiMeta.textContent = `${text.split('\n').length}줄 · ${text.length.toLocaleString()}자 · 세션 경고 ${meta.sessionWarnings} (구간 ${model.summary.windowWarningCount})`;
    aiBackdrop.querySelectorAll('[data-ai-format]').forEach((b) => {
      b.setAttribute('aria-selected', String(b.dataset.aiFormat === aiFormat));
    });
  }

  function openAiModal() {
    aiBackdrop.hidden = false;
    updateAiModal();
  }

  async function copyAiText() {
    const text = aiPreview.textContent || '';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = el('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    const prev = aiCopyBtn.textContent;
    aiCopyBtn.textContent = '복사 완료 ✓';
    setTimeout(() => { aiCopyBtn.textContent = prev; }, 1400);
  }

  // ── 데이터 로딩
  function updatePicker(processes, selected) {
    const items = processes.map((p) => [runKey(p), runLabel(p)]);
    if (!selected || !items.length) items.unshift(['', items.length ? '실행 선택' : '실행 기록 없음']);
    const options = [...picker.options];
    if (options.length !== items.length || items.some(([v, t], i) => options[i]?.value !== v || options[i]?.text !== t)) {
      picker.replaceChildren(...items.map(([v, t]) => new Option(t, v)));
    }
    picker.disabled = !processes.length;
    picker.value = selected;
    const chosen = processes.find((p) => runKey(p) === selected);
    runTitle = chosen ? runLabel(chosen) : '';
  }

  function rebuildModel() {
    model = M.buildCallHierarchy(rawEvents, rawParents, logMarkers);
  }

  function renderAll() {
    renderZoneA();
    renderZoneB();
    renderMainViewport();
    renderZoneD(true);
  }

  function clearRun() {
    stopPlayback();
    rawEvents = [];
    rawParents = [];
    logMarkers = [];
    signature = '';
    cursor = null;
    jumpSeq = 0;
    available = false;
    logAvailable = false;
    logCounts = { total: 0, INFO: 0, WARNING: 0, ERROR: 0 };
    logEntries = [];
    logSignature = '';
    logTotal = 0;
    logFiltered = 0;
    stats = {};
    pinnedObjKey = null;
    hoveredObjKey = null;
    collapsedSeqs.clear();
    inspected = null;
    rebuildModel();
    renderAll();
  }

  function clear() {
    busy = null;
    project = '';
    run = '';
    runTitle = '';
    viewMode = 'tree';
    rawSubMode = 'logs';
    logLevel = '';
    logQuery = '';
    treeQuery = '';
    objQuery = '';
    clearRun();
    picker.replaceChildren(new Option('실행 기록 검색 중…', ''));
    picker.disabled = true;
    statusEl.textContent = '';
  }

  function changeBlock(position, seq = 0, param = 'start') {
    stopPlayback();
    cursor = position;
    cursorParam = param;
    jumpSeq = seq;
    signature = '';
    busy = null;
    load(project);
  }

  async function loadLogs(force = false) {
    if (!project || !run || !logAvailable) {
      logEntries = [];
      logTotal = 0;
      logFiltered = 0;
      logSignature = '';
      if (viewMode === 'logs') renderMainViewport();
      return;
    }
    const [pid, runId] = run.split('/');
    const params = new URLSearchParams({ project, pid, runId, limit: '500' });
    if (logLevel) params.set('level', logLevel);
    if (logQuery) params.set('q', logQuery);
    if (!force && logSignature) params.set('signature', logSignature);
    const data = await api('/api/runtime-logs?' + params);
    if (run !== pid + '/' + runId) return;
    if (data.counts) logCounts = { total: Number(data.total || 0), ...data.counts };
    logTotal = Number(data.total || 0);
    if (!data.unchanged) {
      logEntries = data.logs || [];
      logFiltered = Number(data.filteredTotal || logEntries.length);
      logSignature = data.signature || '';
      if (viewMode === 'logs') {
        renderZoneA();
        renderMainViewport();
      }
    }
  }

  async function load(id) {
    if (project !== id) {
      clear();
      project = id;
    }
    if (busy) return;
    const job = {};
    busy = job;
    const params = new URLSearchParams({ project: id, limit: String(blockSize) });
    if (run) {
      const [pid, runId] = run.split('/');
      params.set('pid', pid);
      params.set('runId', runId);
    }
    if (signature) params.set('signature', signature);
    if (cursor !== null) params.set(cursorParam, String(cursor));

    try {
      const data = await api('/api/runtime?' + params);
      if (busy !== job) return;
      const key = runKey(data.selected);
      const missing = run && !key;
      if (key !== run) {
        clearRun();
        if (!missing) run = key;
      }
      const processes = data.processes || [];
      updatePicker(processes, key);
      available = processes.some((p) => runKey(p) === key && p.available);
      logAvailable = Boolean(data.logAvailable || processes.some((p) => runKey(p) === key && p.logAvailable));
      if (data.logCounts) logCounts = data.logCounts;
      const newMarkers = Array.isArray(data.logMarkers) ? data.logMarkers : [];
      const markersChanged = newMarkers.length !== logMarkers.length;
      logMarkers = newMarkers;

      if (!available && !logAvailable) {
        clearRun();
        statusEl.textContent = missing ? '선택한 실행을 찾을 수 없습니다.' : '저장된 실행 없음';
        return;
      }
      if (!available && logAvailable && viewMode !== 'logs') {
        viewMode = 'logs';
      }
      if (available) {
        for (const name of ['total', 'filteredTotal', 'firstSeq', 'lastSeq', 'earlierCursor', 'laterCursor', 'unstable', 'orderlyEnd']) {
          if (data[name] !== undefined) stats[name] = data[name];
        }
        if (data.hasEarlier !== undefined) stats.earlierCursor = data.hasEarlier ? stats.firstSeq : null;
        if (data.hasLater !== undefined) stats.laterCursor = data.hasLater ? stats.lastSeq + 1 : null;
        if (!data.unchanged || markersChanged) {
          if (!data.unchanged) {
            rawEvents = data.events || [];
            rawParents = data.parents || [];
            signature = data.signature || '';
          }
          rebuildModel();
          const scrollTarget = jumpSeq && model.nodeBySeq.has(jumpSeq) ? jumpSeq : 0;
          if (scrollTarget) {
            inspected = { seq: scrollTarget };
          } else if (inspected?.seq && (inspected.seq < (stats.firstSeq || 0) || inspected.seq > (stats.lastSeq || 0))) {
            // 윈도우 이동 시 범위 밖 낡은 선택(#1 main 등)을 자동 동기화 해제한다.
            inspected = null;
          }
          jumpSeq = 0;
          renderAll();
          if (scrollTarget) {
            const elTarget = viewport.querySelector(`[data-seq="${scrollTarget}"]`);
            if (elTarget && typeof elTarget.scrollIntoView === 'function') {
              elTarget.scrollIntoView({ block: 'center', inline: 'nearest' });
            }
          }
        } else {
          renderZoneA();
        }
        refreshMembers();
      }
      if (viewMode === 'logs') {
        await loadLogs(false);
      }
    } catch (e) {
      if (busy !== job) return;
      statusEl.textContent = '실행 기록을 갱신할 수 없습니다. ' + e.message;
    } finally {
      if (busy === job) busy = null;
    }
  }

  // ── 이벤트 바인딩
  picker.addEventListener('change', () => {
    if (!project || !picker.value || picker.value === run) return;
    busy = null;
    run = picker.value;
    clearRun();
    load(project);
  });

  // 미니맵 클릭/드래그 스크러빙
  let mmDragging = false;
  function scrubMinimap(ev) {
    const total = Number(stats.total || 0);
    if (!available || total <= 0) return;
    const rect = minimapTrack.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const targetSeq = Math.max(1, Math.min(total, Math.round(ratio * total)));
    changeBlock(targetSeq, 0, 'at');
  }
  minimapTrack.addEventListener('pointerdown', (ev) => {
    if (ev.target.closest('.rt-mm-pin')) return;
    mmDragging = true;
    minimapTrack.setPointerCapture(ev.pointerId);
    scrubMinimap(ev);
  });
  minimapTrack.addEventListener('pointerup', (ev) => {
    if (!mmDragging) return;
    mmDragging = false;
    try { minimapTrack.releasePointerCapture(ev.pointerId); } catch {}
  });

  // Zone B 호버 Dimming
  objListEl.addEventListener('pointerover', (ev) => {
    const card = ev.target.closest('.rt-obj-card[data-pin-obj]');
    const next = card ? card.dataset.pinObj : null;
    if (next !== hoveredObjKey) {
      hoveredObjKey = next;
      applyHoverDimming();
    }
  });
  objListEl.addEventListener('pointerleave', () => {
    if (hoveredObjKey !== null) {
      hoveredObjKey = null;
      applyHoverDimming();
    }
  });

  objSearchInput.addEventListener('input', () => {
    objQuery = objSearchInput.value.trim();
    renderZoneB();
  });

  // Zone C 검색 입력 위임
  subControls.addEventListener('input', (ev) => {
    if (ev.target.classList.contains('rt-tree-search')) {
      treeQuery = ev.target.value.trim();
      renderCallTree();
    } else if (ev.target.classList.contains('rt-log-search-in')) {
      logQuery = ev.target.value.trim();
      logSignature = '';
      clearTimeout(logSearchTimer);
      logSearchTimer = setTimeout(() => loadLogs(true).catch(() => {}), 160);
    }
  });

  // AI 내보내기 파라미터 변경
  aiBackdrop.addEventListener('change', (ev) => {
    const opt = ev.target?.dataset?.aiOpt;
    if (!opt) return;
    if (ev.target.type === 'checkbox') aiOpts[opt] = ev.target.checked;
    else if (opt === 'maxDepth') aiOpts[opt] = Number(ev.target.value) || 8;
    else aiOpts[opt] = ev.target.value;
    updateAiModal();
  });

  // 재생 속도 변경
  zoneD.addEventListener('change', (ev) => {
    if (ev.target.matches('[data-play-speed]')) {
      playSpeed = Number(ev.target.value) || 1;
      if (playTimer) {
        stopPlayback();
        togglePlayback();
      }
    }
  });

  // 통합 클릭 위임
  root.addEventListener('click', (ev) => {
    // 모달 배경 클릭 시 닫기
    if (ev.target === aiBackdrop) {
      aiBackdrop.hidden = true;
      return;
    }

    const btn = ev.target.closest('button');
    if (btn && root.contains(btn)) {
      const d = btn.dataset;
      if (d.action === 'wide') {
        if (typeof toggleWideDiagram === 'function') toggleWideDiagram();
        return;
      }
      if ('aiOpen' in d) { openAiModal(); return; }
      if ('aiClose' in d) { aiBackdrop.hidden = true; return; }
      if (d.aiFormat) { aiFormat = d.aiFormat; updateAiModal(); return; }
      if ('aiCopy' in d) { copyAiText(); return; }
      if ('railToggle' in d) { railCollapsed = !railCollapsed; renderZoneB(); return; }
      if ('nextWarn' in d) { jumpToNextWarning(); return; }
      if (d.block === 'older') { changeBlock(stats.earlierCursor, 0, 'before'); return; }
      if (d.block === 'newer') { changeBlock(stats.laterCursor); return; }
      if (d.block === 'latest') { changeBlock(null); return; }
      if (d.jumpSeq) { jumpToSeq(Number(d.jumpSeq)); return; }
      if (d.mode) {
        viewMode = d.mode;
        if (viewMode === 'logs') loadLogs(true).catch(() => {});
        renderZoneA();
        renderMainViewport();
        return;
      }
      if (d.rawSub) {
        rawSubMode = d.rawSub;
        if (rawSubMode === 'logs') loadLogs(true).catch(() => {});
        renderMainViewport();
        return;
      }
      if ('logLevel' in d) {
        logLevel = d.logLevel;
        logSignature = '';
        loadLogs(true).catch(() => {});
        renderSubControls();
        return;
      }
      if ('treeSort' in d) { sortAsc = !sortAsc; renderMainViewport(); return; }
      if (d.treeFilter === 'cross') { onlyCross = !onlyCross; renderMainViewport(); return; }
      if (d.treeFilter === 'async') { onlyAsync = !onlyAsync; renderMainViewport(); return; }
      if (d.treeFilter === 'warn') { onlyWarn = !onlyWarn; renderMainViewport(); return; }
      if (d.treeExpand === 'all') { collapsedSeqs.clear(); renderCallTree(); return; }
      if (d.treeExpand === 'none') {
        collapsedSeqs = new Set(model.allNodes.filter((n) => n.children.length > 0 && n.depth >= 1).map((n) => n.seq));
        renderCallTree();
        return;
      }
      if (d.toggleSeq) {
        const sq = Number(d.toggleSeq);
        if (collapsedSeqs.has(sq)) collapsedSeqs.delete(sq);
        else collapsedSeqs.add(sq);
        renderCallTree();
        return;
      }
      if ('seqDensity' in d) {
        seqDensity = seqDensity === 'standard' ? 'compact' : seqDensity === 'compact' ? 'wide' : 'standard';
        renderMainViewport();
        return;
      }
      if ('graphSelf' in d) { hideGraphSelf = !hideGraphSelf; renderMainViewport(); return; }
      if ('graphDtor' in d) { foldBaseDtors = !foldBaseDtors; renderMainViewport(); return; }
      if (d.gzoom) {
        if (d.gzoom === 'fit') { fitGraphView(); return; }
        if (d.gzoom === 'reset') { graphZoom = 1; renderMainViewport(); return; }
        if (graphPanZoom) graphPanZoom.zoomAt(d.gzoom === 'in' ? 1.2 : 1 / 1.2);
        return;
      }
      if (d.objFilter === 'warn') {
        objOnlyWarn = !objOnlyWarn;
        btn.setAttribute('aria-pressed', String(objOnlyWarn));
        renderZoneB();
        return;
      }
      if (d.objFilter === 'destruct') {
        objOnlyDestruct = !objOnlyDestruct;
        btn.setAttribute('aria-pressed', String(objOnlyDestruct));
        renderZoneB();
        return;
      }
      if ('unpin' in d) {
        pinnedObjKey = null;
        renderZoneB();
        renderMainViewport();
        renderZoneD(true);
        return;
      }
      if (d.pinObj) {
        pinnedObjKey = pinnedObjKey === d.pinObj ? null : d.pinObj;
        inspected = { objectKey: d.pinObj };
        renderZoneB();
        renderMainViewport();
        renderZoneD();
        refreshMembers();
        return;
      }
      if (d.inspectObj) {
        inspected = { objectKey: d.inspectObj };
        renderZoneD();
        refreshMembers();
        return;
      }
      if (d.memberType && inspected?.objectKey) {
        const origin = inspected;
        openMember(d.memberType, () => inspected === origin && !root.hidden);
        return;
      }
      if (d.sourcePath && d.sourceLine) {
        openLine(d.sourcePath, Number(d.sourceLine));
        return;
      }
      if (d.path && d.line) {
        openLine(d.path, Number(d.line), d.hash);
        return;
      }
      if ('closeInsp' in d) {
        stopPlayback();
        inspected = null;
        renderMainViewport();
        renderZoneD();
        return;
      }
      if (d.play) {
        if (d.play === 'toggle') togglePlayback();
        else { stopPlayback(); stepPlayback(d.play); }
        return;
      }
      if (d.seq) {
        selectSeq(Number(d.seq), false);
        return;
      }
    }

    // 비-버튼 요소 클릭 (트리 행, 인라인 로그, 시퀀스 스텝, 그래프 박스/간선/포트, 로그 테이블 행)
    const inlineLog = ev.target.closest('.rt-inline-log[data-log-seq]');
    if (inlineLog && root.contains(inlineLog)) {
      const lseq = Number(inlineLog.dataset.logSeq);
      const found = logMarkers.find((l) => l.seq === lseq) || logEntries.find((l) => l.seq === lseq);
      if (found) {
        inspected = { log: found };
        renderZoneD();
      }
      return;
    }

    const logRow = ev.target.closest('tr[data-log-seq]');
    if (logRow && root.contains(logRow)) {
      const found = logEntries.find((l) => String(l.seq) === logRow.dataset.logSeq);
      if (found) {
        inspected = { log: found };
        renderMainViewport();
        renderZoneD();
      }
      return;
    }

    const seqTarget = ev.target.closest('[data-seq]');
    if (seqTarget && root.contains(seqTarget)) {
      selectSeq(Number(seqTarget.dataset.seq), false);
      return;
    }

    const pinTarget = ev.target.closest('[data-pin-obj]');
    if (pinTarget && root.contains(pinTarget)) {
      const key = pinTarget.dataset.pinObj;
      pinnedObjKey = pinnedObjKey === key ? null : key;
      inspected = { objectKey: key };
      renderZoneB();
      renderMainViewport();
      renderZoneD();
      refreshMembers();
    }
  });

  // 키보드 단축키 (↑/↓ 스텝 이동, ←/→ 트리 접기/펼치기, 1/2/3/4 모드 전환, F 맞춤, W 다음 경고)
  document.addEventListener('keydown', (ev) => {
    if (root.hidden || !available) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!aiBackdrop.hidden) {
      if (ev.key === 'Escape') { aiBackdrop.hidden = true; ev.preventDefault(); }
      return;
    }
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

    if (ev.key === '1') { viewMode = 'tree'; renderZoneA(); renderMainViewport(); ev.preventDefault(); }
    else if (ev.key === '2') { viewMode = 'sequence'; renderZoneA(); renderMainViewport(); ev.preventDefault(); }
    else if (ev.key === '3') { viewMode = 'graph'; renderZoneA(); renderMainViewport(); ev.preventDefault(); }
    else if (ev.key === '4') { viewMode = 'logs'; loadLogs(true).catch(() => {}); renderZoneA(); renderMainViewport(); ev.preventDefault(); }
    else if (ev.key === 'ArrowDown') { stopPlayback(); stepPlayback('next'); ev.preventDefault(); }
    else if (ev.key === 'ArrowUp') { stopPlayback(); stepPlayback('prev'); ev.preventDefault(); }
    else if (ev.key === 'ArrowLeft' && viewMode === 'tree' && inspected?.seq) {
      collapsedSeqs.add(inspected.seq);
      renderCallTree();
      ev.preventDefault();
    } else if (ev.key === 'ArrowRight' && viewMode === 'tree' && inspected?.seq) {
      collapsedSeqs.delete(inspected.seq);
      renderCallTree();
      ev.preventDefault();
    } else if ((ev.key === 'f' || ev.key === 'F') && viewMode === 'graph') {
      fitGraphView();
      ev.preventDefault();
    } else if (ev.key === 'w' || ev.key === 'W') {
      jumpToNextWarning();
      ev.preventDefault();
    }
  });

  clear();
  return { clear, load };
}
