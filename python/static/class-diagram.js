/* 상속 관계마다 파생 → 기반 화살표 하나를 그린다. 선택과 소스 이동은 구조 보기에서 처리한다. */
const renderClassDiagram = (() => {
  let drawingId = 0;
  const NS = 'http://www.w3.org/2000/svg';
  const html = (tag, css, text) => {
    const el = document.createElement(tag);
    if (css) el.className = css;
    if (text != null) el.textContent = text;
    return el;
  };
  function svg(tag, attributes) {
    const el = document.createElementNS(NS, tag);
    Object.entries(attributes).forEach(([key,value]) => el.setAttribute(key,value));
    return el;
  }
  const byName = (a,b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id);

  function names(node) {
    const label=node.label;
    let depth=0, split=-1;
    for (let i=0;i<label.length;i++) {
      const c=label[i];
      if (c==='<' || c==='(') depth++;
      else if (c==='>' || c===')') depth=Math.max(0,depth-1);
      else if (!depth && c===':' && label[i+1]===':') { split=i++; }
    }
    return split<0 ? {name:label,group:node.group || ''} : {name:label.slice(split+2),group:label.slice(0,split)};
  }

  function card(node, selected, isolated) {
    const {name,group} = names(node);
    const button = html('button','uml-card');
    button.type = 'button';
    button.dataset.class = node.id;
    button.dataset.module = node.group || '';
    button.setAttribute('aria-pressed',String(node.id === selected));
    button.setAttribute('aria-label',node.label);
    button.title = node.label + (node.path ? ' · '+node.path+(node.line ? ':'+node.line : '') : '');
    const meta = html('span','uml-meta');
    meta.append(html('span','uml-kind',node.kind || 'class'));
    if (group && !isolated) meta.append(html('span','uml-namespace',group));
    button.append(meta,html('strong','uml-name',name));
    return button;
  }

  function components(nodes, edges) {
    const neighbors = new Map(nodes.map(n => [n.id,new Set()]));
    for (const edge of edges) {
      neighbors.get(edge.from).add(edge.to);
      neighbors.get(edge.to).add(edge.from);
    }
    const visited = new Set(), trees = [], alone = [];
    for (const node of nodes) {
      if (visited.has(node.id)) continue;
      if (!neighbors.get(node.id).size) { alone.push(node); continue; }
      const ids = [node.id];
      visited.add(node.id);
      for (let i=0; i<ids.length; i++) {
        for (const next of neighbors.get(ids[i])) if (!visited.has(next)) {
          visited.add(next); ids.push(next);
        }
      }
      trees.push(ids);
    }
    return {trees:trees.sort((a,b)=>b.length-a.length),alone};
  }

  function columns(list, links) {
    const bases = new Map(list.map(n=>[n.id,[]])), children = new Map(list.map(n=>[n.id,[]]));
    for (const {from,to} of links) {
      bases.get(from).push(to);
      children.get(to).push(from);
    }
    const ranks = new Map(), pending = new Set(list.map(n=>n.id));
    // 잘못된 순환 선언도 끝까지 배치한다. 거슬러 가는 선은 상자 바깥 통로에 둔다.
    while (pending.size) {
      let ready = [...pending].filter(id => bases.get(id).every(p=>!pending.has(p)));
      if (!ready.length) ready = [pending.values().next().value];
      for (const id of ready) {
        const applied = bases.get(id).map(p=>ranks.get(p)).filter(v=>v !== undefined);
        ranks.set(id,applied.length ? Math.max(...applied)+1 : 0);
        pending.delete(id);
      }
    }
    // 다중 상속의 작은 독립 기반은 첫 파생 바로 앞 열에 놓아 긴 선을 줄인다.
    for (const n of list) if (!bases.get(n.id).length && children.get(n.id).length) {
      ranks.set(n.id,Math.max(0,Math.min(...children.get(n.id).map(id=>ranks.get(id)))-1));
    }
    const layers = Array.from({length:Math.max(...ranks.values())+1},()=>[]);
    for (const n of list) layers[ranks.get(n.id)].push(n);
    // 양방향으로 이웃의 행 순서를 반영한다. 같은 위치의 후보는 원래 순서를 유지한다.
    const order = new Map();
    function record(layer) { layer.forEach((n,i)=>order.set(n.id,(i+.5)/layer.length)); }
    layers.forEach(record);
    for (let pass=0;pass<4;pass++) {
      const forward = !(pass%2), adjacent = forward ? bases : children;
      for (const layer of forward ? layers : [...layers].reverse()) {
        const score = new Map(layer.map(n=>{
          const positions = adjacent.get(n.id).map(id=>order.get(id));
          return [n.id,positions.length ? positions.reduce((a,b)=>a+b,0)/positions.length : order.get(n.id)];
        }));
        layer.sort((a,b)=>score.get(a.id)-score.get(b.id));
        record(layer);
      }
    }
    return {ranks,layers,bases,children};
  }

  function markers(index) {
    const defs = svg('defs',{});
    for (const style of ['normal','active']) {
      const marker = svg('marker',{id:'uml-tip-'+index+'-'+style, viewBox:'0 0 12 12',
        markerWidth:12,markerHeight:12,refX:11,refY:6,orient:'auto',markerUnits:'userSpaceOnUse'});
      marker.append(svg('path',{d:'M1 1 L11 6 L1 11 Z',class:'uml-tip '+style}));
      defs.append(marker);
    }
    return defs;
  }

  function draw(stage, list, links, selected) {
    const {ranks,layers,bases,children} = columns(list,links);
    const buttons = new Map();
    for (const layer of layers) for (const node of layer) {
      const button=card(node,selected,false), {name,group}=names(node);
      const width=Math.min(212,Math.max(132,Math.ceil(Math.max(name.length*7.8,group.length*6.1+30)+22)));
      button.style.width=width+'px';
      stage.append(button); buttons.set(node.id,button);
    }
    const gapLists = layers.map(()=>[]), detours = [];
    for (const edge of links) {
      const a=ranks.get(edge.from), b=ranks.get(edge.to);
      if (a===b+1) gapLists[b].push(edge); else detours.push(edge);
    }
    const margin=14, rowGap=10, header=margin+detours.length*10;
    const cap = layer => Math.max(0,...layer.map(n=>buttons.get(n.id).offsetWidth));
    const heights=layers.map(layer=>layer.reduce((sum,n)=>sum+buttons.get(n.id).offsetHeight+rowGap,0)-rowGap);
    const maxHeight=Math.max(...heights);
    // 가장 긴 열을 기준으로 옆 열의 부모 및 자식을 같은 높이에 정렬한다.
    const topById=new Map(), anchor=heights.indexOf(maxHeight);
    function align(rank,neighbors) {
      const layer=layers[rank];
      let next=header;
      for (const node of layer) {
        const h=buttons.get(node.id).offsetHeight;
        const peers=(neighbors?.get(node.id) || []).filter(id=>topById.has(id));
        const target=peers.length ? peers.reduce((sum,id)=>sum+topById.get(id)+buttons.get(id).offsetHeight/2,0)/peers.length-h/2 : next;
        const top=Math.round(Math.max(next,target));
        topById.set(node.id,top); next=top+h+rowGap;
      }
      let bottom=header+maxHeight;
      for (const node of [...layer].reverse()) {
        const top=Math.min(topById.get(node.id),bottom-buttons.get(node.id).offsetHeight);
        topById.set(node.id,top); bottom=top-rowGap;
      }
    }
    align(anchor);
    for (let i=anchor-1;i>=0;i--) align(i,children);
    for (let i=anchor+1;i<layers.length;i++) align(i,bases);
    const positions=new Map(), gaps=[];
    let left=margin;
    layers.forEach((layer,rank)=>{
      const width=cap(layer);
      for (const node of layer) {
        const b=buttons.get(node.id), h=b.offsetHeight, top=topById.get(node.id);
        positions.set(node.id,{left,top,right:left+b.offsetWidth,height:h});
        b.style.left=left+'px'; b.style.top=top+'px';
      }
      const targets=[...new Set(gapLists[rank].map(e=>e.to))];
      gaps[rank]={left:left+width,targets};
      left+=width+(rank===layers.length-1 ? margin : Math.max(46,24+targets.length*8));
    });
    const width=left, height=header+maxHeight+margin;
    stage.style.width=width+'px'; stage.style.height=height+'px';
    const index=++drawingId;
    const ink=svg('svg',{viewBox:'0 0 '+width+' '+height,width,height,'aria-hidden':'true',class:'uml-wires'});
    ink.append(markers(index));
    const detourIndex = new Map(detours.map((e,i)=>[e,i]));
    for (const edge of links) {
      const a=positions.get(edge.from), b=positions.get(edge.to);
      const ar=ranks.get(edge.from), br=ranks.get(edge.to);
      const outgoing=bases.get(edge.from);
      const y1=a.top+a.height*(outgoing.indexOf(edge.to)+1)/(outgoing.length+1);
      const y2=b.top+b.height/2;
      let path;
      if (ar===br+1) {
        const gap=gaps[br];
        if (gap.targets.length===1) {
          const x=gap.left+15;
          path='M'+a.left+' '+y1+' H'+x+' V'+y2+' H'+b.right;
        } else {
          // 서로 다른 기반을 향하는 선은 별도 곡선으로 그려 교차점이 공통 분기처럼 보이지 않게 한다.
          const x=gap.left+10, mid=(a.left+x)/2;
          path='M'+a.left+' '+y1+' C'+mid+' '+y1+' '+mid+' '+y2+' '+x+' '+y2+' H'+b.right;
        }
      } else {
        const outer=8+detourIndex.get(edge)*10;
        const forward=ar>br;
        const x1=forward?a.left:a.right, x2=forward?b.right:b.left;
        const lane1=forward?a.left-8:gaps[ar].left+8;
        const lane2=forward?gaps[br].left+8:b.left-8;
        path='M'+x1+' '+y1+' H'+lane1+' V'+outer+' H'+lane2+' V'+y2+' H'+x2;
      }
      const active=selected===edge.from || selected===edge.to;
      const wire=svg('path',{d:path,class:'uml-wire'+(active?' active':''),'data-diagram-edge':'',
        'data-from':edge.from,'data-to':edge.to,'marker-end':'url(#uml-tip-'+index+'-'+(active?'active':'normal')+')'});
      ink.append(wire);
    }
    stage.prepend(ink);
    // 각 클래스 버튼에서 스크린 리더로도 기반과 파생을 구분할 수 있다.
    const namesById = new Map(list.map(n=>[n.id,n.label]));
    for (const node of list) {
      const labels = ids=>ids.map(id=>namesById.get(id)).join(', ');
      const notes=[];
      if (bases.get(node.id).length) notes.push('기반 클래스 '+labels(bases.get(node.id)));
      if (children.get(node.id).length) notes.push('파생 클래스 '+labels(children.get(node.id)));
      buttons.get(node.id).setAttribute('aria-description',notes.join('. '));
    }
    return width;
  }

  return function renderClassDiagram(host, {nodes,edges,selected}) {
    const diagram=html('div','uml-diagram');
    host.replaceChildren(diagram);
    const list=[...nodes].sort(byName);
    if (!list.length) { diagram.append(html('p','empty','표시할 클래스가 없습니다.')); return; }
    const byId=new Map(list.map(n=>[n.id,n])), seen=new Set();
    const links=edges.filter(e=>{
      if (e.kind!=='inheritance' || !byId.has(e.from) || !byId.has(e.to)) return false;
      const pair=JSON.stringify([e.from,e.to]);
      if (seen.has(pair)) return false;
      seen.add(pair); return true;
    });
    const {trees,alone}=components(list,links);
    // 숨긴 탭에서 미리 만들 때도 브라우저의 실제 글꼴·줄바꿈으로 상자 크기를 잰다.
    const detached=!diagram.getClientRects().length;
    if (detached) { diagram.classList.add('uml-measuring'); document.body.append(diagram); }
    try {
      let maxWidth=0;
      for (const ids of trees) {
        const members=new Set(ids), stage=html('div','uml-stage');
        diagram.append(stage);
        maxWidth=Math.max(maxWidth,draw(stage,ids.map(id=>byId.get(id)).sort(byName),
          links.filter(e=>members.has(e.from)),selected));
      }
      if (alone.length) {
        const section=html('section','uml-isolated');
        section.style.setProperty('--uml-group-width',Math.max(420,Math.min(900,maxWidth || 720))+'px');
        section.append(html('h3','','상속 연결이 없는 클래스 · '+alone.length));
        const groups=new Map();
        for (const n of alone) {
          const {group}=names(n), key=group || '전역';
          if (!groups.has(key)) groups.set(key,[]);
          groups.get(key).push(n);
        }
        for (const [group,items] of [...groups].sort(([a],[b])=>a.localeCompare(b))) {
          const row=html('div','uml-isolated-group'), grid=html('div','uml-isolated-grid');
          row.append(html('h4','',group),grid);
          for (const n of items) grid.append(card(n,selected,true));
          section.append(row);
        }
        diagram.append(section);
      }
    } finally {
      if (detached) { diagram.classList.remove('uml-measuring'); host.append(diagram); }
    }
  };
})();
