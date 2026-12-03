'use strict';

/* ChangeViewer 런타임 계측 데이터 모델.
   순수 변환 함수(계층 콜트리, 객체 라이프라인, 복합 노드 그래프, AI 내보내기)를 제공하며 DOM에 의존하지 않는다. */
(function (global) {
  const INSTANCE_PALETTE = [
    '#38BDF8', // Sky
    '#A78BFA', // Violet
    '#34D399', // Emerald
    '#FBBF24', // Amber
    '#FB7185', // Rose
    '#2DD4BF', // Teal
    '#60A5FA', // Blue
    '#F472B6', // Pink
    '#A3E635', // Lime
    '#FB923C', // Orange
    '#818CF8', // Indigo
    '#22D3EE', // Cyan
  ];

  const TEARDOWN_RE = /^(Stop|RequestStop|Clear|Release|Join|Close|Shutdown|Disconnect|Cancel|Remove|End|Flush|Drain)/i;
  const CONSTRUCT_RE = /^(Initialize|Init$|Init[A-Z_]|Create[A-Z_]|Setup|Register|Start$)/;
  const ENTRY_RE = /^(main|RunWorker|RunInputWorker|RegisterFunc|ThreadEntry)$/;

  function hashString(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function instanceColor(key) {
    if (!key) return '#94A3B8';
    if (String(key).startsWith('static:')) return '#94A3B8';
    const num = Number(String(key).replace(/^#/, ''));
    if (Number.isInteger(num) && num > 0) {
      return INSTANCE_PALETTE[(num - 1) % INSTANCE_PALETTE.length];
    }
    return INSTANCE_PALETTE[hashString(key) % INSTANCE_PALETTE.length];
  }

  function normalizeObjId(raw) {
    const s = raw == null ? '' : String(raw).trim();
    return s && s !== '0' ? s : null;
  }

  function splitMethod(e) {
    const rawType = String(e.type || '').trim();
    const rawMethod = String(e.method || '').trim();
    if (!rawMethod) {
      return {
        className: rawType || (e.kind === 'end' ? 'ServerApp' : 'Unknown'),
        methodName: e.kind === 'end' ? 'End' : (rawType || 'unknown'),
      };
    }
    const idx = rawMethod.lastIndexOf('::');
    if (idx >= 0) {
      return {
        className: rawType || rawMethod.slice(0, idx) || 'Global',
        methodName: rawMethod.slice(idx + 2) || rawMethod,
      };
    }
    return {
      className: rawType || 'Global',
      methodName: rawMethod,
    };
  }

  function fullMethod(e) {
    const { className, methodName } = splitMethod(e);
    return className && className !== methodName ? `${className}::${methodName}` : methodName;
  }

  function classifyLifecycle(e) {
    if (!e) return 'normal';
    const { className, methodName } = splitMethod(e);
    if (e.kind === 'destroy' || methodName.startsWith('~')) return 'destruct';
    if (e.kind === 'end') return 'teardown';
    if (e.kind === 'create' || (className && methodName === className)) return 'construct';
    if (!normalizeObjId(e.objectId) && (e.parentSeq === 0 || ENTRY_RE.test(methodName))) return 'entry';
    if (TEARDOWN_RE.test(methodName)) return 'teardown';
    if (CONSTRUCT_RE.test(methodName)) return 'construct';
    return 'normal';
  }

  function participantKey(e) {
    const id = normalizeObjId(e.objectId);
    if (id) return id;
    const { className } = splitMethod(e);
    return 'static:' + (className || 'ServerApp');
  }

  const BASE_CLASS_PRIORITY = new Set([
    'UCoreBase', 'UObject', 'UActor', 'UPawn', 'UCharacter', 'URoom', 'USession', 'UListener',
  ]);

  function resolveClassName(objEvents, created) {
    if (created && created.type && !BASE_CLASS_PRIORITY.has(created.type)) return created.type;
    // 파생 클래스 소멸자(~UServerSession)나 메서드가 기반 클래스(~USession)보다 먼저 호출되므로
    // 기반 클래스 집합에 없는 가장 구체적인 파생 타입을 최우선으로 고정한다(mostDerivedClass).
    const types = [];
    for (const e of objEvents) {
      const t = String(e.type || '').trim();
      if (t) types.push(t);
      const { methodName } = splitMethod(e);
      if (methodName.startsWith('~') && methodName.length > 1) {
        types.push(methodName.slice(1));
      }
    }
    const derived = types.find((t) => !BASE_CLASS_PRIORITY.has(t));
    if (derived) return derived;
    if (created && created.type) return created.type;
    return types[0] || '객체';
  }

  function buildCallHierarchy(rawEvents, rawParents, rawLogMarkers) {
    const sortedEvents = [...(rawEvents || [])].sort((a, b) => a.seq - b.seq);
    const sortedParents = [...(rawParents || [])].sort((a, b) => a.seq - b.seq);
    const windowSeqs = new Set(sortedEvents.map((e) => e.seq));

    const bySeq = new Map();
    for (const p of sortedParents) bySeq.set(p.seq, p);
    for (const e of sortedEvents) bySeq.set(e.seq, e);

    // 로그를 traceSeq / objectId별로 인덱싱한다.
    const logsByTraceSeq = new Map();
    const logsByObjId = new Map();
    for (const log of rawLogMarkers || []) {
      const tseq = Number(log.traceSeq || 0);
      if (tseq > 0) {
        if (!logsByTraceSeq.has(tseq)) logsByTraceSeq.set(tseq, []);
        logsByTraceSeq.get(tseq).push(log);
      }
      const oid = normalizeObjId(log.objectId);
      if (oid) {
        if (!logsByObjId.has(oid)) logsByObjId.set(oid, []);
        logsByObjId.get(oid).push(log);
      }
    }

    // 1. 객체 인스턴스 레지스트리 구성 (구간 내 등장 객체 + 컨텍스트 부모 객체)
    const objRaw = new Map();
    function touchParticipant(e, inWindow) {
      const key = participantKey(e);
      const id = normalizeObjId(e.objectId);
      let rec = objRaw.get(key);
      if (!rec) {
        rec = {
          key,
          instanceId: id,
          isStatic: !id,
          created: null,
          destroyed: null,
          events: [],
          windowEvents: [],
          methods: new Set(),
          firstSeq: e.seq,
          lastSeq: e.seq,
        };
        objRaw.set(key, rec);
      }
      rec.events.push(e);
      if (inWindow) rec.windowEvents.push(e);
      if (e.kind === 'create') rec.created = e;
      if (e.kind === 'destroy') rec.destroyed = e;
      const { methodName } = splitMethod(e);
      if (methodName) rec.methods.add(methodName);
      if (e.seq < rec.firstSeq) rec.firstSeq = e.seq;
      if (e.seq > rec.lastSeq) rec.lastSeq = e.seq;
      return rec;
    }

    for (const p of sortedParents) touchParticipant(p, false);
    for (const e of sortedEvents) touchParticipant(e, true);

    const objects = new Map();
    for (const rec of objRaw.values()) {
      const className = resolveClassName(rec.events, rec.created);
      const hasDestructorInWindow = rec.windowEvents.some(
        (e) => e.kind === 'destroy' || splitMethod(e).methodName.startsWith('~')
      );
      const hasConstructorInWindow = rec.windowEvents.some((e) => e.kind === 'create');
      const objLogs = rec.instanceId ? (logsByObjId.get(rec.instanceId) || []) : [];
      const windowLogs = [];
      for (const e of rec.windowEvents) {
        const list = logsByTraceSeq.get(e.seq);
        if (list) windowLogs.push(...list);
      }
      const warnCount = objLogs.filter((l) => l.level === 'WARNING').length;
      const errCount = objLogs.filter((l) => l.level === 'ERROR').length;
      const winWarnCount = windowLogs.filter((l) => l.level === 'WARNING').length;
      const winErrCount = windowLogs.filter((l) => l.level === 'ERROR').length;
      objects.set(rec.key, {
        key: rec.key,
        instanceId: rec.instanceId,
        isStatic: rec.isStatic,
        className,
        label: rec.instanceId ? `${className} · #${rec.instanceId}` : className,
        shortLabel: rec.instanceId ? `#${rec.instanceId} ${className}` : className,
        colorToken: instanceColor(rec.key),
        created: rec.created,
        destroyed: rec.destroyed,
        events: rec.windowEvents,
        allEvents: rec.events,
        callCountInWindow: rec.windowEvents.length,
        hasDestructorInWindow,
        hasConstructorInWindow,
        warningCount: warnCount,
        errorCount: errCount,
        windowWarningCount: winWarnCount,
        windowErrorCount: winErrCount,
        firstSeq: rec.firstSeq,
        lastSeq: rec.lastSeq,
        inWindow: rec.windowEvents.length > 0,
      });
    }

    // 2. 이벤트 → CallEdgeEvent 노드 변환 및 부모-자식 트리 재구성
    const nodeBySeq = new Map();
    const allNodes = [];

    function describeEndpoint(e) {
      const key = participantKey(e);
      const obj = objects.get(key);
      const { className, methodName } = splitMethod(e);
      return {
        key,
        className: obj ? obj.className : className,
        rawClassName: className,
        methodName,
        instanceId: normalizeObjId(e.objectId),
        colorToken: obj ? obj.colorToken : instanceColor(key),
        lifecycle: classifyLifecycle(e),
      };
    }

    function makeNode(e, isContextRoot) {
      const parentEvent = e.parentSeq > 0 && e.parentSeq < e.seq ? bySeq.get(e.parentSeq) || null : null;
      const callee = describeEndpoint(e);
      const caller = parentEvent ? describeEndpoint(parentEvent) : null;
      let callType = 'sync';
      let scopeLabel = '가장 가까운 계측 범위';
      if (e.kind === 'callback' && parentEvent && parentEvent.kind === 'post') {
        callType = 'async';
        scopeLabel = '비동기 등록 시도 → 실제 콜백 실행';
      } else if (e.kind === 'post') {
        callType = 'post';
        scopeLabel = '비동기 작업 등록 시도 (Post/Strand)';
      } else if (e.kind === 'create') {
        callType = 'create';
        scopeLabel = '객체 생성';
      } else if (e.kind === 'destroy') {
        callType = 'destroy';
        scopeLabel = '객체 소멸';
      } else if (e.kind === 'end') {
        callType = 'end';
        scopeLabel = '기록 종료 마커';
      } else if (!parentEvent) {
        scopeLabel = e.parentSeq ? `상위 순번 #${e.parentSeq} (이전 구간)` : '진입점';
      } else if (parentEvent.thread !== e.thread) {
        callType = 'async';
        scopeLabel = `스레드 전환 (${parentEvent.thread} → ${e.thread})`;
      }

      const isCrossObject = Boolean(
        caller &&
        (caller.key !== callee.key)
      );
      const isSelfCall = Boolean(
        caller &&
        (caller.key === callee.key)
      );
      const attachedLogs = logsByTraceSeq.get(e.seq) || [];
      const threadSwitched = Boolean(parentEvent && parentEvent.thread && e.thread && parentEvent.thread !== e.thread);
      const isBaseDestructor = Boolean(
        callee.lifecycle === 'destruct' &&
        callee.className &&
        callee.methodName.startsWith('~') &&
        callee.methodName.slice(1) !== callee.className
      );

      const node = {
        id: 'seq-' + e.seq,
        seq: e.seq,
        seqIndex: e.seq,
        stepNumber: 0,
        raw: e,
        kind: e.kind,
        time: e.time,
        thread: e.thread,
        parentThread: parentEvent ? parentEvent.thread : 0,
        threadSwitched,
        isBaseDestructor,
        path: e.path,
        line: e.line,
        isContextRoot: Boolean(isContextRoot),
        parentSeq: parentEvent ? parentEvent.seq : null,
        rawParentSeq: e.parentSeq || 0,
        caller,
        callee,
        callType,
        scopeLabel,
        lifecycle: callee.lifecycle,
        isCrossObject,
        isSelfCall,
        repeatCount: 1,
        repeatSeqs: [e.seq],
        depth: 0,
        children: [],
        descendantCount: 0,
        attachedLogs,
        hasWarning: attachedLogs.some((l) => l.level === 'WARNING' || l.level === 'ERROR'),
        hasError: attachedLogs.some((l) => l.level === 'ERROR'),
        hasWarningInSubtree: attachedLogs.some((l) => l.level === 'WARNING' || l.level === 'ERROR'),
        hasErrorInSubtree: attachedLogs.some((l) => l.level === 'ERROR'),
      };
      return node;
    }

    // 구간 내 이벤트가 실제로 참조하는 조상 컨텍스트만 포함시킨다.
    const neededContext = new Set();
    for (const e of sortedEvents) {
      let cur = e.parentSeq;
      let hops = 0;
      while (cur > 0 && !windowSeqs.has(cur) && bySeq.has(cur) && hops < 6) {
        neededContext.add(cur);
        const pe = bySeq.get(cur);
        cur = pe.parentSeq > 0 && pe.parentSeq < pe.seq ? pe.parentSeq : 0;
        hops++;
      }
    }

    for (const seq of [...neededContext].sort((a, b) => a - b)) {
      const node = makeNode(bySeq.get(seq), true);
      nodeBySeq.set(seq, node);
      allNodes.push(node);
    }

    let step = 0;
    const windowNodes = [];
    for (const e of sortedEvents) {
      const node = makeNode(e, false);
      node.stepNumber = ++step;
      nodeBySeq.set(e.seq, node);
      allNodes.push(node);
      windowNodes.push(node);
    }

    // 부모-자식 연결
    const roots = [];
    for (const node of allNodes) {
      if (node.parentSeq && nodeBySeq.has(node.parentSeq)) {
        nodeBySeq.get(node.parentSeq).children.push(node);
      } else {
        roots.push(node);
      }
    }

    // 연속 동일 리프 호출 접기 (repeatCount >= 2 압축)
    function foldSiblings(list) {
      const out = [];
      for (const child of list) {
        if (child.children.length) child.children = foldSiblings(child.children);
        const prev = out[out.length - 1];
        const canFold =
          prev &&
          !prev.isContextRoot &&
          !child.isContextRoot &&
          prev.children.length === 0 &&
          child.children.length === 0 &&
          prev.attachedLogs.length === 0 &&
          child.attachedLogs.length === 0 &&
          prev.callType === child.callType &&
          prev.callee.key === child.callee.key &&
          prev.callee.methodName === child.callee.methodName &&
          (prev.caller?.key || '') === (child.caller?.key || '') &&
          prev.kind === child.kind;
        if (canFold) {
          prev.repeatCount += child.repeatCount;
          prev.repeatSeqs.push(...child.repeatSeqs);
        } else {
          out.push(child);
        }
      }
      return out;
    }

    const foldedRoots = foldSiblings(roots);

    // 깊이, 자손 수, 서브트리 경고 여부 계산
    function annotate(node, depth) {
      node.depth = depth;
      let count = 0;
      let warn = node.hasWarning;
      let err = node.hasError;
      for (const c of node.children) {
        annotate(c, depth + 1);
        count += 1 + c.descendantCount;
        if (c.hasWarningInSubtree) warn = true;
        if (c.hasErrorInSubtree) err = true;
      }
      node.descendantCount = count;
      node.hasWarningInSubtree = warn;
      node.hasErrorInSubtree = err;
    }
    for (const r of foldedRoots) annotate(r, 0);

    // Breadcrumb 조회 도우미
    function breadcrumbOf(seq) {
      const chain = [];
      let cur = nodeBySeq.get(seq) || null;
      const seen = new Set();
      while (cur && !seen.has(cur.seq)) {
        seen.add(cur.seq);
        chain.push(cur);
        cur = cur.parentSeq ? nodeBySeq.get(cur.parentSeq) || null : null;
      }
      return chain.reverse();
    }

    // 고유 호출 링크 수 계산 (상단 지표용)
    const uniqueLinkKeys = new Set();
    let crossCount = 0;
    let asyncCount = 0;
    for (const n of windowNodes) {
      if (n.caller) {
        uniqueLinkKeys.add(`${n.callType}|${n.caller.key}|${n.caller.methodName}|${n.callee.key}|${n.callee.methodName}`);
      }
      if (n.isCrossObject) crossCount++;
      if (n.callType === 'async' || n.callType === 'post') asyncCount++;
    }

    const lifelines = extractObjectLifelines(windowNodes, objects);
    const graphModel = buildCompoundGraph(windowNodes, objects);

    return {
      objects,
      nodeBySeq,
      windowNodes,
      allNodes,
      roots: foldedRoots,
      lifelines,
      graphModel,
      breadcrumbOf,
      logsByTraceSeq,
      summary: {
        eventCount: windowNodes.length,
        objectCount: [...objects.values()].filter((o) => o.inWindow && !o.isStatic).length,
        totalParticipantCount: [...objects.values()].filter((o) => o.inWindow).length,
        uniqueLinkCount: uniqueLinkKeys.size,
        crossObjectCount: crossCount,
        asyncCount,
        windowWarningCount: windowNodes.reduce((s, n) => s + n.attachedLogs.filter((l) => l.level === 'WARNING').length, 0),
        windowErrorCount: windowNodes.reduce((s, n) => s + n.attachedLogs.filter((l) => l.level === 'ERROR').length, 0),
      },
    };
  }

  function extractObjectLifelines(windowNodes, objects) {
    const laneOrder = [];
    const seen = new Set();
    const steps = [];

    function ensureLane(endpoint) {
      if (!endpoint) return null;
      if (!seen.has(endpoint.key)) {
        seen.add(endpoint.key);
        const obj = objects.get(endpoint.key);
        laneOrder.push({
          key: endpoint.key,
          instanceId: endpoint.instanceId,
          className: obj ? obj.className : endpoint.className,
          label: obj ? obj.label : endpoint.className,
          colorToken: obj ? obj.colorToken : endpoint.colorToken,
          isStatic: !endpoint.instanceId,
          hasDestructor: Boolean(obj?.hasDestructorInWindow),
          destroyedAtRow: -1,
        });
      }
      return endpoint.key;
    }

    for (const n of windowNodes) {
      if (n.kind === 'end') continue;
      if (n.caller) ensureLane(n.caller);
      ensureLane(n.callee);
      const rowIndex = steps.length;
      steps.push({
        rowIndex,
        node: n,
        fromKey: n.caller ? n.caller.key : n.callee.key,
        toKey: n.callee.key,
        isSelf: !n.caller || n.caller.key === n.callee.key,
        isRoot: !n.caller,
        callType: n.callType,
        lifecycle: n.lifecycle,
        methodName: n.callee.methodName,
        attachedLogs: n.attachedLogs,
      });
    }

    // 소멸자 완료 위치 및 활성화 막대 구간 계산
    const laneIndex = new Map(laneOrder.map((l, idx) => [l.key, idx]));
    const activations = [];
    const laneActiveBounds = new Map();

    for (const st of steps) {
      const n = st.node;
      const toKey = st.toKey;
      if (n.kind === 'destroy' || n.lifecycle === 'destruct') {
        const lane = laneOrder[laneIndex.get(toKey)];
        if (lane) lane.destroyedAtRow = Math.max(lane.destroyedAtRow, st.rowIndex);
      }
      // 같은 객체의 연속/중첩 활성 구간을 묶는다.
      let span = laneActiveBounds.get(toKey);
      if (!span || st.rowIndex - span.endRow > 6) {
        span = { key: toKey, startRow: st.rowIndex, endRow: st.rowIndex };
        activations.push(span);
        laneActiveBounds.set(toKey, span);
      } else {
        span.endRow = st.rowIndex;
      }
      if (st.fromKey && st.fromKey !== toKey) {
        let fspan = laneActiveBounds.get(st.fromKey);
        if (!fspan || st.rowIndex - fspan.endRow > 6) {
          fspan = { key: st.fromKey, startRow: st.rowIndex, endRow: st.rowIndex };
          activations.push(fspan);
          laneActiveBounds.set(st.fromKey, fspan);
        } else {
          fspan.endRow = st.rowIndex;
        }
      }
    }

    return { lanes: laneOrder, laneIndex, steps, activations };
  }

  function buildCompoundGraph(windowNodes, objects) {
    const boxes = new Map();
    const edgeMap = new Map();
    const chronologicalEdges = [];

    function ensureBox(endpoint) {
      let box = boxes.get(endpoint.key);
      if (!box) {
        const obj = objects.get(endpoint.key);
        box = {
          key: endpoint.key,
          instanceId: endpoint.instanceId,
          isStatic: !endpoint.instanceId,
          className: obj ? obj.className : endpoint.className,
          colorToken: obj ? obj.colorToken : endpoint.colorToken,
          hasDestructor: Boolean(obj?.hasDestructorInWindow),
          hasConstructor: Boolean(obj?.hasConstructorInWindow),
          warningCount: obj ? obj.windowWarningCount : 0,
          errorCount: obj ? obj.windowErrorCount : 0,
          methods: new Map(),
          methodList: [],
          firstSeq: Infinity,
          inDegree: 0,
          outDegree: 0,
          col: 0,
          x: 0,
          y: 0,
          w: 224,
          h: 64,
        };
        boxes.set(endpoint.key, box);
      }
      return box;
    }

    function ensurePort(box, methodName, lifecycle, seq, hasWarn) {
      let port = box.methods.get(methodName);
      if (!port) {
        port = {
          name: methodName,
          lifecycle,
          count: 0,
          firstSeq: seq,
          lastSeq: seq,
          seqs: [],
          hasWarning: false,
          portIndex: 0,
          yOffset: 0,
        };
        box.methods.set(methodName, port);
      }
      port.count++;
      port.lastSeq = seq;
      port.seqs.push(seq);
      if (hasWarn) port.hasWarning = true;
      if (lifecycle === 'destruct') port.lifecycle = 'destruct';
      if (seq < box.firstSeq) box.firstSeq = seq;
      return port;
    }

    for (const n of windowNodes) {
      if (n.kind === 'end') continue;
      const toBox = ensureBox(n.callee);
      ensurePort(toBox, n.callee.methodName, n.lifecycle, n.seq, n.hasWarning);
      if (n.caller) {
        const fromBox = ensureBox(n.caller);
        ensurePort(fromBox, n.caller.methodName, n.caller.lifecycle, n.parentSeq || n.seq, false);
        const eKey = `${n.caller.key}|${n.caller.methodName}|${n.callee.key}|${n.callee.methodName}|${n.callType}`;
        let edge = edgeMap.get(eKey);
        if (!edge) {
          edge = {
            id: eKey,
            fromKey: n.caller.key,
            fromMethod: n.caller.methodName,
            toKey: n.callee.key,
            toMethod: n.callee.methodName,
            callType: n.callType,
            lifecycle: n.lifecycle,
            isSelf: n.caller.key === n.callee.key,
            count: 0,
            firstSeq: n.seq,
            lastSeq: n.seq,
            firstStep: n.stepNumber,
            lastStep: n.stepNumber,
            seqs: [],
            hasWarning: false,
          };
          edgeMap.set(eKey, edge);
        }
        edge.count++;
        edge.lastSeq = n.seq;
        edge.lastStep = n.stepNumber;
        edge.seqs.push(n.seq);
        if (n.hasWarning) edge.hasWarning = true;
        chronologicalEdges.push({ edgeId: eKey, node: n });
      }
    }

    const boxList = [...boxes.values()].sort((a, b) => a.firstSeq - b.firstSeq);
    const edges = [...edgeMap.values()].sort((a, b) => a.firstSeq - b.firstSeq);

    // 각 박스 내부 메서드 포트 목록 확정 및 크기 계산
    const HEADER_H = 34;
    const PORT_H = 24;
    const PAD_B = 8;
    for (const box of boxList) {
      box.methodList = [...box.methods.values()].sort((a, b) => a.firstSeq - b.firstSeq);
      const maxChars = Math.max(
        (box.className + (box.instanceId ? ' · #' + box.instanceId : '')).length,
        ...box.methodList.map((m) => m.name.length + 6)
      );
      box.w = Math.min(290, Math.max(198, maxChars * 7.6 + 38));
      box.methodList.forEach((m, i) => {
        m.portIndex = i;
        m.yOffset = HEADER_H + i * PORT_H + PORT_H / 2;
      });
      box.h = HEADER_H + Math.max(1, box.methodList.length) * PORT_H + PAD_B;
    }

    // 위상 정렬 기반 좌→우 레이어 배치 (순환 간선 무시하고 진입 객체부터 왼쪽에 배치)
    const adj = new Map(boxList.map((b) => [b.key, new Set()]));
    const indeg = new Map(boxList.map((b) => [b.key, 0]));
    for (const e of edges) {
      if (e.isSelf) continue;
      if (!adj.get(e.fromKey).has(e.toKey)) {
        adj.get(e.fromKey).add(e.toKey);
        indeg.set(e.toKey, (indeg.get(e.toKey) || 0) + 1);
      }
    }

    const colOf = new Map();
    const visited = new Set();
    const roots = boxList.filter((b) => (indeg.get(b.key) || 0) === 0);
    const queue = roots.length ? roots.map((b) => b.key) : (boxList[0] ? [boxList[0].key] : []);
    for (const k of queue) { colOf.set(k, 0); visited.add(k); }

    let qi = 0;
    while (qi < queue.length) {
      const u = queue[qi++];
      const uCol = colOf.get(u) || 0;
      for (const v of adj.get(u) || []) {
        if (!visited.has(v)) {
          visited.add(v);
          colOf.set(v, Math.min(6, uCol + 1));
          queue.push(v);
        }
      }
    }
    for (const b of boxList) {
      if (!colOf.has(b.key)) colOf.set(b.key, 0);
      b.col = colOf.get(b.key);
    }

    // 컬럼별 세로 쌓기 (최대 5개 초과 시 새 보조 컬럼으로 흘림)
    const byCol = new Map();
    for (const b of boxList) {
      if (!byCol.has(b.col)) byCol.set(b.col, []);
      byCol.get(b.col).push(b);
    }

    const COL_GAP = 86;
    const ROW_GAP = 24;
    const MARGIN_X = 28;
    const MARGIN_Y = 28;
    let curX = MARGIN_X;
    let maxY = 260;

    for (const colIdx of [...byCol.keys()].sort((a, b) => a - b)) {
      const list = byCol.get(colIdx);
      const colW = Math.max(...list.map((b) => b.w));
      let curY = MARGIN_Y;
      for (const b of list) {
        b.x = curX;
        b.y = curY;
        curY += b.h + ROW_GAP;
      }
      if (curY > maxY) maxY = curY;
      curX += colW + COL_GAP;
    }

    return {
      boxes,
      boxList,
      edges,
      edgeMap,
      chronologicalEdges,
      width: Math.max(640, curX + 40),
      height: Math.max(320, maxY + 36),
    };
  }

  function formatSourceLoc(node, style) {
    if (style === 'none' || !node.path || !node.line) return '';
    if (style === 'short') {
      const file = String(node.path).split('/').pop();
      return ` (${file}:${node.line})`;
    }
    return ` // ${node.path}:${node.line}`;
  }

  function presetHeader(preset) {
    if (preset === 'warn') {
      return '다음 C++ 멀티스레드 서버 런타임 트레이스에서 경고/오류(WARNING/ERROR)가 발생한 근본 원인과 호출 경로를 분석하고 코드 수정안을 제안해 주세요.\n\n';
    }
    if (preset === 'deadlock') {
      return '다음 C++ 멀티스레드 서버 런타임 트레이스의 스레드 전환(POST→ASYNC)과 락/스트랜드 경합·데드락 위험 구간을 점검해 주세요.\n\n';
    }
    if (preset === 'destruct') {
      return '다음 C++ 서버 종료 시퀀스에서 객체 소멸 순서(UServerApp·UCoreInstance·UThreadManager·ULogger·USession)의 수명 역전이나 댕글링 위험을 검증해 주세요.\n\n';
    }
    return '';
  }

  function exportIndentedCallTree(model, meta, opts = {}) {
    const maxDepth = Number(opts.maxDepth || 8);
    const sourceStyle = opts.sourceStyle || 'short';
    const foldWorkers = opts.foldWorkers !== false;
    const hideBaseDtors = opts.hideBaseDtors !== false;
    const preset = opts.preset || 'none';

    const lines = [];
    const prefix = presetHeader(preset);
    if (prefix) lines.push(prefix.trimEnd(), '');
    const rangeText = meta?.firstSeq ? `#${meta.firstSeq}–#${meta.lastSeq} / ${meta.total || meta.lastSeq}` : '전체';
    const sessWarn = Number(meta?.sessionWarnings ?? model.summary.windowWarningCount);
    const sessErr = Number(meta?.sessionErrors ?? model.summary.windowErrorCount);
    lines.push(`# Runtime Call Tree (${meta?.runLabel || 'ServerApp'})`);
    lines.push(
      `- Window: ${rangeText} | Events: ${model.summary.eventCount} | Objects: ${model.summary.objectCount} | Cross-Object: ${model.summary.crossObjectCount}`
    );
    lines.push(
      `- WindowWarnings: ${model.summary.windowWarningCount} (SessionTotal: ${sessWarn}) | WindowErrors: ${model.summary.windowErrorCount} (SessionTotal: ${sessErr})`
    );
    lines.push('');

    function subtreeSignature(node) {
      if (!node.children.length) return `${node.callee.className}::${node.callee.methodName}|${node.callType}`;
      return `${node.callee.className}::${node.callee.methodName}(${node.children.map(subtreeSignature).join(',')})`;
    }

    function walkChildren(children, indent) {
      const seenWorkers = new Map();
      const ordered = [];
      for (const c of children) {
        if (hideBaseDtors && c.isBaseDestructor && !c.hasWarning && !c.children.length) continue;
        if (foldWorkers && !c.hasWarningInSubtree && /RegisterFunc|RunWorker/.test(c.callee.methodName)) {
          const sig = subtreeSignature(c);
          if (seenWorkers.has(sig)) {
            seenWorkers.get(sig).mergedCount += 1;
            continue;
          }
          const rec = { node: c, mergedCount: 1 };
          seenWorkers.set(sig, rec);
          ordered.push(rec);
        } else {
          ordered.push({ node: c, mergedCount: 1 });
        }
      }
      for (const { node, mergedCount } of ordered) {
        walk(node, indent, mergedCount);
      }
    }

    function walk(node, indent, mergedCount = 1) {
      if (indent > maxDepth && !node.hasWarningInSubtree) return;
      const pad = '  '.repeat(indent);
      const seqTag = node.isContextRoot ? `[ctx #${node.seq}]` : `[#${node.seq}]`;
      const callArrow = node.callType === 'async' ? '⚡ASYNC→' : node.callType === 'post' ? '⚡POST→' : node.isCrossObject ? '→' : '↳';
      const objTag = node.callee.instanceId ? `#${node.callee.instanceId}` : 'static';
      const fromTag = node.isCrossObject && node.caller
        ? `${node.caller.instanceId ? '#' + node.caller.instanceId : 'static'} ${node.caller.className} ${callArrow} `
        : (indent > 0 ? `${callArrow} ` : '');
      const lifeTag = node.lifecycle === 'destruct' ? ' [DESTRUCT]' : node.lifecycle === 'construct' ? ' [CREATE]' : node.lifecycle === 'teardown' ? ' [TEARDOWN]' : '';
      const threadTag = node.threadSwitched ? ` [T${node.parentThread}→T${node.thread}]` : '';
      const repTag = node.repeatCount > 1 ? ` (×${node.repeatCount})` : '';
      const mergeTag = mergedCount > 1 ? ` [×${mergedCount} Workers Merged]` : '';
      const loc = formatSourceLoc(node, sourceStyle);
      lines.push(`${pad}- ${seqTag} ${fromTag}[${objTag}] ${node.callee.className}::${node.callee.methodName}${lifeTag}${threadTag}${repTag}${mergeTag}${loc}`);
      for (const log of node.attachedLogs) {
        const icon = log.level === 'ERROR' ? '❌' : log.level === 'WARNING' ? '⚠️' : 'ℹ️';
        lines.push(`${pad}  > ${icon} [${log.level}] ${log.msg}`);
      }
      if (node.children.length) {
        if (indent >= maxDepth && !node.hasWarningInSubtree) {
          lines.push(`${pad}  - [...${node.descendantCount} calls omitted by maxDepth=${maxDepth}]`);
        } else {
          walkChildren(node.children, indent + 1);
        }
      }
    }

    walkChildren(model.roots, 0);
    return lines.join('\n');
  }

  function exportStructuredJson(model, meta, opts = {}) {
    const hideBaseDtors = opts.hideBaseDtors !== false;
    const nodes = model.windowNodes
      .filter((n) => !hideBaseDtors || !n.isBaseDestructor || n.hasWarning)
      .map((n) => ({
        globalSeqId: n.seq,
        parentSeq: n.parentSeq,
        callType: n.callType,
        lifecycle: n.lifecycle,
        thread: n.thread,
        threadSwitched: n.threadSwitched,
        caller: n.caller ? { id: n.caller.instanceId, className: n.caller.className, method: n.caller.methodName } : null,
        callee: { id: n.callee.instanceId, className: n.callee.className, method: n.callee.methodName },
        source: n.path && n.line ? `${n.path}:${n.line}` : null,
        logs: n.attachedLogs.map((l) => ({ level: l.level, msg: l.msg })),
      }));
    return JSON.stringify(
      {
        run: meta?.runLabel || 'ServerApp',
        window: { firstSeq: meta?.firstSeq || 0, lastSeq: meta?.lastSeq || 0, total: meta?.total || 0 },
        warnings: {
          window: model.summary.windowWarningCount,
          sessionTotal: Number(meta?.sessionWarnings ?? model.summary.windowWarningCount),
        },
        errors: {
          window: model.summary.windowErrorCount,
          sessionTotal: Number(meta?.sessionErrors ?? model.summary.windowErrorCount),
        },
        events: nodes,
      },
      null,
      2
    );
  }

  function sanitizeMermaidId(key) {
    return 'p_' + String(key).replace(/[^a-zA-Z0-9_]/g, '_');
  }

  function sanitizeMermaidText(text) {
    return String(text || '').replace(/[\r\n]+/g, ' ').replace(/[;:#]/g, (ch) => ch === '#' ? 'No.' : ' ').trim();
  }

  function exportMermaidSequence(model, meta) {
    const lines = ['sequenceDiagram'];
    lines.push(`    %% Runtime Trace: ${sanitizeMermaidText(meta?.runLabel || 'ServerApp')} (${meta?.firstSeq || 1}-${meta?.lastSeq || 0})`);
    const { lanes, steps } = model.lifelines;
    for (const lane of lanes) {
      const pid = sanitizeMermaidId(lane.key);
      const label = lane.instanceId ? `${lane.className} (#${lane.instanceId})` : lane.className;
      lines.push(`    participant ${pid} as ${label.replace(/;/g, '')}`);
    }
    const maxSteps = Math.min(steps.length, 160);
    for (let i = 0; i < maxSteps; i++) {
      const st = steps[i];
      const fromId = sanitizeMermaidId(st.fromKey);
      const toId = sanitizeMermaidId(st.toKey);
      const arrow = (st.callType === 'async' || st.callType === 'post') ? '-->>' : '->>';
      const tag = st.callType === 'async' ? '[ASYNC] ' : st.callType === 'post' ? '[POST] ' : st.lifecycle === 'destruct' ? '[~] ' : '';
      const msg = `${st.node.stepNumber}. ${tag}${sanitizeMermaidText(st.methodName)}()`;
      lines.push(`    ${fromId}${arrow}${toId}: ${msg}`);
      for (const log of st.attachedLogs) {
        const icon = log.level === 'ERROR' ? 'ERROR' : log.level === 'WARNING' ? 'WARN' : 'INFO';
        lines.push(`    Note right of ${toId}: [${icon}] ${sanitizeMermaidText(log.msg).slice(0, 96)}`);
      }
    }
    if (steps.length > maxSteps) {
      lines.push(`    %% ... ${steps.length - maxSteps} additional steps omitted for readability`);
    }
    return lines.join('\n');
  }

  global.ChangeViewerRuntimeModel = {
    INSTANCE_PALETTE,
    instanceColor,
    normalizeObjId,
    splitMethod,
    fullMethod,
    classifyLifecycle,
    buildCallHierarchy,
    extractObjectLifelines,
    buildCompoundGraph,
    exportIndentedCallTree,
    exportMermaidSequence,
    exportStructuredJson,
  };
})(typeof window !== 'undefined' ? window : globalThis);
