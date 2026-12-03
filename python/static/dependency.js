'use strict';

/* 클래스 사이의 종속 관계를 위(의존하는 쪽)에서 아래(의존받는 쪽)로 그린다.
   간선과 근거 줄은 서버의 /api/structure dependencies에서 받는다. 순환 간선은 위로 향하는 화살표로 그린다. */
function createDependencyView(root, api, esc, openLine, archive) {
  const canvas = root.querySelector('.pv-canvas'), detail = root.querySelector('.pv-detail');
  const status = root.querySelector('.pv-status'), picker = root.querySelector('.dep-select');
  const nearby = root.querySelector('.dep-nearby'), aux = root.querySelector('.dep-aux');
  const kindBoxes = [...root.querySelectorAll('[data-dep-kind]')];
  const popoverTrigger = root.querySelector('.dep-filter-trigger');
  const popoverEl = root.querySelector('.dep-popover');
  const KINDS = {inheritance:'상속', own:'멤버 보유', ref:'멤버 참조', signature:'함수 시그니처', use:'구현에서 사용'};
  const ORDER = Object.keys(KINDS);
  const SVG = 'http://www.w3.org/2000/svg';
  // 초기 진입 시 너비 맞춤('fit')으로 글자가 읽히는 크기로 보여 주고, '전체 맞춤'은 버튼으로 선택한다.
  let project = '', signature = null, busy = null, selected = '', zoom = 'fit', scaleFactor = 1;

  function syncPopoverLabel() {
    if (!popoverTrigger) return;
    const activeCount = kindBoxes.filter(b => b.checked).length;
    popoverTrigger.textContent = `관계 유형 (${activeCount}/${kindBoxes.length}) ▾`;
  }
  syncPopoverLabel();
  let nodes = new Map(), deps = [], trail = [], layout = null, request = 0;
  const byLabel = (a,b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id);

  function enabled() { return new Set(kindBoxes.filter(b => b.checked).map(b => b.dataset.depKind)); }
  function shortName(label) {
    let depth = 0, split = -1;
    for (let i = 0; i < label.length; i++) {
      const c = label[i];
      if (c === '<' || c === '(') depth++;
      else if (c === '>' || c === ')') depth = Math.max(0, depth-1);
      else if (!depth && c === ':' && label[i+1] === ':') split = i++;
    }
    return split < 0 ? {name:label, group:''} : {name:label.slice(split+2), group:label.slice(0,split)};
  }

  function clear() {
    archive.clear();
    request++;
    project = ''; signature = null; busy = null; selected = ''; zoom = 'fit'; trail = []; layout = null;
    nodes = new Map(); deps = [];
    picker.innerHTML = '<option value="">전체 클래스</option>';
    nearby.checked = false; nearby.disabled = true;
    detail.hidden = true; detail.replaceChildren(); status.textContent = '';
    canvas.innerHTML = '<div class="empty">종속 관계를 불러오는 중…</div>';
  }

  // 표준 라이브러리 특수화(std::hash<…> 등)와 .cpp 안의 익명 보조 타입은 기본으로 숨긴다.
  const isAux = node => /^std::/.test(node.label) || node.label.includes('(anonymous@');

  // 화면에 그릴 간선: 켜 둔 종류만 남기고, 가장 강한 종류로 선 모양을 정한다.
  function visibleEdges() {
    const kinds = enabled();
    const result = [];
    for (const dep of deps) {
      const shown = ORDER.filter(k => kinds.has(k) && dep.kinds[k]);
      if (!shown.length || dep.from === dep.to) continue;
      if (!aux.checked && (isAux(nodes.get(dep.from)) || isAux(nodes.get(dep.to)))) continue;
      if (nearby.checked && selected && dep.from !== selected && dep.to !== selected) continue;
      result.push({...dep, shown, primary:shown[0]});
    }
    return result;
  }

  // ---- 배치(층 그래프) ----
  // 1) 순환은 DFS의 역방향 간선을 뒤집어 끊는다. 화살표는 원래 방향(위로 향함)으로 그린다.
  // 2) 의존하는 쪽을 위층에 두고, 각 클래스를 의존 대상 바로 위까지 내려 세로 간격을 줄인다.
  // 3) 두 층 이상 건너뛰는 간선은 사이 층마다 통로 점을 넣어 클래스 상자 사이로만 지나가게 한다.
  // 4) 위·아래 이웃의 중앙값으로 순서를 정하고, 층 사이 교차 수가 가장 적은 순서를 남긴다.
  // 5) 가로 위치는 연결된 이웃 쪽으로 당기되 상자끼리 겹치지 않게 한다.
  function layoutGraph(ids, edges, size) {
    const label = id => nodes.get(id).label;
    const out = new Map(ids.map(id => [id, []])), indegree = new Map(ids.map(id => [id, 0]));
    for (const e of edges) { out.get(e.from).push(e); indegree.set(e.to, indegree.get(e.to) + 1); }
    for (const list of out.values()) list.sort((a,b) => label(a.to).localeCompare(label(b.to)));
    const starts = [...ids].sort((a,b) => indegree.get(a) - indegree.get(b) || out.get(b).length - out.get(a).length || label(a).localeCompare(label(b)));
    const state = new Map(), reversed = new Set();
    for (const start of starts) {
      if (state.has(start)) continue;
      const stack = [[start, 0]];
      state.set(start, 1);
      while (stack.length) {
        const top = stack.at(-1), list = out.get(top[0]);
        if (top[1] < list.length) {
          const e = list[top[1]++], seen = state.get(e.to);
          if (seen === 1) reversed.add(e);
          else if (!seen) { state.set(e.to, 1); stack.push([e.to, 0]); }
        } else { state.set(top[0], 2); stack.pop(); }
      }
    }
    const arcs = edges.map(e => reversed.has(e) ? {edge:e, from:e.to, to:e.from, up:true} : {edge:e, from:e.from, to:e.to, up:false});
    const preds = new Map(ids.map(id => [id, []])), succs = new Map(ids.map(id => [id, []]));
    for (const a of arcs) { succs.get(a.from).push(a.to); preds.get(a.to).push(a.from); }
    const remaining = new Map(ids.map(id => [id, preds.get(id).length]));
    const topo = starts.filter(id => !remaining.get(id));
    for (let i = 0; i < topo.length; i++) for (const n of succs.get(topo[i])) if (!remaining.set(n, remaining.get(n) - 1).get(n)) topo.push(n);
    const level = new Map();
    for (const id of topo) level.set(id, Math.max(0, ...preds.get(id).map(p => level.get(p) + 1)));
    for (const id of [...topo].reverse()) {
      const below = succs.get(id).map(s => level.get(s));
      if (below.length) level.set(id, Math.min(...below) - 1);
    }
    const maxOf = (list, start = -Infinity) => list.reduce((m, v) => v > m ? v : m, start);
    const rows = Array.from({length: maxOf([...level.values()], 0) + 1}, () => []);
    const vertex = new Map();
    for (const id of ids) { vertex.set(id, {real:true, ...size.get(id), row:level.get(id)}); rows[level.get(id)].push(id); }
    let dummy = 0;
    for (const a of arcs) {
      a.path = [a.from];
      for (let r = level.get(a.from) + 1; r < level.get(a.to); r++) {
        const d = '~' + dummy++;
        vertex.set(d, {real:false, w:0, h:0, row:r});
        rows[r].push(d); a.path.push(d);
      }
      a.path.push(a.to);
    }
    const up = new Map([...vertex.keys()].map(v => [v, []])), down = new Map([...vertex.keys()].map(v => [v, []]));
    for (const a of arcs) for (let i = 1; i < a.path.length; i++) { down.get(a.path[i-1]).push(a.path[i]); up.get(a.path[i]).push(a.path[i-1]); }
    // 순서: 중앙값 정렬을 여러 번 하고 교차가 가장 적은 결과를 남긴다.
    const index = new Map();
    const reindex = () => rows.forEach(row => row.forEach((v, i) => index.set(v, i)));
    rows[0].sort((a,b) => label(a).localeCompare(label(b)));
    reindex();
    const median = (v, side) => {
      const list = side.get(v).map(n => index.get(n)).sort((a,b) => a - b);
      if (!list.length) return index.get(v);
      const m = list.length >> 1;
      return list.length % 2 ? list[m] : (list[m-1] + list[m]) / 2;
    };
    for (let r = 1; r < rows.length; r++) {
      const key = new Map(rows[r].map(v => [v, median(v, up)]));
      rows[r].sort((a,b) => key.get(a) - key.get(b));
    }
    reindex();
    const crossings = () => {
      let total = 0;
      for (let r = 0; r + 1 < rows.length; r++) {
        const segs = rows[r].flatMap(v => down.get(v).map(n => [index.get(v), index.get(n)]));
        for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++)
          if ((segs[i][0] - segs[j][0]) * (segs[i][1] - segs[j][1]) < 0) total++;
      }
      return total;
    };
    let best = rows.map(row => [...row]), bestCount = crossings();
    for (let pass = 0; pass < 24 && bestCount; pass++) {
      const downward = pass % 2 === 0;
      const order = downward ? rows.keys() : [...rows.keys()].reverse();
      for (const r of order) {
        if (downward ? r === 0 : r === rows.length - 1) continue;
        const key = new Map(rows[r].map(v => [v, median(v, downward ? up : down)]));
        rows[r].sort((a,b) => key.get(a) - key.get(b) || index.get(a) - index.get(b));
        rows[r].forEach((v, i) => index.set(v, i));
      }
      const count = crossings();
      if (count < bestCount) { bestCount = count; best = rows.map(row => [...row]); }
    }
    best.forEach((row, r) => { rows[r] = row; });
    reindex();
    // 가로 위치: 이웃의 중심 쪽으로 당긴 뒤, 왼쪽·오른쪽으로 밀어 낸 두 결과의 평균으로 겹침을 푼다.
    const gap = (a, b) => vertex.get(a).real && vertex.get(b).real ? 34 : 14;
    const x = new Map();
    for (const row of rows) { let at = 0; for (let i = 0; i < row.length; i++) { if (i) at += gap(row[i-1], row[i]); x.set(row[i], at); at += vertex.get(row[i]).w; } }
    const center = v => x.get(v) + vertex.get(v).w / 2;
    for (let iter = 0; iter < 40; iter++) {
      const sweep = iter % 2 ? [...rows].reverse() : rows;
      for (const row of sweep) {
        const want = row.map(v => {
          const near = [...up.get(v), ...down.get(v)];
          const target = near.length ? near.reduce((s, n) => s + center(n), 0) / near.length : center(v);
          return target - vertex.get(v).w / 2;
        });
        const right = [...want], left = [...want];
        for (let i = 1; i < row.length; i++) right[i] = Math.max(right[i], right[i-1] + vertex.get(row[i-1]).w + gap(row[i-1], row[i]));
        for (let i = row.length - 2; i >= 0; i--) left[i] = Math.min(left[i], left[i+1] - vertex.get(row[i]).w - gap(row[i], row[i+1]));
        row.forEach((v, i) => x.set(v, (right[i] + left[i]) / 2));
        for (let i = 1; i < row.length; i++) x.set(row[i], Math.max(x.get(row[i]), x.get(row[i-1]) + vertex.get(row[i-1]).w + gap(row[i-1], row[i])));
      }
    }
    const minX = [...x.values()].reduce((m, v) => v < m ? v : m, Infinity);
    for (const [v, value] of x) x.set(v, value - minX);
    // 세로: 층 사이 간격은 지나가는 선의 수에 맞춰 넓힌다.
    const top = [], height = [];
    let y = 0;
    rows.forEach((row, r) => {
      height[r] = maxOf(row.filter(v => vertex.get(v).real).map(v => vertex.get(v).h), 22);
      top[r] = y;
      const passing = row.reduce((s, v) => s + down.get(v).length, 0);
      y += height[r] + 44 + Math.min(48, passing * 1.5);
    });
    for (const [v, info] of vertex) Object.assign(info, {x:x.get(v), y:top[info.row] + (height[info.row] - info.h) / 2, top:top[info.row], bottom:top[info.row] + height[info.row]});
    const width = maxOf([...vertex.values()].map(v => v.x + v.w), 0);
    return {vertex, arcs, width, height: top.at(-1) + height.at(-1), crossings: bestCount};
  }

  // 서로 의존하는 클래스(순환)를 찾아 테두리로 표시한다.
  function cyclic(ids, edges) {
    const out = new Map(ids.map(id => [id, []]));
    for (const e of edges) out.get(e.from).push(e.to);
    const reach = id => { const seen = new Set(out.get(id)); for (const v of seen) for (const n of out.get(v)) seen.add(n); return seen; };
    return new Set(ids.filter(id => reach(id).has(id)));
  }

  function nodeButton(node, adjacent, cycle) {
    const {name, group} = shortName(node.label);
    const dim = selected && !adjacent.has(node.id) && node.id !== selected;
    return `<button type="button" class="dep-node${dim ? ' dim' : ''}${cycle ? ' cycle' : ''}" data-class="${esc(node.id)}" aria-pressed="${node.id === selected}" title="${esc(node.label + ' · ' + node.path + ':' + node.line + (cycle ? '\n다른 클래스와 서로 의존하는 순환에 포함됨' : ''))}">`
      + `${group ? '<small>'+esc(group)+'</small>' : ''}<strong>${esc(name)}</strong></button>`;
  }

  let pending = false, cache = null;
  function render() {
    // 숨겨진 탭에서는 상자 크기를 잴 수 없다(0). 보일 때 다시 그린다.
    if (root.hidden || !canvas.clientWidth) { pending = true; return; }
    pending = false;
    const edges = visibleEdges();
    const linked = new Set(edges.flatMap(e => [e.from, e.to]));
    if (selected) linked.add(selected);
    const ids = [...nodes.keys()].filter(id => linked.has(id)).sort((a,b) => byLabel(nodes.get(a), nodes.get(b)));
    const hiddenAux = aux.checked ? 0 : [...nodes.values()].filter(isAux).length;
    status.textContent = `클래스·구조체 ${nodes.size}개 중 ${ids.length}개 표시 · 종속 관계 ${edges.length}건 표시 (전체 ${deps.length}건)`
      + (hiddenAux ? ` · 보조 타입 ${hiddenAux}개 숨김` : '');
    const adjacent = new Set(edges.filter(e => e.from === selected || e.to === selected).flatMap(e => [e.from, e.to]));
    const alone = nearby.checked && selected ? [] : [...nodes.values()].filter(n => !linked.has(n.id) && (aux.checked || !isAux(n))).sort(byLabel);
    const keep = [canvas.scrollLeft, canvas.scrollTop];
    if (!ids.length) {
      layout = null;
      canvas.innerHTML = '<div class="empty">켜 둔 종류의 종속 관계가 없습니다.</div>' + aloneHtml(alone);
      return;
    }
    const cycle = cyclic(ids, edges);
    canvas.innerHTML = `<div class="dep-scroll"><div class="dep-stage"><svg class="dep-edges"></svg>`
      + ids.map(id => nodeButton(nodes.get(id), adjacent, cycle.has(id))).join('') + `</div></div>` + aloneHtml(alone);
    const stage = canvas.querySelector('.dep-stage'), svg = stage.querySelector('svg');
    const buttons = new Map([...stage.querySelectorAll('.dep-node')].map(b => [b.dataset.class, b]));
    // 측정 중 stage가 0px로 수축해 노드가 세로 1글자씩 쪼개지지 않도록 넉넉한 임시 폭에서 실측한다.
    stage.style.width = '4096px';
    stage.style.height = '4096px';
    // 노드 크기는 실제 글자 크기로 잰다(글자 배율 설정을 따른다).
    // 연결이 많은 클래스는 화살표 끝점이 한 점에 몰리지 않게 끝점 간격(10px) 만큼 상자를 넓힌다.
    const degree = new Map(ids.map(id => [id, [0, 0]]));
    for (const e of edges) { degree.get(e.from)[0]++; degree.get(e.to)[1]++; }
    const size = new Map([...buttons].map(([id,b]) => {
      const strong = b.querySelector('strong');
      const small = b.querySelector('small');
      const padX = 28;
      const contentW = Math.ceil(Math.max(
        b.offsetWidth,
        b.scrollWidth,
        strong ? strong.scrollWidth + padX : 0,
        small ? small.scrollWidth + padX : 0,
      )) + 4;
      const w = Math.max(contentW, Math.ceil(Math.max(...degree.get(id)) * 10 / .64) + 12);
      b.style.width = w + 'px';
      return [id, {w, h: Math.ceil(b.offsetHeight)}];
    }));
    // 선택·강조만 바뀌면 같은 배치를 다시 쓴다(간선과 상자 크기가 같을 때).
    const cacheKey = JSON.stringify([ids.map(id => [id, size.get(id).w, size.get(id).h]), edges.map(e => e.from + '>' + e.to)]);
    if (cache?.key !== cacheKey) cache = {key: cacheKey, graph: layoutGraph(ids, edges, size)};
    const graph = cache.graph, pad = 28;
    const width = graph.width + pad * 2, height = graph.height + pad * 2;
    for (const [id, b] of buttons) {
      const v = graph.vertex.get(id);
      b.style.left = pad + v.x + 'px'; b.style.top = pad + v.y + 'px';
    }
    stage.style.width = width + 'px'; stage.style.height = height + 'px';
    svg.setAttribute('width', width); svg.setAttribute('height', height);
    svg.innerHTML = `<defs>${[...ORDER, 'out', 'in'].map(k => `<marker id="dep-arrow-${k}" class="mark-${k}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z"/></marker>`).join('')}</defs>`;
    // 끝점: 한 상자에서 나가는(아래쪽)·들어오는(위쪽) 선을 다음 점의 가로 위치 순서대로 나눠 붙인다.
    const ports = new Map();
    const port = (id, side, arc, toward) => {
      const key = id + side;
      if (!ports.has(key)) ports.set(key, []);
      ports.get(key).push({arc, toward});
    };
    const at = v => graph.vertex.get(v);
    for (const a of graph.arcs) {
      port(a.path[0], 'bottom', a, at(a.path[1]).x + at(a.path[1]).w / 2);
      port(a.path.at(-1), 'top', a, at(a.path.at(-2)).x + at(a.path.at(-2)).w / 2);
    }
    const portX = new Map();
    for (const [key, list] of ports) {
      const id = key.replace(/(bottom|top)$/, ''), v = at(id);
      list.sort((p, q) => p.toward - q.toward);
      list.forEach((p, i) => portX.set(p.arc.edge.from + '>' + p.arc.edge.to + key.slice(id.length),
        pad + v.x + v.w * (list.length === 1 ? .5 : .18 + .64 * i / (list.length - 1))));
    }
    const byNode = new Map();
    for (const a of graph.arcs) {
      const e = a.edge, key = e.from + '>' + e.to;
      const pts = [[portX.get(key + 'bottom'), pad + at(a.path[0]).y + at(a.path[0]).h]];
      for (const d of a.path.slice(1, -1)) {
        const v = at(d);
        pts.push([pad + v.x, pad + v.top], [pad + v.x, pad + v.bottom]);
      }
      pts.push([portX.get(key + 'top'), pad + at(a.path.at(-1)).y]);
      if (a.up) pts.reverse();
      let d = `M${pts[0][0]},${pts[0][1]}`;
      for (let i = 1; i < pts.length; i++) {
        const [x0, y0] = pts[i-1], [x1, y1] = pts[i];
        if (x0 === x1) { d += ` L${x1},${y1}`; continue; }
        const mid = (y0 + y1) / 2;
        d += ` C${x0},${mid} ${x1},${mid} ${x1},${y1}`;
      }
      const role = !selected ? '' : e.from === selected ? 'out' : e.to === selected ? 'in' : 'dim';
      const group = document.createElementNS(SVG, 'g');
      group.setAttribute('class', `dep-link kind-${e.primary}${role ? ' ' + role : ''}${a.up ? ' upward' : ''}`);
      const line = document.createElementNS(SVG, 'path');
      line.setAttribute('d', d);
      line.setAttribute('class', 'dep-edge');
      line.setAttribute('marker-end', `url(#dep-arrow-${role === 'out' || role === 'in' ? role : e.primary})`);
      // 선보다 넓은 투명 선으로 마우스를 올리기 쉽게 한다.
      const hit = document.createElementNS(SVG, 'path');
      hit.setAttribute('d', d);
      hit.setAttribute('class', 'dep-hit');
      const title = document.createElementNS(SVG, 'title');
      title.textContent = `${nodes.get(e.from).label} → ${nodes.get(e.to).label}\n${e.shown.map(k => KINDS[k] + ' ' + e.kinds[k].length + '곳').join(' · ')}${a.up ? '\n(순환: 아래 클래스가 위 클래스에 의존)' : ''}`;
      hit.append(title);
      group.append(line, hit);
      svg.append(group);
      for (const id of [e.from, e.to]) (byNode.get(id) || byNode.set(id, []).get(id)).push(group);
    }
    layout = {stage, width, height, byNode, crossings: graph.crossings};
    scale();
    canvas.scrollLeft = keep[0]; canvas.scrollTop = keep[1];
  }

  // 마우스를 올린 클래스의 선만 또렷하게 남긴다(선택 전 미리보기).
  canvas.addEventListener('pointerover', ev => {
    const node = ev.target.closest('.dep-node');
    const svg = canvas.querySelector('.dep-edges');
    if (!node || !svg || !layout) return;
    svg.classList.add('hovering');
    for (const g of layout.byNode.get(node.dataset.class) || []) g.classList.add('hot');
  });
  canvas.addEventListener('pointerout', ev => {
    const node = ev.target.closest('.dep-node');
    if (!node || node.contains(ev.relatedTarget)) return;
    canvas.querySelector('.dep-edges')?.classList.remove('hovering');
    canvas.querySelectorAll('.dep-link.hot').forEach(g => g.classList.remove('hot'));
  });

  function aloneHtml(alone) {
    if (!alone.length) return '';
    return `<details class="dep-alone"><summary>표시한 종류의 종속 관계가 없는 클래스 · ${alone.length}</summary><div>`
      + alone.map(n => `<button type="button" data-class="${esc(n.id)}" aria-pressed="${n.id === selected}">${esc(n.label)}</button>`).join('') + '</div></details>';
  }

  // zoom: 숫자(직접 배율) · 'fit'(너비 맞춤) · 'all'(가로·세로 모두 한 화면)
  const zoomLevel = root.querySelector('.zoom-level');
  const clampZoom = value => Math.max(.15, Math.min(3, value));
  function scale() {
    if (!layout) return;
    const width = Math.max(200, canvas.clientWidth - 8), height = Math.max(150, canvas.clientHeight - 8);
    scaleFactor = zoom === 'fit' ? clampZoom(Math.max(0.55, Math.min(1, width / layout.width)))
      : zoom === 'all' ? clampZoom(Math.min(1, width / layout.width, height / layout.height)) : zoom;
    zoomLevel.textContent = Math.round(scaleFactor * 100) + '%';
    layout.stage.style.transform = `scale(${scaleFactor})`;
    const holder = layout.stage.parentElement;
    holder.style.width = layout.width * scaleFactor + 'px';
    holder.style.height = layout.height * scaleFactor + 'px';
  }

  function reveal(id) {
    const button = [...canvas.querySelectorAll('[data-class]')].find(b => b.dataset.class === id);
    button?.scrollIntoView({block:'nearest', inline:'center'});
    button?.focus({preventScroll:true});
  }

  function sourceButton(ref, label) {
    return `<button type="button" class="pv-source" data-path="${esc(ref.path)}" data-line="${ref.line}" data-hash="${esc(ref.sourceHash || '')}" title="${esc(ref.text || '')}">${esc(label || ref.path + ' · ' + ref.line + '행')}</button>`;
  }

  function relationRows(list, outgoing) {
    return list.sort((a,b) => byLabel(nodes.get(outgoing ? a.to : a.from), nodes.get(outgoing ? b.to : b.from))).map(dep => {
      const other = nodes.get(outgoing ? dep.to : dep.from);
      const kinds = ORDER.filter(k => dep.kinds[k]).map(k =>
        `<div class="dep-kind"><span class="dep-badge kind-${k}">${KINDS[k]}</span>${dep.kinds[k].map(ev =>
          `<span class="dep-evidence">${sourceButton(ev, ev.path.split('/').pop() + ':' + ev.line)}<code>${esc(ev.text)}</code></span>`).join('')}</div>`).join('');
      return `<div class="dep-relation"><button type="button" data-class="${esc(other.id)}">${esc(other.label)}</button>${kinds}</div>`;
    }).join('');
  }

  function describe() {
    const node = nodes.get(selected);
    detail.hidden = !node;
    if (!node) { archive.clear(); detail.replaceChildren(); return; }
    const outgoing = deps.filter(d => d.from === selected), incoming = deps.filter(d => d.to === selected);
    const back = trail.length ? '<button type="button" data-action="back">← 뒤로</button>' : '';
    detail.innerHTML = `<header>${back}<h3>${esc(node.label)}</h3><button type="button" data-action="close">상세 닫기</button></header>`
      + `<div class="pv-relation">선언 ${sourceButton(node)}</div>`
      + `<h4>이 클래스가 의존하는 클래스 · ${outgoing.length}</h4>${relationRows(outgoing, true) || '<p>확인된 종속 관계가 없습니다.</p>'}`
      + `<h4>이 클래스에 의존하는 클래스 · ${incoming.length}</h4>${relationRows(incoming, false) || '<p>이 클래스를 사용하는 클래스가 없습니다.</p>'}`
      + '<div class="class-history-slot"></div>';
    archive.mount(detail.querySelector('.class-history-slot'), project, node.id);
  }

  function select(id, {remember = false} = {}) {
    const next = nodes.has(id) ? id : '';
    if (remember && selected && next && next !== selected) trail.push(selected);
    if (!next) trail = [];
    selected = next;
    picker.value = selected;
    nearby.disabled = !selected;
    if (!selected) nearby.checked = false;
    describe(); render(); detail.scrollTop = 0;
    if (selected) reveal(selected);
  }

  root.addEventListener('click', ev => {
    if (popoverTrigger && ev.target === popoverTrigger) {
      const open = popoverEl.hidden;
      popoverEl.hidden = !open;
      popoverTrigger.setAttribute('aria-expanded', String(open));
      return;
    }
    const presetBtn = ev.target.closest('[data-dep-preset]');
    if (presetBtn && root.contains(presetBtn)) {
      const p = presetBtn.dataset.depPreset;
      const sets = {
        strong: new Set(['own', 'ref']),
        header: new Set(['own', 'ref', 'signature', 'inheritance']),
        all: new Set(['own', 'ref', 'signature', 'use', 'inheritance']),
      };
      const target = sets[p] || sets.all;
      kindBoxes.forEach(box => { box.checked = target.has(box.dataset.depKind); });
      syncPopoverLabel();
      render();
      return;
    }
    if (popoverEl && !popoverEl.hidden && !ev.target.closest('.dep-popover-wrap')) {
      popoverEl.hidden = true;
      popoverTrigger?.setAttribute('aria-expanded', 'false');
    }
    const b = ev.target.closest('[data-class],[data-path],[data-action]');
    if (!b) return;
    if (b.dataset.class) return select(b.dataset.class, {remember: detail.contains(b)});
    if (b.dataset.path) return openLine(b.dataset.path, Number(b.dataset.line), b.dataset.hash);
    if (b.dataset.action === 'back') { const last = trail.pop(); selected = ''; return select(last || ''); }
    if (b.dataset.action === 'close') return select('');
    if (b.dataset.action === 'wide') { toggleWideDiagram(); return; }
    if (b.dataset.action === 'in' || b.dataset.action === 'out') panzoom.zoomAt(b.dataset.action === 'in' ? 1.25 : .8);
    else if (['fit','all','reset'].includes(b.dataset.action)) {
      zoom = b.dataset.action === 'reset' ? 1 : b.dataset.action;
      scale();
    }
  });
  picker.addEventListener('change', () => { trail = []; select(picker.value); });
  nearby.addEventListener('change', render);
  kindBoxes.forEach(box => box.addEventListener('change', () => { syncPopoverLabel(); render(); }));
  aux.addEventListener('change', render);
  new ResizeObserver(() => { if (typeof zoom === 'string') scale(); }).observe(canvas);
  const panzoom = attachPanZoom(canvas, {zoomBy(factor) {
    const next = clampZoom(scaleFactor * factor);
    if (!layout || next === scaleFactor) return false;
    zoom = next; scale();
  }});

  async function load(id) {
    if (project !== id) { clear(); project = id; }
    if (busy) return busy;
    const seq = ++request;
    const job = (async () => {
      try {
        const params = new URLSearchParams({project:id});
        if (signature) params.set('since', signature);
        const graph = await api('/api/structure?' + params);
        if (seq !== request) return;
        if (graph.unchanged && pending) render();
        if (!graph.unchanged) {
          signature = graph.signature;
          nodes = new Map(graph.nodes.map(n => [n.id, n]));
          deps = (graph.dependencies || []).filter(d => nodes.has(d.from) && nodes.has(d.to));
          picker.innerHTML = '<option value="">전체 클래스</option>' + [...nodes.values()].sort(byLabel)
            .map(n => `<option value="${esc(n.id)}">${esc(n.label)}</option>`).join('');
          if (!nodes.has(selected)) { selected = ''; trail = []; }
          trail = trail.filter(t => nodes.has(t));
          picker.value = selected; nearby.disabled = !selected;
          const top = detail.scrollTop;
          describe(); render(); detail.scrollTop = top;
        }
      } catch (e) {
        if (seq !== request) return;
        status.textContent = '종속 관계를 갱신하지 못했습니다. ' + e.message;
        if (signature == null) canvas.innerHTML = '<div class="empty">현재 소스를 읽을 수 없습니다.</div>';
      } finally { if (busy === job) busy = null; }
    })();
    busy = job;
    return job;
  }
  return {clear, load};
}
