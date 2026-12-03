// 가로 분할은 파일 목록의 기존 너비를, 세로 분할은 양쪽 칸 중 첫 칸의 비율을 기억한다.
(() => {
  'use strict';
  const keys = {tree: 'changeviewer.treeWidth', history: 'changeviewer.historyRatio', detail: 'changeviewer.graphRatio'};
  const sizes = {};
  for (const [kind, key] of Object.entries(keys)) {
    try {
      const value = Number(localStorage.getItem(key));
      if (Number.isFinite(value) && value > 0 && (kind === 'tree' || value < 1)) sizes[kind] = value;
    } catch { /* 저장소를 사용할 수 없어도 이 창에서는 조절할 수 있다. */ }
  }

  function geometry(bar) {
    const kind = bar.dataset.split;
    const before = bar.previousElementSibling, after = bar.nextElementSibling;
    if (!before || !after || !bar.getClientRects().length) return null;
    const dimension = kind === 'tree' ? 'width' : 'height';
    const size = before.getBoundingClientRect()[dimension];
    const total = size + after.getBoundingClientRect()[dimension];
    if (total <= 0) return null;
    // 작은 창에서도 양쪽에 접근할 수 있게, 최소 공간은 실제 가용 크기 안에서 줄인다.
    const min = Math.min(kind === 'tree' ? 200 : 64, total * 0.20);
    const max = total - Math.min(kind === 'tree' ? 320 : 96, total * 0.30);
    return {kind, before, after, size, total, min, max};
  }

  const clamp = (value, g) => Math.min(g.max, Math.max(g.min, value));
  function sync(bar) {
    const g = geometry(bar);
    if (!g) return;
    const saved = sizes[g.kind];
    const size = saved == null ? g.size : clamp(g.kind === 'tree' ? saved : saved * g.total, g);
    if (g.kind === 'tree') {
      if (saved == null) bar.parentElement.style.removeProperty('--tree-w');
      else bar.parentElement.style.setProperty('--tree-w', size + 'px');
    } else {
      const history = g.kind === 'history';
      const pane = history ? g.before : g.after;
      pane.classList.toggle('split-sized', saved != null);
      const prop = history ? '--history-size' : '--detail-size';
      if (saved == null) pane.style.removeProperty(prop);
      else {
        // 포인터·경계선은 화면 좌표, 글자 확대가 적용된 각 칸 내부의 CSS 길이는 확대 전 좌표다.
        const zoom = pane.currentCSSZoom || 1;
        pane.style.setProperty(prop, ((history ? size : g.total - size) / zoom) + 'px');
      }
    }
    const percent = v => String(Math.round(v * 100 / g.total));
    bar.setAttribute('aria-valuemin', percent(g.min));
    bar.setAttribute('aria-valuemax', percent(g.max));
    bar.setAttribute('aria-valuenow', percent(size));
    const label = {tree: '파일 목록', history: '이력', detail: '관계도'}[g.kind];
    bar.setAttribute('aria-valuetext', label + ' ' + percent(size) + '%');
  }

  function save(kind) {
    try {
      if (sizes[kind] == null) localStorage.removeItem(keys[kind]);
      else localStorage.setItem(keys[kind], String(sizes[kind]));
    } catch { /* 현재 창의 선택은 유지한다. */ }
  }

  const bars = () => document.querySelectorAll('.pane-split[data-split]');
  const syncAll = () => bars().forEach(sync);
  function move(bar, g, size) {
    sizes[g.kind] = g.kind === 'tree' ? clamp(size, g) : clamp(size, g) / g.total;
    sync(bar);
  }

  let drag = null;
  function bind(bar) {
    const kind = bar.dataset.split;
    const horizontal = kind !== 'tree';
    const coordinate = ev => horizontal ? ev.clientY : ev.clientX;
    bar.title = bar.getAttribute('aria-label') + ' · 드래그 또는 방향키 · 두 번 클릭하면 기본 크기';
    function reset() {
      delete sizes[kind];
      save(kind);
      syncAll();
    }
    bar.addEventListener('dblclick', reset);
    bar.addEventListener('pointerdown', ev => {
      const g = geometry(bar);
      if (!g || drag || ev.button !== 0 || !ev.isPrimary) return;
      drag = {bar, id: ev.pointerId, start: coordinate(ev), size: g.size, saved: sizes[kind]};
      bar.setPointerCapture(ev.pointerId);
      bar.focus({preventScroll: true});
      bar.classList.add('dragging');
      document.body.classList.add('resizing');
      ev.preventDefault();
    });
    bar.addEventListener('pointermove', ev => {
      if (drag?.bar !== bar || ev.pointerId !== drag.id) return;
      const g = geometry(bar);
      if (g) move(bar, g, drag.size + coordinate(ev) - drag.start);
    });
    function end(ev) {
      if (drag?.bar !== bar || ev.pointerId !== drag.id) return;
      if (ev.type === 'pointerup') save(kind);
      else sizes[kind] = drag.saved;
      drag = null;
      bar.classList.remove('dragging');
      document.body.classList.remove('resizing');
      syncAll();
    }
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) bar.addEventListener(event, end);
    bar.addEventListener('keydown', ev => {
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const g = geometry(bar);
      if (!g) return;
      const step = ev.shiftKey ? 40 : 10;
      const positions = {Home: g.min, End: g.max};
      positions[horizontal ? 'ArrowUp' : 'ArrowLeft'] = g.size - step;
      positions[horizontal ? 'ArrowDown' : 'ArrowRight'] = g.size + step;
      if (ev.key === 'Enter') reset();
      else if (Object.hasOwn(positions, ev.key)) {
        move(bar, g, positions[ev.key]);
        save(kind);
      } else return;
      ev.preventDefault();
      ev.stopPropagation();
    });
  }

  let frame = 0;
  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; syncAll(); });
  }
  const resize = new ResizeObserver(schedule);
  const registered = new WeakSet();
  function register() {
    for (const bar of bars()) {
      if (registered.has(bar)) continue;
      registered.add(bar);
      bind(bar);
      // 상세를 열거나 닫을 때, 글자·창 크기가 바뀔 때도 저장 비율을 현재 가용 공간에 맞춘다.
      for (const pane of [bar, bar.previousElementSibling, bar.nextElementSibling]) if (pane) resize.observe(pane);
    }
    schedule();
  }
  register();
  const views = new MutationObserver(register);
  for (const el of document.querySelectorAll('#diffPane, #structureView, #runtimeView')) views.observe(el, {childList:true});
  window.addEventListener('resize', schedule);
})();
