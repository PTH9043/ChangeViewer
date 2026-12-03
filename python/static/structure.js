/* 선언에서 실제로 찾아낸 프로젝트 타입만 멤버 변수와 연결한다. */
function classMemberTargets(node, graph) {
  const targets = new Map();
  if (!graph) return targets;
  const nodes = graph.nodes instanceof Map ? graph.nodes : new Map((graph.nodes || []).map(n => [n.id,n]));
  for (const edge of graph.edges || []) {
    if (edge.from !== node.id || edge.kind !== 'member' || !edge.member) continue;
    const target = nodes.get(edge.to);
    if (!target) continue;
    const declaration = edge.member + '@' + edge.line;
    if (!targets.has(declaration)) targets.set(declaration,[]);
    const group = targets.get(declaration);
    if (!group.some(n => n.id === target.id)) group.push(target);
  }
  return targets;
}

/* 전체 클래스와 실행 객체 상세에서 같은 소스 선언을 보여 준다. */
function classMemberSections(node, esc, memberTargets) {
  function section(title, members, targets) {
    const items = Array.isArray(members) ? members : [];
    const rows = items.map(member => {
      const line = Number(member.line);
      const signature = esc(member.signature || member.name || '');
      const evidence = member.path && Number.isSafeInteger(line) && line > 0
        ? `<button type="button" class="pv-source" data-path="${esc(member.path)}" data-line="${line}" data-hash="${esc(member.sourceHash || '')}" title="${esc(member.path)} · ${line}행">${line}행</button>` : '';
      const links = (targets?.get(member.name + '@' + line) || []).map(target =>
        `<button type="button" class="member-type" data-member-type="${esc(target.id)}" data-member-name="${esc(member.name)}" aria-label="${esc(member.name)}의 타입 ${esc(target.label)} 열기">→ ${esc(target.label)}</button>`).join(' ');
      return `<li><span class="member-access">${esc(member.access || '')}</span><code>${signature}</code>${evidence}${links?'<div class="member-types">'+links+'</div>':''}</li>`;
    });
    return `<section class="class-members"><h4 title="이 클래스의 소스 선언 · 조건부 컴파일 분기 포함">${title} <span>${items.length}</span></h4>${rows.length
      ? `<ul>${rows.join('')}</ul>` : '<p>확인된 선언이 없습니다.</p>'}</section>`;
  }
  return section('멤버 변수',node.fields,memberTargets) + section('함수',node.methods);
}

/* 현재 소스의 선언과 근거 위치를 보여 준다. 이력 노드와 독립적으로 갱신한다. */
function createStructureView(root, api, esc, openLine, archive) {
  const canvas = root.querySelector('.pv-canvas'), detail = root.querySelector('.pv-detail');
  const picker = root.querySelector('.structure-select'), nearby = root.querySelector('.neighbors');
  const searchInput = root.querySelector('.structure-search');
  const treeActions = root.querySelector('.structure-tree-actions');
  const diagramActions = root.querySelector('.structure-diagram-actions');
  const status = root.querySelector('.pv-status');
  const modeButtons = [...root.querySelectorAll('[data-structure-mode]')];
  let mode = location.hash === '#diagram' ? 'diagram' : 'tree';
  let project = '', signature = null, busy = null, selected = '', zoom = 'fit', filterQuery = '';
  let nodes = new Map(), edges = [];
  let trail = [];
  const byLabel = (a,b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id);

  function symPrefixBadge(label) {
    const short = String(label || '').split('::').pop() || '';
    const ch = short[0];
    if (ch === 'U' || ch === 'F' || ch === 'I' || ch === 'E') {
      return `<span class="sym-kind sym-kind-${ch}" aria-hidden="true">${ch}</span>`;
    }
    return '<span class="sym-kind sym-kind-C" aria-hidden="true">C</span>';
  }

  function clear() {
    archive.clear();
    project = ''; signature = null; busy = null; selected = ''; zoom = 'fit'; filterQuery = '';
    if (searchInput) searchInput.value = '';
    nodes.clear(); edges = []; collapsed.clear(); trail = [];
    picker.innerHTML = '<option value="">전체 클래스</option>';
    nearby.checked = false; nearby.disabled = true; detail.hidden = true;
    status.textContent = ''; detail.replaceChildren();
    canvas.innerHTML = '<div class="empty">클래스 구조를 불러오는 중…</div>';
  }

  let collapsed = new Set(), scaleFactor = 1;
  const classButton = (id) => [...canvas.querySelectorAll('button[data-class]:not([data-reference])')].find(b => b.dataset.class === id);

  function syncModeControls() {
    for (const button of modeButtons) button.setAttribute('aria-pressed',String(button.dataset.structureMode===mode));
    if (treeActions) treeActions.hidden = mode !== 'tree';
    if (diagramActions) diagramActions.hidden = mode !== 'diagram';
  }
  syncModeControls();

  function setMode(next) {
    if (next === mode) return;
    mode=next; zoom='width';
    syncModeControls();
    if (!nodes.size) return;
    render();
    if (selected) reveal(selected,false);
    else { canvas.scrollTop=0; canvas.scrollLeft=0; }
  }

  function reveal(id, focus) {
    const button = classButton(id);
    if (!button) return;
    for (let parent = button.parentElement; parent && parent !== canvas; parent = parent.parentElement) {
      if (!parent.matches('ul[data-branch]') || !parent.hidden) continue;
      collapsed.delete(parent.dataset.branch);
      parent.hidden = false;
      parent.previousElementSibling.querySelector('.branch-toggle').setAttribute('aria-expanded','true');
    }
    button.scrollIntoView({block:'nearest',inline:'nearest'});
    if (focus) button.focus({preventScroll:true});
  }

  const zoomLevel = root.querySelector('.zoom-level');
  function scale() {
    const drawing = canvas.querySelector('.structure-forest,.uml-diagram');
    if (!drawing || !canvas.clientWidth) return;
    if (zoom === 'fit') {
      drawing.style.zoom = '1';
      // 너비 맞춤에서도 글자가 지나치게 작아지면 가로 스크롤을 사용한다.
      scaleFactor = Math.max(.75, Math.min(1, canvas.clientWidth / Math.max(1, drawing.scrollWidth)));
    } else scaleFactor = typeof zoom === 'number' ? zoom : 1;
    drawing.style.zoom = String(scaleFactor);
    zoomLevel.textContent = Math.round(scaleFactor * 100) + '%';
  }

  function render() {
    const related = new Set([selected]);
    const bases = edges.filter(e => e.kind === 'inheritance');
    for (const edge of bases) {
      if (edge.from === selected || edge.to === selected) { related.add(edge.from); related.add(edge.to); }
    }
    const q = filterQuery.toLowerCase();
    const list = [...nodes.values()].filter(n => (!nearby.checked || related.has(n.id)) && (!q || n.label.toLowerCase().includes(q) || (n.path || '').toLowerCase().includes(q))).sort(byLabel);
    if (!list.length) {
      canvas.innerHTML='<div class="empty">Core·Server 소스에서 클래스 선언을 찾지 못했습니다.</div>';
      return;
    }
    if (mode === 'diagram') {
      const links = nearby.checked ? bases.filter(e=>related.has(e.from) && related.has(e.to)) : bases;
      renderClassDiagram(canvas,{nodes:list,edges:links,selected});
      scale();
      return;
    }
    const children = new Map(list.map(n => [n.id,new Set()]));
    const derived = new Set();
    for (const edge of bases) {
      if (!children.has(edge.from) || !children.has(edge.to)) continue;
      children.get(edge.to).add(edge.from);
      derived.add(edge.from);
    }
    const visited = new Set();
    function branch(node) {
      const id = esc(node.id), title = esc(node.label), isReference = visited.has(node.id);
      visited.add(node.id);
      const descendants = isReference ? [] : [...children.get(node.id)].map(id => nodes.get(id)).sort(byLabel);
      const closed = collapsed.has(node.id);
      const toggle = descendants.length
        ? `<button type="button" class="branch-toggle" data-toggle="${id}" aria-label="${title} 하위 클래스" aria-expanded="${!closed}"></button>`
        : '<span class="branch-space" aria-hidden="true"></span>';
      const reference = isReference ? '<span class="tree-reference" title="다른 상속 가지에도 표시된 클래스">↗</span>' : '';
      const module = node.group && !node.label.split('::').slice(0,-1).includes(node.group)
        ? `<span class="tree-group">${esc(node.group)}</span>` : '';
      const subCount = descendants.length ? `<span class="sym-subcount">+${descendants.length}</span>` : '';
      const row = `<div class="tree-row">${toggle}<button type="button" class="tree-class" aria-pressed="${node.id===selected}" aria-label="${title}" title="${title} · ${esc(node.path)}:${node.line}" data-class="${id}" ${isReference?'data-reference':''}>${symPrefixBadge(node.label)}<code>${title}</code>${subCount}${module}${reference}</button></div>`;
      const nest = descendants.length ? `<ul class="tree-branches" data-branch="${id}" ${closed?'hidden':''}>${descendants.map(branch).join('')}</ul>` : '';
      return `<li>${row}${nest}</li>`;
    }
    // 여러 기반이 있는 클래스는 가장 큰 계층에서 펼치고 다른 가지에는 이동 가능한 참조를 둔다.
    function descendantCount(id) {
      const seen = new Set([id]), queue = [id];
      for (let i=0; i<queue.length; i++) {
        for (const child of children.get(queue[i])) {
          if (!seen.has(child)) { seen.add(child); queue.push(child); }
        }
      }
      return seen.size - 1;
    }
    const roots = list.filter(n => !derived.has(n.id) && children.get(n.id).size)
      .map(node=>({node,count:descendantCount(node.id)}))
      .sort((a,b)=>b.count-a.count || byLabel(a.node,b.node));
    const groups = roots.map(root=>branch(root.node));
    // 다중 상속의 중복 경로는 참조 행으로 남기고 비정상적인 순환도 한 번만 펼친다.
    for (const n of list) if (!visited.has(n.id) && children.get(n.id).size) groups.push(branch(n));
    const independent = list.filter(n => !visited.has(n.id)).map(branch);
    const aside = independent.length ? `<section><h4>상속 연결이 없는 클래스 · ${independent.length}</h4><ul class="standalone-classes">${independent.join('')}</ul></section>` : '';
    canvas.innerHTML = `<div class="structure-forest">${groups.length ? '<ul class="tree-roots">'+groups.join('')+'</ul>' : ''}${aside}</div>`;
    scale();
  }

  function toggleBranch(button, expand) {
    const branchId = button.dataset.toggle;
    const opened = expand ?? button.getAttribute('aria-expanded') !== 'true';
    if (opened) collapsed.delete(branchId); else collapsed.add(branchId);
    button.setAttribute('aria-expanded',String(opened));
    button.parentElement.nextElementSibling.hidden = !opened;
    if (zoom === 'fit') scale();
  }

  function sourceButton(ref) {
    return `<button type="button" class="pv-source" data-path="${esc(ref.path)}" data-line="${ref.line}" data-hash="${esc(ref.sourceHash || '')}">${esc(ref.path)} · ${ref.line}행</button>`;
  }
  function describe() {
    const node = nodes.get(selected);
    detail.hidden = !node && !trail.length;
    if (!node) {
      archive.clear();
      if (trail.length) detail.innerHTML='<p>선택한 클래스 선언이 현재 소스에서 사라졌습니다.</p><button type="button" data-action="back">← 뒤로</button>';
      else detail.replaceChildren();
      return;
    }
    const rows = edges.filter(e => e.kind === 'inheritance' ? e.from===selected || e.to===selected : e.to===selected).map(e => {
      const out=e.from===selected, other=nodes.get(out?e.to:e.from);
      const relation=e.kind==='inheritance'?(out?'부모 클래스':'파생 클래스'):(out?'참조하는 멤버':'이 클래스를 참조하는 멤버');
      return `<div class="pv-relation"><span>${relation}</span><button type="button" data-class="${esc(other.id)}">${esc(other.label)}</button>${e.member?`<code>${esc(e.member)}</code>`:''}${sourceButton(e)}</div>`;
    });
    const memberTargets = classMemberTargets(node,{nodes,edges});
    const back = trail.length ? '<button type="button" class="structure-back" data-action="back">← 뒤로</button>' : '';
    detail.innerHTML=`<header>${back}<h3>${esc(node.label)}</h3><button type="button" data-action="close">상세 닫기</button></header><div class="pv-relation">선언 ${sourceButton(node)}</div><div class="class-history-slot"></div>${classMemberSections(node, esc, memberTargets)}${rows.length ? '<h4>연결 근거 · '+rows.length+'건</h4>'+rows.join('') : ''}`;
    archive.mount(detail.querySelector('.class-history-slot'),project,node.id);
  }
  function selectId(id, {returnTo} = {}) {
    if (!nodes.has(id)) return false;
    trail = typeof returnTo === 'function' ? [{returnTo}] : [];
    select(id,true);
    return true;
  }

  function follow(id, from) {
    if (!nodes.has(id)) return;
    if (id !== selected && selected) {
      trail.push({id:selected, mode, collapsed:new Set(collapsed), near:nearby.checked, zoom,
        top:canvas.scrollTop, left:canvas.scrollLeft, detailTop:detail.scrollTop,
        member:from.dataset.memberName, target:id});
    }
    select(id,true);
  }

  function goBack() {
    while (trail.length) {
      const last = trail.pop();
      if (last.returnTo) { last.returnTo(); return; }
      if (!nodes.has(last.id)) continue;
      collapsed = new Set([...last.collapsed].filter(id=>nodes.has(id)));
      nearby.checked=last.near; zoom=last.zoom;
      select(last.id, false, false);
      if (last.mode === mode) { canvas.scrollLeft=last.left; canvas.scrollTop=last.top; }
      else reveal(selected,false);
      detail.scrollTop=last.detailTop;
      const origin = [...detail.querySelectorAll('[data-member-type],[data-class]')].find(b =>
        last.member ? b.dataset.memberType===last.target && b.dataset.memberName===last.member : b.dataset.class===last.target);
      (origin || classButton(selected))?.focus({preventScroll:true});
      return;
    }
    select(selected);
  }
  function select(id, focus=false, scrollToSelection=true) {
    selected = nodes.has(id) ? id : '';
    picker.value = selected;
    nearby.disabled = !selected;
    if (!selected) nearby.checked = false;
    describe(); render(); detail.scrollTop = 0;
    if (selected && scrollToSelection) reveal(selected, focus);
  }
  root.addEventListener('click', ev => {
    const switcher = ev.target.closest('[data-structure-mode]');
    if (switcher) {
      setMode(switcher.dataset.structureMode);
      history.replaceState(history.state,'',mode==='diagram'?'#diagram':'#structure');
      return;
    }
    const b = ev.target.closest('[data-class],[data-path],[data-action],[data-toggle],[data-member-type]');
    if (!b) return;
    if (b.dataset.toggle) return toggleBranch(b);
    if (b.dataset.memberType) return follow(b.dataset.memberType,b);
    if (b.dataset.class) {
      if (detail.contains(b)) return follow(b.dataset.class,b);
      if (selected !== b.dataset.class) trail=[];
      return select(b.dataset.class,true);
    }
    if (b.dataset.path) return openLine(b.dataset.path,Number(b.dataset.line),b.dataset.hash);
    if (b.dataset.action === 'back') return goBack();
    if (b.dataset.action === 'close') { trail=[]; select(''); picker.focus({preventScroll:true}); return; }
    if (b.dataset.action === 'expand-all') { collapsed.clear(); render(); return; }
    if (b.dataset.action === 'collapse-all') {
      collapsed = new Set([...nodes.keys()]);
      render();
      return;
    }
    if (b.dataset.action === 'wide') { toggleWideDiagram(); return; }
    if (b.dataset.action === 'in' || b.dataset.action === 'out') return panzoom.zoomAt(b.dataset.action === 'in' ? 1.25 : .8);
    zoom = b.dataset.action === 'fit' ? 'fit' : 1;
    scale();
  });
  canvas.addEventListener('keydown', ev => {
    const button = ev.target.closest('.tree-class');
    if (!button || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const all = [...canvas.querySelectorAll('.tree-class')].filter(b => !b.closest('[hidden]'));
    const index = all.indexOf(button), row = button.parentElement;
    const toggle = row.querySelector('.branch-toggle');
    let next;
    if (ev.key === 'ArrowDown') next = all[index+1];
    else if (ev.key === 'ArrowUp') next = all[index-1];
    else if (ev.key === 'Home') next = all[0];
    else if (ev.key === 'End') next = all.at(-1);
    else if (ev.key === 'ArrowRight' && toggle) {
      if (toggle.getAttribute('aria-expanded') === 'false') toggleBranch(toggle,true);
      else next = row.nextElementSibling.querySelector('.tree-class');
    } else if (ev.key === 'ArrowLeft') {
      if (toggle?.getAttribute('aria-expanded') === 'true') toggleBranch(toggle,false);
      else next = row.closest('.tree-branches')?.previousElementSibling.querySelector('.tree-class');
    } else return;
    ev.preventDefault();
    if (next) next.focus();
  });
  picker.addEventListener('change',()=>{trail=[];select(picker.value);});
  if (searchInput) searchInput.addEventListener('input', () => { filterQuery = searchInput.value.trim(); render(); });
  nearby.addEventListener('change',()=>{zoom='fit';render();});
  new ResizeObserver(scale).observe(canvas);
  const panzoom = attachPanZoom(canvas, {zoomBy(factor) {
    const next = Math.max(.3, Math.min(3, scaleFactor * factor));
    if (next === scaleFactor || !canvas.querySelector('.structure-forest,.uml-diagram')) return false;
    zoom = next; scale();
  }});
  async function load(id) {
    if(project!==id){clear();project=id;}
    if(busy)return busy.done;
    const job={};busy=job;
    let finish;
    job.done=new Promise(resolve=>{finish=resolve;});
    try{
      const params = new URLSearchParams({project:id});
      if (signature) params.set('since',signature);
      const graph=await api('/api/structure?'+params);
      if(busy!==job)return;
      if(graph.signature!==signature || signature==null){
        signature=graph.signature;
        nodes=new Map(graph.nodes.map(n=>[n.id,n]));
        edges=graph.edges.filter(e=>nodes.has(e.from)&&nodes.has(e.to));
        const options=[...nodes.values()].sort(byLabel);
        picker.innerHTML='<option value="">전체 클래스</option>'+options.map((n,i)=>{
          const duplicate=n.label===options[i-1]?.label || n.label===options[i+1]?.label;
          return `<option value="${esc(n.id)}">${esc(n.label)}${duplicate?' · '+esc(n.path)+':'+n.line:''}</option>`;
        }).join('');
        let scroll = [canvas.scrollLeft, canvas.scrollTop, detail.scrollTop];
        const focused = canvas.contains(document.activeElement) ? document.activeElement.closest('[data-class],[data-toggle]') : null;
        const focusId = focused?.dataset.class || focused?.dataset.toggle;
        trail=trail.filter(item=>item.returnTo || nodes.has(item.id));
        if (selected && !nodes.has(selected)) {
          selected='';
          // 현재 선언이 사라진 경우 남아 있는 출발 클래스를 열어 탐색을 이어간다.
          if (trail.length && !trail.at(-1).returnTo) {
            const prior=trail.pop(); selected=prior.id; collapsed=prior.collapsed; zoom=prior.zoom; nearby.checked=prior.near;
            scroll=[prior.left,prior.top,prior.detailTop];
          }
        }
        picker.value=selected; nearby.disabled=!selected;
        if (!selected) nearby.checked=false;
        for (const id of collapsed) if (!nodes.has(id)) collapsed.delete(id);
        describe(); render();
        if (focusId) {
          const replacement = focused.dataset.toggle
            ? [...canvas.querySelectorAll('.branch-toggle')].find(b=>b.dataset.toggle===focusId) : classButton(focusId);
          replacement?.focus({preventScroll:true});
        }
        canvas.scrollLeft=scroll[0]; canvas.scrollTop=scroll[1]; detail.scrollTop=scroll[2];
      }
      status.textContent=`클래스·구조체 ${nodes.size}개 · 상속 ${edges.filter(e=>e.kind==='inheritance').length}건`;
    }catch(e){if(busy===job){status.textContent='구조를 갱신하지 못했습니다. '+e.message; if(signature==null)canvas.innerHTML='<div class="empty">현재 소스를 읽을 수 없습니다.</div>';}}
    finally{if(busy===job)busy=null;finish();}
  }
  return {clear,load,selectId,setMode};
}
