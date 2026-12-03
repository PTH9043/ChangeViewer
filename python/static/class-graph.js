'use strict';

function createChangeGraph(root, api, rowHtml, esc, archive, openSource) {
  const map = root.querySelector('.cg-map'), detail = root.querySelector('.cg-detail');
  let key = '', version = '', projectId = '', request = 0, pending = null, loaded = '';
  let changes = new Map(), contexts = [], selected = null, trail = [];
  const fit = root.querySelector('[data-tree-fit]'), wide = root.querySelector('[data-tree-wide]');
  const savedFiles = document.getElementById('savedFiles');
  function archiveFiles() {
    if (!root.hasAttribute('data-saved')) {savedFiles.replaceChildren(); return;}
    const paths = new Set([...changes.values()].flatMap(n=>n.files.map(f=>f.path)));
    savedFiles.innerHTML='<h3>저장 시점의 변경 파일 · '+paths.size+'개</h3>'+[...paths].sort().map(path=>
      '<button type="button" data-saved-path="'+esc(path)+'">'+esc(path)+'</button>').join('');
  }
  savedFiles.addEventListener('click',ev=>{
    const path=ev.target.closest('[data-saved-path]')?.dataset.savedPath;
    if (!path) return;
    const owners=[...changes.values()].filter(n=>n.files.some(f=>f.path===path));
    const owner=owners.find(n=>n.id===selected?.id) || owners[0];
    const buttons=map.querySelectorAll('[data-id]');
    const b=[...buttons].find(el=>el.dataset.id===owner?.id);
    if (b) {b.click();b.scrollIntoView({block:'nearest',inline:'nearest'});}
    [...detail.querySelectorAll('.cg-diff-file')].find(section=>section.querySelector('h4')?.textContent===path)?.scrollIntoView({block:'start'});
  });
  // 사용자 배율(treeZoom)에 너비 맞춤 배율을 곱한다.
  let treeZoom = 1;
  const zoomLevel = root.querySelector('.zoom-level');
  function fitTrees() {
    zoomLevel.textContent = Math.round(treeZoom * 100) + '%';
    if (!map.clientWidth) return;
    const style = getComputedStyle(map);
    const width = map.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    for (const tree of map.querySelectorAll('.ct-tree')) {
      tree.style.zoom = '1';
      const fitted = fit.getAttribute('aria-pressed')==='true' ? Math.min(1,width / Math.max(1,tree.offsetWidth)) : 1;
      tree.style.zoom = String(fitted * treeZoom);
    }
  }
  const panzoom = attachPanZoom(map, {zoomBy(factor) {
    const next = Math.max(.3, Math.min(3, treeZoom * factor));
    if (next === treeZoom || !map.querySelector('.ct-tree')) return false;
    treeZoom = next; fitTrees();
  }});
  root.querySelector('.ct-toolbar').addEventListener('click', ev => {
    const action = ev.target.closest('[data-tree-zoom]')?.dataset.treeZoom;
    if (action === 'reset') { treeZoom = 1; fitTrees(); }
    else if (action) panzoom.zoomAt(action === 'in' ? 1.25 : .8);
  });
  // 표시 범위: 'changed'는 바뀐 클래스와 기반 클래스만, 'all'은 기준 시점의 전체 상속 트리.
  const scopeKey = 'changeviewer.treeScope';
  let scope = localStorage.getItem(scopeKey) === 'all' ? 'all' : 'changed';
  const scopeButtons = root.querySelectorAll('[data-tree-scope]');
  function showScope() {
    for (const b of scopeButtons) b.setAttribute('aria-pressed', String(b.dataset.treeScope === scope));
  }
  showScope();
  for (const b of scopeButtons) b.addEventListener('click', () => {
    if (b.dataset.treeScope === scope) return;
    scope = b.dataset.treeScope; localStorage.setItem(scopeKey, scope); showScope();
    if (!contexts.length) return;
    map.scrollLeft = map.scrollTop = 0; draw();
    if (selected) locate(false);
    else map.querySelector('.ct-card[data-changed=true]')?.scrollIntoView({block:'nearest',inline:'nearest'});
  });
  new ResizeObserver(fitTrees).observe(map);
  fit.addEventListener('click',()=>{
    fit.setAttribute('aria-pressed',String(fit.getAttribute('aria-pressed')!=='true'));
    fitTrees();
  });
  wide.addEventListener('click',()=>{
    const expanded = root.classList.toggle('ct-wide');
    wide.setAttribute('aria-pressed',String(expanded));
    wide.textContent = expanded ? '기본 배치로' : '관계도 넓게';
  });

  function clear() {
    request++; archive.clear();
    key = version = projectId = loaded = ''; pending = null; changes.clear(); contexts = []; selected = null; trail = [];
    map.innerHTML = '<div class="empty">변경 관계도를 불러오는 중…</div>';
    detail.hidden = true; detail.replaceChildren();
    root.removeAttribute('data-saved'); savedFiles.replaceChildren();
  }
  // 상속 트리는 클래스 구조도만 그린다. 구조체와 protobuf 생성 클래스는 트리 아래 「기타」 칸에 모은다.
  const generatedPath = path => /\.pb\.(?:h|cc)$|(?:^|\/)generated\//i.test(path || '');
  const isGenerated = node => Boolean(node) && (generatedPath(node.path) || (node.files || []).some(f => generatedPath(f.path)));
  // 구조체 판단은 기준 구조(현재 선언)를 우선하고, 기준 구조에 없는 변경 노드만 변경 기록의 선언 종류를 쓴다.
  const isOther = (ctx, id) => {
    // 기준 구조 노드는 kind가 class/struct이고, 변경 기록 노드는 kind가 늘 class라 declKind에 실제 종류가 있다.
    const node = ctx.nodes.get(id) || changes.get(id), change = changes.get(id);
    return isGenerated(node) || isGenerated(change) || (node?.declKind || node?.kind) === 'struct';
  };
  let otherOpen = false, otherForced = false; // otherOpen: 사용자가 펼친 상태. otherForced: 기타 항목을 선택해 강제로 펼침.
  map.addEventListener('toggle', ev => {
    if (!ev.target.matches?.('.ct-other')) return;
    if (otherForced && ev.target.open) return; // 다시 그리면서 강제로 펼친 것은 사용자 선택으로 저장하지 않는다.
    otherForced = false; otherOpen = ev.target.open;
  }, true);

  function splitQualified(label) {
    const text = String(label || '');
    let depth = 0, split = -1;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '<' || c === '(') depth++;
      else if (c === '>' || c === ')') depth = Math.max(0, depth - 1);
      else if (!depth && c === ':' && text[i + 1] === ':') split = i++;
    }
    return split < 0 ? { ns: '', name: text } : { ns: text.slice(0, split), name: text.slice(split + 2) };
  }

  function nodeButton(node, ctx, reference, full) {
    const change = changes.get(node.id);
    const count = change?.files.reduce((n,f) => n + f.changes.length,0);
    const status = (change ? '변경 ' + count + '행' : full ? '변경 없음' : '상속 경로') +
      (isGenerated(node) || isGenerated(change) ? ' · protobuf' : '');
    const { ns, name } = splitQualified(node.label);
    return '<button type="button" class="ct-card" data-id="'+esc(node.id)+'" data-ctx="'+ctx+
      '" data-changed="'+Boolean(change)+'" aria-pressed="'+(selected?.id===node.id && selected.ctx===ctx)+
      '" title="'+esc(node.label)+'">'+(ns ? '<em class="ct-ns">'+esc(ns)+'</em>' : '')+'<span>'+esc(name)+'</span><small>'+status+
      (reference ? ' · 다른 가지에도 표시' : '')+'</small></button>';
  }

  function forest(ctx, index, seeds, full, skipped) {
    const included = new Set(seeds), work = [...seeds];
    for (const id of work) {
      for (const base of ctx.parents.get(id) || []) if (!included.has(base)) {
        // 기반 타입이 구조체·protobuf이면 트리에 올리지 않고 「기타」로 보낸다.
        if (isOther(ctx,base)) { skipped.add(base); continue; }
        included.add(base); work.push(base);
      }
    }
    const children = new Map([...included].map(id=>[id,[]]));
    for (const child of included) for (const base of ctx.parents.get(child) || []) {
      if (included.has(base)) children.get(base).push(child);
    }
    const order = (a,b) => ctx.nodes.get(a).label.localeCompare(ctx.nodes.get(b).label);
    const seen = new Set();
    function branch(id) {
      const reference = seen.has(id);
      seen.add(id);
      const sub = reference ? [] : children.get(id).sort(order);
      return '<li>'+nodeButton(ctx.nodes.get(id),index,reference,full)+(sub.length
        ? '<ul>'+sub.map(branch).join('')+'</ul>' : '')+'</li>';
    }
    const roots = [...included].filter(id => !ctx.parents.get(id)?.size);
    function descendants(id) {
      const reached = new Set([id]);
      for (const parent of reached) for (const child of children.get(parent)) reached.add(child);
      return reached.size;
    }
    const sizes = new Map(roots.map(id=>[id,descendants(id)]));
    roots.sort((a,b)=>sizes.get(b)-sizes.get(a) || order(a,b));
    const groups = roots.map(id=>'<ul class="ct-tree">'+branch(id)+'</ul>');
    for (const id of included) if (!seen.has(id)) groups.push('<ul class="ct-tree">'+branch(id)+'</ul>');
    return '<section class="ct-group"><h3>'+esc(ctx.basis)+'</h3><div class="ct-forest">'+groups.join('')+'</div></section>';
  }

  function draw() {
    let body = '';
    const others = [];
    contexts.forEach((ctx,i)=>{
      // 전체 보기는 서버가 보낸 첫 기준 구조에만 적용한다. 변경 전 선언 기준까지 펼치면 같은 트리가 두 번 그려진다.
      const full = scope==='all' && i===0 && Boolean(ctx.source);
      const seeds = new Set(full ? ctx.nodes.keys() : ctx.changed);
      if (selected?.ctx===i) seeds.add(selected.id);
      const classes = new Set(), other = new Set();
      for (const id of seeds) (isOther(ctx,id) ? other : classes).add(id);
      if (classes.size) body += forest(ctx,i,classes,full,other);
      for (const id of other) others.push({ctx,i,id});
    });
    if (others.length) {
      const changedCount = others.filter(o=>changes.has(o.id)).length;
      const forced = others.some(o=>selected?.id===o.id && selected.ctx===o.i);
      otherForced = forced && !otherOpen;
      const open = forced || otherOpen;
      others.sort((a,b)=>Number(changes.has(b.id))-Number(changes.has(a.id)) || a.ctx.nodes.get(a.id).label.localeCompare(b.ctx.nodes.get(b.id).label));
      body += '<details class="ct-group ct-other"'+(open?' open':'')+'><summary>기타 · 구조체·protobuf <span>'+others.length+'개'+
        (changedCount ? ' (변경 '+changedCount+')' : '')+'</span></summary><div class="ct-other-list">'+
        others.map(o=>nodeButton(o.ctx.nodes.get(o.id),o.i,false,true)).join('')+'</div></details>';
    }
    const files = [...changes.values()].filter(n=>n.kind==='file');
    if (files.length) body += '<section class="ct-group"><h3>클래스 밖의 변경</h3><div class="ct-files">'+files.map(n=>
      '<button type="button" class="ct-file" data-ctx="-1" data-id="'+esc(n.id)+'" aria-pressed="'+(selected?.id===n.id)+'">'+esc(n.label)+'</button>').join('')+'</div></section>';
    if (!body) {
      const canShowAll = scope !== 'all' && contexts.some(c => c.nodes && c.nodes.size > 0);
      map.innerHTML = '<div class="cv-empty-cta">'
        + '<h4>현재 선택된 이력에 클래스 변경이 없습니다</h4>'
        + '<p>선택한 커밋·작업에 바뀐 클래스가 없거나 비-코드 파일만 수정되었습니다. 아래 버튼으로 전체 상속 트리나 프로젝트 클래스 구조로 바로 이동할 수 있습니다.</p>'
        + '<div class="cv-empty-actions">'
        + (canShowAll ? '<button type="button" class="primary" data-empty-all="1">전체 상속 트리 보기</button>' : '')
        + '<button type="button" data-empty-structure="1">전체 클래스 구조 탭 열기</button>'
        + '</div></div>';
    } else {
      map.innerHTML = body;
    }
    fitTrees();
    describe();
  }

  function showDiff(change) {
    return change.files.map(file=>{
      const rows = file.changes;
      const table = rows.length ? '<table class="diff" style="--ln:4ch"><colgroup><col class="c-ln"><col class="c-cd"><col class="c-ln"><col class="c-cd"></colgroup><thead><tr><th colspan="2">변경 전</th><th colspan="2">변경 후</th></tr></thead><tbody>'+
        rows.map((r,i)=>rowHtml(r,i)).join('')+'</tbody></table>' : '<p>'+esc(file.notice || '표시할 변경 줄이 없습니다.')+'</p>';
      return '<section class="cg-diff-file"><h4>'+esc(file.path)+'</h4>'+table+'</section>';
    }).join('');
  }
  function describe() {
    if (!selected) {archive.clear(); detail.hidden=true; detail.replaceChildren(); return;}
    const {id,ctx} = selected, context = contexts[ctx];
    const change = changes.get(id), node = context?.nodes.get(id) || change;
    if (!node) {selected=null; describe(); return;}
    detail.hidden = false;
    const diagram = node.fields || node.methods ? classDiagram(node,context) : '';
    const jumps=ctx>=0 ? '<nav class="ct-jumps">'+(diagram ? '<button type="button" data-jump=".cd-box">구조도</button>' : '')+
      (change ? '<button type="button" data-jump=".cg-diff-file">이번 변경</button>' : '')+
      '<button type="button" data-jump=".class-history-slot">최신 변경 이력</button></nav>' : '';
    detail.innerHTML='<header>'+(trail.length ? '<button type="button" data-back>← 뒤로</button>' : '')+
      '<h3>'+esc(node.label)+'</h3>'+jumps+'<button type="button" data-close>닫기</button></header>'+diagram+
      (change ? showDiff(change) : '<p>이 이력에서는 이 클래스의 변경 줄이 없습니다.</p>')+
      '<div class="class-history-slot"></div>';
    linkDiagram();
    if (ctx >= 0) archive.mount(detail.querySelector('.class-history-slot'),projectId,id);
    else archive.clear();
  }

  // 클래스 구조도: 왼쪽 멤버 변수, 오른쪽 함수. 함수 본문이 쓰는 변수를 선으로 잇고,
  // 변수·함수 타입에 쓰인 다른 클래스는 「→ 클래스」 버튼으로 연다. 연결은 서버가 소스에서 이름으로 찾은 결과다.
  const ACCESS = {public:'+', protected:'#', private:'−'};
  function shortLabel(id, context) {
    const label = context?.nodes.get(id)?.label || id.replace(/^class:/,'');
    return label.replace(/^(?:\w+::)+/,'');
  }
  function sourceButton(item) {
    const line = Number(item.line);
    return item.path && Number.isSafeInteger(line) && line > 0
      ? '<button type="button" class="pv-source" data-path="'+esc(item.path)+'" data-line="'+line+'" data-hash="'+esc(item.sourceHash||'')+
        '" title="'+esc(item.path)+' · '+line+'행">'+line+'행</button>' : '';
  }
  function memberRow(member, attributes, context) {
    const source = sourceButton(member);
    const types = (member.types||[]).filter(id=>context?.nodes.has(id)).map(id=>
      '<button type="button" class="member-type" data-member-type="'+esc(id)+'" title="'+esc(context.nodes.get(id).label)+' 열기">→ '+esc(shortLabel(id,context))+'</button>').join('');
    return '<li '+attributes+'><span class="cd-access" title="'+esc(member.access||'')+'">'+(ACCESS[member.access]||'')+'</span><code>'+
      esc(member.signature||member.name||'')+'</code>'+source+(types ? '<div class="member-types">'+types+'</div>' : '')+'</li>';
  }
  function classDiagram(node, context) {
    const fields = node.fields||[], methods = node.methods||[];
    const links = methods.reduce((n,m)=>n+(m.uses||[]).length,0);
    const kind = node.kind==='struct' ? 'struct' : 'class';
    const where = sourceButton(node);
    return '<section class="cd-box" aria-label="클래스 구조도"><header class="cd-title"><small>'+kind+'</small><b>'+esc(shortLabel(node.id,context))+'</b>'+where+'</header>'+
      '<div class="cd-cols"><svg class="cd-links" aria-hidden="true"></svg>'+
      '<div class="cd-col"><h4>멤버 변수 <span>'+fields.length+'</span></h4>'+(fields.length ? '<ul>'+fields.map(f=>
        memberRow(f,'data-field="'+esc(f.name)+'"',context)).join('')+'</ul>' : '<p>확인된 선언이 없습니다.</p>')+'</div>'+
      '<div class="cd-col"><h4>함수 <span>'+methods.length+'</span></h4>'+(methods.length ? '<ul>'+methods.map((m,i)=>
        memberRow(m,'data-method="'+i+'" data-uses="'+esc((m.uses||[]).join(' '))+'"',context)).join('')+'</ul>' : '<p>확인된 선언이 없습니다.</p>')+'</div></div>'+
      '<p class="cd-hint">선 '+links+'개: 함수 본문(클래스 안 정의와 Class::Func 정의)에서 이 클래스의 멤버 변수 이름을 쓴 곳입니다. '+
      '줄에 마우스를 올리면 그 연결만, 누르면 고정해서 강조합니다. 이름으로 찾으므로 기반 클래스의 변수는 빠지고, 같은 이름의 오버로드와 멤버 이름을 가리는 지역 변수는 구분하지 않습니다.</p></section>';
  }
  let linkObserver = null, pinned = null;
  function linkDiagram() {
    linkObserver?.disconnect(); linkObserver = null; pinned = null;
    const cols = detail.querySelector('.cd-cols');
    if (!cols) return;
    const svgEl = cols.querySelector('.cd-links');
    const paint = () => {
      const base = cols.getBoundingClientRect();
      // 글자 크기 설정이 CSS zoom을 쓰므로 화면 좌표(getBoundingClientRect)를 SVG 내부 좌표로 되돌린다.
      const k = base.width ? cols.offsetWidth / base.width : 1;
      const fields = new Map();
      for (const li of cols.querySelectorAll('[data-field]')) {
        if (!fields.has(li.dataset.field)) fields.set(li.dataset.field,[]);
        fields.get(li.dataset.field).push(li);
      }
      const y = (r) => (r.top - base.top + Math.min(r.height/2, 13 / k)) * k;
      let paths = '';
      for (const li of cols.querySelectorAll('[data-method]')) {
        if (!li.dataset.uses) continue;
        const r = li.getBoundingClientRect(), x2 = (r.left - base.left) * k - 2, y2 = y(r);
        for (const name of li.dataset.uses.split(' ')) for (const f of fields.get(name)||[]) {
          const q = f.getBoundingClientRect(), x1 = (q.right - base.left) * k + 2, y1 = y(q), mid = (x1+x2)/2;
          paths += '<path data-m="'+li.dataset.method+'" data-f="'+esc(name)+'" d="M'+x1+' '+y1+' C'+mid+' '+y1+' '+mid+' '+y2+' '+x2+' '+y2+'"/>';
        }
      }
      svgEl.setAttribute('width', cols.offsetWidth); svgEl.setAttribute('height', cols.offsetHeight);
      svgEl.innerHTML = paths;
      highlight(pinned);
    };
    paint();
    linkObserver = new ResizeObserver(paint); linkObserver.observe(cols);
  }
  function highlight(li) {
    const cols = detail.querySelector('.cd-cols');
    if (!cols) return;
    for (const el of cols.querySelectorAll('.on')) el.classList.remove('on');
    cols.toggleAttribute('data-focus', Boolean(li));
    if (!li) return;
    li.classList.add('on');
    if (li.dataset.method != null) {
      for (const p of cols.querySelectorAll('path[data-m="'+li.dataset.method+'"]')) p.classList.add('on');
      const used = new Set(li.dataset.uses ? li.dataset.uses.split(' ') : []);
      for (const f of cols.querySelectorAll('[data-field]')) if (used.has(f.dataset.field)) f.classList.add('on');
    } else {
      const name = li.dataset.field;
      for (const p of cols.querySelectorAll('path')) if (p.dataset.f===name) p.classList.add('on');
      for (const m of cols.querySelectorAll('[data-method]')) if (m.dataset.uses.split(' ').includes(name)) m.classList.add('on');
    }
  }
  detail.addEventListener('mouseover', ev => {
    const li = ev.target.closest('.cd-cols li');
    if (li) highlight(li);
  });
  detail.addEventListener('mouseout', ev => {
    if (ev.target.closest('.cd-cols') && !ev.relatedTarget?.closest?.('.cd-cols li')) highlight(pinned);
  });
  function locate(focus) {
    const button = [...map.querySelectorAll('[data-id]')].find(b=>b.dataset.id===selected?.id && Number(b.dataset.ctx)===selected.ctx);
    if (button) {
      button.scrollIntoView({block:'nearest',inline:'nearest'});
      if (focus) button.focus({preventScroll:true});
    }
  }
  map.addEventListener('click', ev => {
    const emptyAll = ev.target.closest('[data-empty-all]');
    if (emptyAll) {
      root.querySelector('[data-tree-scope="all"]')?.click();
      return;
    }
    const emptyStruct = ev.target.closest('[data-empty-structure]');
    if (emptyStruct) {
      document.querySelector('#changeViews [data-view="structure"]')?.click();
      return;
    }
    const b = ev.target.closest('[data-id]');
    if (!b) return;
    trail=[]; selected={id:b.dataset.id,ctx:Number(b.dataset.ctx)};
    for (const item of map.querySelectorAll('[data-id]')) item.setAttribute('aria-pressed',String(item.dataset.id===b.dataset.id && item.dataset.ctx===b.dataset.ctx));
    describe(); detail.scrollTop=0;
  });
  detail.addEventListener('click', ev => {
    const b=ev.target.closest('button');
    const row=b ? null : ev.target.closest('.cd-cols li');
    if (row) { pinned = pinned===row ? null : row; highlight(pinned || row); return; }
    if (!b || !selected) return;
    const ctx=contexts[selected.ctx];
    if (b.dataset.jump) {
      detail.querySelector(b.dataset.jump)?.scrollIntoView({block:'start',inline:'nearest'});
    } else if (b.hasAttribute('data-close')) {
      locate(true); selected=null; trail=[]; draw();
    } else if (b.hasAttribute('data-back')) {
      const last=trail.pop();
      if (last) {selected=last.selected; draw(); map.scrollLeft=last.left; map.scrollTop=last.top; detail.scrollTop=last.detail;}
    } else if (b.dataset.memberType && ctx?.nodes.has(b.dataset.memberType)) {
      if (selected.id!==b.dataset.memberType) trail.push({selected,left:map.scrollLeft,top:map.scrollTop,detail:detail.scrollTop});
      selected={id:b.dataset.memberType,ctx:selected.ctx}; draw(); locate(true); detail.scrollTop=0;
    } else if (b.dataset.path && ctx?.source) openSource(ctx.source,b.dataset.path,Number(b.dataset.line),b.dataset.hash);
  });

  function context(data) {
    const nodes = new Map(data.nodes.map(n=>[n.id,n])), parents = new Map();
    const edges = (data.edges || []).filter(e=>nodes.has(e.from) && nodes.has(e.to));
    for (const e of edges) {
      if (e.kind!=='inheritance' || e.from===e.to) continue;
      if (!parents.has(e.from)) parents.set(e.from,new Set());
      parents.get(e.from).add(e.to);
    }
    return {...data, nodes, edges, parents};
  }

  // 같은 기록을 이미 불러오는 중이면 그 요청이 끝날 때까지 기다리게 한다(직후의 reveal이 옛 내용을 보지 않게).
  function load(project, node, revision, archived=false) {
    const which = JSON.stringify([project,node,archived]), next = JSON.stringify([which,revision]);
    if (version===next) return pending || Promise.resolve();
    pending = fetchGraph(project, node, revision, archived, which, next);
    return pending;
  }

  async function fetchGraph(project, node, revision, archived, which, next) {
    if (key!==which) {clear();key=which;}
    root.toggleAttribute('data-saved',archived);
    version=next; projectId=project;
    const seq=++request;
    try {
      const p=new URLSearchParams({project});
      if (archived) {p.set('id',node);p.set('graph','1');} else p.set('node',node);
      const graph=await api((archived?'/api/history-entry?':'/api/class-graph?')+p);
      if (seq!==request) return;
      changes=new Map(graph.nodes.map(n=>[n.id,n]));
      contexts=(graph.contexts || []).map(context);
      const matched=new Set(contexts.flatMap(c=>c.changed));
      const other=graph.nodes.filter(n=>n.kind==='class' && !matched.has(n.id));
      if (other.length) contexts.push(context({basis:'변경 기록에서 확인된 클래스',nodes:other,changed:other.map(n=>n.id),
        edges:graph.edges.filter(e=>e.label==='상속').map(e=>({...e,kind:'inheritance'}))}));
      if (selected && !(contexts[selected.ctx]?.nodes.has(selected.id) || (selected.ctx===-1 && changes.has(selected.id)))) selected=null;
      loaded=which;
      const top=detail.scrollTop; draw(); archiveFiles(); detail.scrollTop=top;
    } catch (err) {
      if (seq!==request) return;
      clear();
      map.innerHTML='<div class="empty error">변경 관계도를 불러오지 못했습니다. '+esc(err.message)+'</div>';
    }
  }
  // 보관 기록의 한 위치를 연다. 한 파일이 여러 클래스 노드로 나뉠 수 있어 모든 후보에서 유일한 행을 찾는다.
  function reveal(project, id, place) {
    if (loaded !== JSON.stringify([project,id,true])) return false;
    const candidates = [];
    for (const node of changes.values()) for (const file of node.files)
      if (!place?.path || file.path === place.path) candidates.push({node,file});
    if (!candidates.length) return false;
    let hit = null, index = -1, ambiguous = false;
    if (place) for (const candidate of candidates) {
      const i = historyDiffIndex(candidate.file.changes || [], place);
      if (i < 0) continue;
      if (hit) { ambiguous = true; break; }
      hit = candidate; index = i;
    }
    if (ambiguous) { hit = null; index = -1; }
    const chosen = hit || candidates.find(c => c.node.kind === 'class') || candidates[0];
    const ctx = chosen.node.kind === 'class' ? contexts.findIndex(c => c.nodes.has(chosen.node.id)) : -1;
    trail = []; selected = {id:chosen.node.id, ctx};
    draw(); locate(false);
    const section = [...detail.querySelectorAll('.cg-diff-file')].find(s => s.querySelector('h4')?.textContent === chosen.file.path);
    const row = hit ? section?.querySelector('tr[data-i="'+index+'"]') : null;
    detail.querySelector('.history-target')?.classList.remove('history-target');
    row?.classList.add('history-target');
    (row || section || detail).scrollIntoView({block:'nearest', inline:'nearest'});
    return true;
  }
  return {load,clear,reveal};
}
