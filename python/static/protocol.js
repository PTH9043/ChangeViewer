/* 프로젝트의 Protocol Buffers(.proto) 스키마 뷰어 + 루프백 TCP/Protobuf 패킷 송수신기 */
function createProtocolView(root, api, esc, openLine) {
  const filePicker = root.querySelector('.proto-file');
  const searchInput = root.querySelector('.proto-search');
  const hideZeroBox = root.querySelector('.proto-hide-zero');
  const status = root.querySelector('.pv-status');
  const canvas = root.querySelector('.proto-map');
  const detail = root.querySelector('.pv-detail');
  let hideSentinelZero = true;
  if (hideZeroBox) {
    hideZeroBox.addEventListener('change', () => {
      hideSentinelZero = hideZeroBox.checked;
      render();
    });
  }

  const timeFmt = new Intl.DateTimeFormat('ko-KR', {
    hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
  });

  let project = '', signature = '', busy = null, data = null;
  let subtab = 'schema'; // 'schema' | 'tester'
  let selectedFile = '', query = '', inspected = null; // inspected: proto item OR {kind:'packet', entry}

  // Packet tester state
  let pktHost = '127.0.0.1', pktPort = 7777, pktConnected = false;
  let pktSent = 0, pktRecv = 0, pktLastSeq = 0, pktEntries = [];
  let pktSelectedType = '';
  let pktDelivery = 'normal';
  let pktFieldValues = {}; // packetName -> { fieldName: value }
  let pktError = '';
  let pktPollTimer = null;

  function stopPoll() {
    if (pktPollTimer) { clearTimeout(pktPollTimer); pktPollTimer = null; }
  }

  function schedulePoll(ms = 700) {
    stopPoll();
    if (!project || subtab !== 'tester' || root.hidden) return;
    pktPollTimer = setTimeout(() => { pollPacketStatus(); }, ms);
  }

  function clear() {
    stopPoll();
    project = ''; signature = ''; busy = null; data = null;
    selectedFile = ''; query = ''; inspected = null;
    pktConnected = false; pktSent = 0; pktRecv = 0; pktLastSeq = 0; pktEntries = [];
    pktSelectedType = ''; pktError = '';
    filePicker.replaceChildren(new Option('전체 .proto 파일', ''));
    filePicker.disabled = true;
    searchInput.value = '';
    status.textContent = '';
    canvas.innerHTML = '<div class="empty">프로토콜 스키마를 불러오는 중…</div>';
    detail.hidden = true;
    detail.replaceChildren();
  }

  function matchesText(haystack) {
    if (!query) return true;
    return String(haystack || '').toLowerCase().includes(query);
  }

  function csPackets() {
    return (data?.packets?.cs || []).filter(p => p.number !== 0);
  }

  function ensureSelectedPacket() {
    const list = csPackets();
    if (!list.length) { pktSelectedType = ''; return null; }
    let cur = list.find(p => p.name === pktSelectedType);
    if (!cur) {
      cur = list[0];
      pktSelectedType = cur.name;
    }
    return cur;
  }

  function messageByName(name) {
    return (data?.messages || []).find(m => m.name === name) || null;
  }

  function enumByName(name) {
    return (data?.enums || []).find(e => e.name === name) || null;
  }

  function defaultValueForField(f) {
    const ftype = f.type.split('.').pop();
    if (f.label === 'repeated') return '[]';
    if (ftype === 'string') {
      if (f.name === 'nickname') return 'Tester01';
      if (f.name === 'text') return '안녕하세요 ChangeViewer 패킷 테스트';
      return '';
    }
    if (ftype === 'bool') return 'false';
    const en = enumByName(ftype);
    if (en && en.items.length) return en.items[0].name;
    return '0';
  }

  function getFieldsForPacket(pinfo) {
    if (!pinfo) return {};
    if (!pktFieldValues[pinfo.name]) {
      const msg = messageByName(pinfo.message);
      const init = {};
      if (msg) {
        for (const f of msg.items) init[f.name] = defaultValueForField(f);
      }
      pktFieldValues[pinfo.name] = init;
    }
    return pktFieldValues[pinfo.name];
  }

  function describe() {
    detail.hidden = !inspected;
    if (!inspected) { detail.replaceChildren(); return; }

    if (inspected.kind === 'packet') {
      const e = inspected.entry;
      const dirBadge = e.dir === 'CS' ? '<span class="rt-lvl pkt-dir-cs">CS → 서버</span>'
        : (e.dir === 'SC' ? '<span class="rt-lvl pkt-dir-sc">← SC 서버</span>' : '<span class="rt-lvl pkt-dir-sys">SYS</span>');
      const when = e.time ? timeFmt.format(e.time) : '';
      detail.innerHTML =
        '<header><span>패킷 상세 #' + Number(e.seq) + '</span><button type="button" data-close="">상세 닫기</button></header>' +
        '<h3>' + dirBadge + ' ' + esc(e.packetName) + (e.messageName ? ' (' + esc(e.messageName) + ')' : '') + '</h3>' +
        '<p>' + esc(when) + (e.packetType ? ' · type=' + Number(e.packetType) + ' · 본문 ' + Number(e.bodySize) + 'B (프레임 ' + (Number(e.bodySize) + 4) + 'B)' : '') + '</p>' +
        '<h4>디코딩 필드 (JSON)</h4><pre class="rt-log-detail-msg">' + esc(JSON.stringify(e.decoded || {}, null, 2)) + '</pre>' +
        (e.frameHex ? '<h4>전체 프레임 Hex ([2B type LE][2B size LE] + 본문)</h4><div class="pkt-hex">' + esc(e.frameHex) + '</div>' : '');
      detail.scrollTop = 0;
      return;
    }

    const item = inspected;
    const badge = item.kind === 'message' ? 'MESSAGE' : 'ENUM';
    const rows = item.kind === 'message'
      ? item.items.map(f =>
          '<tr><td>' + Number(f.number) + '</td><td>' +
          (f.label ? '<span class="proto-mod">' + esc(f.label) + '</span> ' : '') +
          (f.refKind ? '<button type="button" data-proto-jump="' + esc(f.refKind + ':' + f.refName) + '">' + esc(f.type) + '</button>' : esc(f.type)) +
          '</td><td><code>' + esc(f.name) + '</code></td><td>' + esc(f.comment) + '</td></tr>'
        ).join('')
      : item.items.map(v =>
          '<tr><td>' + Number(v.number) + '</td><td><code>' + esc(v.name) + '</code></td><td>' + esc(v.comment) + '</td></tr>'
        ).join('');
    const headCols = item.kind === 'message'
      ? '<th>#</th><th>타입</th><th>필드명</th><th>설명</th>'
      : '<th>값</th><th>이름</th><th>설명</th>';
    detail.innerHTML =
      '<header><span>' + badge + ' 상세</span><button type="button" data-close="">상세 닫기</button></header>' +
      '<h3>' + esc(item.name) + '</h3>' +
      (item.comment ? '<p>' + esc(item.comment) + '</p>' : '') +
      '<div class="rt-row"><button class="pv-source" type="button" data-path="' + esc(item.path) + '" data-line="' + Number(item.line) + '">' +
      '소스 열기 · ' + esc(item.path) + ' · ' + Number(item.line) + '행</button></div>' +
      '<table class="rt-log"><thead><tr>' + headCols + '</tr></thead><tbody>' + rows + '</tbody></table>' +
      '<h4>원본 .proto 정의</h4><pre class="rt-log-detail-msg">' + esc(item.raw) + '</pre>';
    detail.scrollTop = 0;
  }

  function subtabHeaderHtml() {
    const connBadge = pktConnected
      ? ' · 연결됨'
      : (pktEntries.length ? ' · 이력 ' + pktEntries.length : '');
    return '<div class="proto-subtabs">' +
      '<button type="button" data-subtab="schema" aria-pressed="' + String(subtab === 'schema') + '">스키마 · 패킷 번호표</button>' +
      '<button type="button" data-subtab="tester" aria-pressed="' + String(subtab === 'tester') + '">패킷 송수신기' + esc(connBadge) + '</button>' +
      '<span class="spacer"></span>' +
      '<button type="button" data-open-runtime="1" title="서버 실행 로그와 객체·호출 기록 탭으로 이동합니다">서버 로그 · 호출 기록 보기 →</button>' +
      '</div>';
  }

  function renderSchema() {
    const gen = data.generated || {cpp:[], csharp:[], builds:{}, stale:false};
    const limits = data.limits || {};
    const syncBadge = gen.stale
      ? '<span class="rt-lvl rt-lvl-warning">⚠ .proto 변경됨 — Build_Protocol.bat 실행 필요</span>'
      : '<span class="rt-lvl rt-lvl-info">✓ C++(' + gen.cpp.length + ') · C#(' + gen.csharp.length + ') 생성 코드 최신</span>';

    const hdrInfo = '프레이밍: <code>[uint16 type LE][uint16 size LE] + Protobuf</code>' +
      (limits.PACKET_BUFFER_SIZE ? ' · 버퍼 ' + esc(limits.PACKET_BUFFER_SIZE) + 'B (최대 본문 1,020B)' : '') +
      (limits.ROOM_USERS_PAGE_SIZE ? ' · 페이징 ' + esc(limits.ROOM_USERS_PAGE_SIZE) + '명' : '') +
      (limits.DEFAULT_ROOM_MAX_USERS ? ' · 기본 방 정원 ' + esc(limits.DEFAULT_ROOM_MAX_USERS) + '명' : '');

    const renderPacketTable = (title, dirClass, list, isCs) => {
      const filtered = list.filter(p =>
        (!hideSentinelZero || Number(p.number) !== 0) &&
        (!selectedFile || p.path === selectedFile) &&
        matchesText(p.number + ' ' + p.name + ' ' + p.message + ' ' + p.comment)
      );
      if (!filtered.length) return '';
      const body = filtered.map(p =>
        '<tr>' +
        '<td><strong>' + Number(p.number) + '</strong></td>' +
        '<td><button type="button" class="proto-link" data-path="' + esc(p.path) + '" data-line="' + Number(p.line) + '">' + esc(p.name) + '</button></td>' +
        '<td>' + (p.message ? '<button type="button" data-proto-jump="message:' + esc(p.message) + '">' + esc(p.message) + '</button>' : '<span class="dim">-</span>') + '</td>' +
        '<td>' + esc(p.comment) + '</td>' +
        (isCs ? '<td>' + (p.number ? '<button type="button" data-send-packet="' + esc(p.name) + '">보내기 →</button>' : '') + '</td>' : '') +
        '</tr>'
      ).join('');
      return '<div class="proto-panel">' +
        '<h4><span class="rt-lvl ' + dirClass + '">' + esc(title) + '</span></h4>' +
        '<table class="rt-log"><thead><tr><th>ID</th><th>패킷 Enum</th><th>메시지</th><th>설명</th>' + (isCs ? '<th>테스트</th>' : '') + '</tr></thead><tbody>' + body + '</tbody></table>' +
        '</div>';
    };

    const csTable = renderPacketTable('클라이언트 → 서버 (ECSPacket)', 'rt-lvl-info', data.packets?.cs || [], true);
    const scTable = renderPacketTable('서버 → 클라이언트 (ESCPacket)', 'rt-lvl-warning', data.packets?.sc || [], false);
    const packetSection = (csTable || scTable)
      ? '<section class="proto-section"><h3>패킷 번호표</h3><div class="proto-two-col">' + csTable + scTable + '</div></section>'
      : '';

    const msgs = (data.messages || []).filter(m => {
      if (selectedFile && m.path !== selectedFile) return false;
      const fldText = m.items.map(f => f.type + ' ' + f.name + ' ' + f.comment).join(' ');
      return matchesText(m.name + ' ' + m.comment + ' ' + fldText);
    });
    const msgCards = msgs.map(m => {
      const selected = inspected?.kind === 'message' && inspected?.name === m.name;
      const fields = m.items.map(f =>
        '<tr><td>' + Number(f.number) + '</td><td>' +
        (f.label ? '<span class="proto-mod">' + esc(f.label) + '</span> ' : '') +
        (f.refKind ? '<button type="button" data-proto-jump="' + esc(f.refKind + ':' + f.refName) + '">' + esc(f.type) + '</button>' : esc(f.type)) +
        '</td><td><code>' + esc(f.name) + '</code></td><td>' + esc(f.comment) + '</td></tr>'
      ).join('');
      return '<article class="proto-card' + (selected ? ' proto-card-selected' : '') + '" data-proto-card="message:' + esc(m.name) + '">' +
        '<header>' +
        '<button type="button" class="proto-card-title" data-proto-inspect="message:' + esc(m.name) + '" aria-pressed="' + String(selected) + '">message ' + esc(m.name) + '</button>' +
        '<button type="button" class="proto-file-link" data-path="' + esc(m.path) + '" data-line="' + Number(m.line) + '">' + esc(m.path.split('/').pop()) + ':' + Number(m.line) + '</button>' +
        '</header>' +
        (m.comment ? '<p class="proto-desc">' + esc(m.comment) + '</p>' : '') +
        '<table class="rt-log"><thead><tr><th>#</th><th>타입</th><th>필드</th><th>설명</th></tr></thead><tbody>' + fields + '</tbody></table>' +
        '</article>';
    }).join('');

    const enums = (data.enums || []).filter(e => {
      if (selectedFile && e.path !== selectedFile) return false;
      const valText = e.items.map(v => v.name + ' ' + v.number + ' ' + v.comment).join(' ');
      return matchesText(e.name + ' ' + e.comment + ' ' + valText);
    });
    const enumCards = enums.map(e => {
      const selected = inspected?.kind === 'enum' && inspected?.name === e.name;
      const vals = e.items.map(v =>
        '<tr><td>' + Number(v.number) + '</td><td><code>' + esc(v.name) + '</code></td><td>' + esc(v.comment) + '</td></tr>'
      ).join('');
      return '<article class="proto-card' + (selected ? ' proto-card-selected' : '') + '" data-proto-card="enum:' + esc(e.name) + '">' +
        '<header>' +
        '<button type="button" class="proto-card-title" data-proto-inspect="enum:' + esc(e.name) + '" aria-pressed="' + String(selected) + '">enum ' + esc(e.name) + '</button>' +
        '<button type="button" class="proto-file-link" data-path="' + esc(e.path) + '" data-line="' + Number(e.line) + '">' + esc(e.path.split('/').pop()) + ':' + Number(e.line) + '</button>' +
        '</header>' +
        (e.comment ? '<p class="proto-desc">' + esc(e.comment) + '</p>' : '') +
        '<table class="rt-log"><thead><tr><th>값</th><th>이름</th><th>설명</th></tr></thead><tbody>' + vals + '</tbody></table>' +
        '</article>';
    }).join('');

    const dbgB = gen.builds?.Debug;
    const relB = gen.builds?.Release;
    let buildBadges = '';
    if (dbgB?.present && relB?.present && dbgB.matched !== false && relB.matched !== false && dbgB.sha === relB.sha) {
      buildBadges = '<span class="rt-lvl rt-lvl-info" title="Debug/Release 생성 코드 해시 완전 일치">Debug·Release 동기화 ✓ sha:' + esc(String(dbgB.sha).slice(0, 8)) + '</span>';
    } else {
      buildBadges = ['Debug', 'Release'].map(cfg => {
        const b = gen.builds?.[cfg];
        if (!b?.present) return '<span class="rt-lvl rt-lvl-warning">' + cfg + ' 미빌드</span>';
        return '<span class="rt-lvl ' + (b.matched === false ? 'rt-lvl-warning' : 'rt-lvl-info') + '">' +
          cfg + ' sha:' + esc(String(b.sha).slice(0, 8)) + (b.matched === false ? ' (불일치)' : '') + '</span>';
      }).join(' ');
    }

    canvas.innerHTML =
      subtabHeaderHtml() +
      '<div class="proto-banner"><div>' + syncBadge + ' ' + buildBadges + '</div><div class="proto-wire">' + hdrInfo + '</div></div>' +
      packetSection +
      (msgCards ? '<section class="proto-section"><h3>메시지 정의 (' + msgs.length + ')</h3><div class="proto-grid">' + msgCards + '</div></section>' : '') +
      (enumCards ? '<section class="proto-section"><h3>열거형 정의 (' + enums.length + ')</h3><div class="proto-grid">' + enumCards + '</div></section>' : '') +
      (!packetSection && !msgCards && !enumCards ? '<div class="empty">검색 조건에 맞는 프로토콜 정의가 없습니다.</div>' : '');

    status.textContent = '스키마 ' + (data.files?.length || 0) + '개 · 메시지 ' + (data.messages?.length || 0) +
      '개 · 열거형 ' + (data.enums?.length || 0) + '개' + (gen.stale ? ' · 재생성 필요' : ' · 최신');
  }

  function renderPacketLogRowsHtml() {
    if (!pktEntries.length) {
      return '<div class="empty">아직 송수신된 패킷이 없습니다. 로컬 서버에 접속한 뒤 패킷을 보내 보세요.</div>';
    }
    const ordered = [...pktEntries].reverse();
    const rows = ordered.map(e => {
      const sel = inspected?.kind === 'packet' && inspected?.entry?.seq === e.seq;
      const cls = e.dir === 'CS' ? 'pkt-dir-cs' : (e.dir === 'SC' ? 'pkt-dir-sc' : 'pkt-dir-sys');
      const dirText = e.dir === 'CS' ? 'CS →' : (e.dir === 'SC' ? '← SC' : 'SYS');
      return '<tr data-pkt-seq="' + Number(e.seq) + '"' + (sel ? ' class="rt-log-selected"' : '') + '>' +
        '<td>#' + Number(e.seq) + '</td>' +
        '<td>' + esc(e.time ? timeFmt.format(e.time) : '') + '</td>' +
        '<td><span class="rt-lvl ' + cls + '">' + dirText + '</span></td>' +
        '<td><code>' + esc(e.packetName) + '</code></td>' +
        '<td>' + (e.dir === 'SYS' ? '-' : (Number(e.bodySize) + 'B')) + '</td>' +
        '<td class="rt-log-msg">' + esc(e.summary) + '</td>' +
        '</tr>';
    }).join('');
    return '<table class="rt-log"><thead><tr><th>#</th><th>시각</th><th>방향</th><th>패킷</th><th>크기</th><th>내용</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function updatePacketLogOnly() {
    const wrap = canvas.querySelector('.pkt-log-wrap');
    if (wrap) wrap.innerHTML = renderPacketLogRowsHtml();
    const badge = canvas.querySelector('.pkt-conn-badge');
    if (badge) {
      badge.className = 'rt-lvl pkt-conn-badge ' + (pktConnected ? 'rt-lvl-info' : 'pkt-dir-sys');
      badge.textContent = pktConnected ? ('연결됨 · ' + pktHost + ':' + pktPort) : '미연결';
    }
    const connBtn = canvas.querySelector('[data-pkt-toggle-conn]');
    if (connBtn) connBtn.textContent = pktConnected ? '연결 해제' : '서버 접속';
    const sendBtn = canvas.querySelector('[data-pkt-send]');
    if (sendBtn) sendBtn.disabled = !pktConnected;
    for (const pb of canvas.querySelectorAll('[data-pkt-preset]')) pb.disabled = !pktConnected;
    const cnt = canvas.querySelector('.pkt-counts');
    if (cnt) cnt.textContent = '송신 ' + pktSent + ' · 수신 ' + pktRecv;
    const subBtn = canvas.querySelector('[data-subtab="tester"]');
    if (subBtn) {
      subBtn.textContent = '패킷 송수신기' + (pktConnected ? ' · 연결됨' : (pktEntries.length ? ' · 이력 ' + pktEntries.length : ''));
    }
    status.textContent = '패킷 송수신기 · ' + (pktConnected ? (pktHost + ':' + pktPort + ' 연결됨') : '미연결') +
      ' · 송신 ' + pktSent + '건 · 수신 ' + pktRecv + '건';
  }

  function renderTester() {
    const list = csPackets();
    const selPkt = ensureSelectedPacket();
    const msg = selPkt ? messageByName(selPkt.message) : null;
    const vals = getFieldsForPacket(selPkt);

    const pktOptions = list.map(p =>
      '<option value="' + esc(p.name) + '"' + (p.name === pktSelectedType ? ' selected' : '') + '>' +
      Number(p.number) + ' · ' + esc(p.name) + (p.message ? ' (' + esc(p.message) + ')' : '') + '</option>'
    ).join('');

    const fieldInputs = msg ? msg.items.map(f => {
      const ftype = f.type.split('.').pop();
      const curVal = vals[f.name] ?? defaultValueForField(f);
      const en = enumByName(ftype);
      let control = '';
      if (en && f.label !== 'repeated') {
        control = '<select data-pkt-field="' + esc(f.name) + '">' +
          en.items.map(v => '<option value="' + esc(v.name) + '"' + (String(curVal) === v.name ? ' selected' : '') + '>' +
            esc(v.name) + ' (' + Number(v.number) + ')</option>').join('') + '</select>';
      } else {
        control = '<input type="text" data-pkt-field="' + esc(f.name) + '" value="' + esc(curVal) + '" placeholder="' + esc(f.comment || f.type) + '">';
      }
      return '<div class="pkt-field"><label><span><code>' + esc(f.name) + '</code> <small class="proto-mod">' +
        esc((f.label ? f.label + ' ' : '') + f.type) + '</small></span><small>' + esc(f.comment) + '</small></label>' + control + '</div>';
    }).join('') : '<p class="dim">보낼 수 있는 ECSPacket 정의가 없습니다.</p>';

    const approxBodyBytes = msg
      ? msg.items.reduce((sum, f) => sum + 2 + new TextEncoder().encode(String(vals[f.name] ?? '')).length, 0)
      : 0;
    const totalEst = 4 + approxBodyBytes;
    const overLimit = totalEst > 1024;

    canvas.innerHTML =
      subtabHeaderHtml() +
      '<div class="pkt-conn-bar">' +
        '<label>호스트 <input type="text" class="pkt-host" value="' + esc(pktHost) + '" placeholder="127.0.0.1"></label>' +
        '<label>포트 <input type="number" class="pkt-port" min="1" max="65535" value="' + Number(pktPort) + '"></label>' +
        '<button type="button" class="primary" data-pkt-toggle-conn="1">' + (pktConnected ? '연결 해제' : '서버 접속') + '</button>' +
        '<span class="rt-lvl pkt-conn-badge ' + (pktConnected ? 'rt-lvl-info' : 'pkt-dir-sys') + '">' +
          (pktConnected ? ('연결됨 · ' + esc(pktHost) + ':' + Number(pktPort)) : '미연결') + '</span>' +
        '<small class="pkt-counts">송신 ' + Number(pktSent) + ' · 수신 ' + Number(pktRecv) + '</small>' +
      '</div>' +
      (pktError ? '<div class="rt-lvl rt-lvl-error" style="margin-bottom:10px">' + esc(pktError) + '</div>' : '') +
      '<div class="pkt-layout">' +
        '<section class="pkt-box">' +
          '<h4>패킷 작성 · 전송</h4>' +
          '<div class="pkt-form-scroll">' +
            '<div class="pkt-field"><label><span>패킷 종류 (ECSPacket)</span></label><select class="pkt-type-select">' + pktOptions + '</select></div>' +
            fieldInputs +
            '<div class="pkt-field"><label><span>전송 방식</span></label><select class="pkt-delivery-select">' +
              '<option value="normal"' + (pktDelivery === 'normal' ? ' selected' : '') + '>일반 전송 (1프레임)</option>' +
              '<option value="split1"' + (pktDelivery === 'split1' ? ' selected' : '') + '>1바이트 분할 전송 (분할 수신 검증)</option>' +
              '<option value="duplicate2"' + (pktDelivery === 'duplicate2' ? ' selected' : '') + '>2회 병합 전송 (연속 프레임 검증)</option>' +
            '</select></div>' +
            '<div class="pkt-presets">' +
              '<small>경계 · 오류 주입 원클릭 테스트 (서버 ULogger WARNING / 차단 검증)</small>' +
              '<button type="button" data-pkt-preset="undef"' + (pktConnected ? '' : ' disabled') + '>미정의 번호 (999)</button>' +
              '<button type="button" data-pkt-preset="corrupt"' + (pktConnected ? '' : ' disabled') + '>깨진 Protobuf</button>' +
              '<button type="button" data-pkt-preset="oversize"' + (pktConnected ? '' : ' disabled') + '>헤더 초과 (1021B)</button>' +
              '<button type="button" data-pkt-preset="longchat"' + (pktConnected ? '' : ' disabled') + '>220자 초과 채팅</button>' +
            '</div>' +
          '</div>' +
          '<div class="pkt-sticky-footer">' +
            '<span class="pkt-wire-gauge' + (overLimit ? ' over' : '') + '">예상 프레임: 4B + ~' + approxBodyBytes + 'B = ' + totalEst + 'B / 1,024B' + (overLimit ? ' (초과!)' : '') + '</span>' +
            '<button type="button" class="primary" data-pkt-send="1"' + (pktConnected ? '' : ' disabled') + ' title="단축키 Ctrl+Enter">패킷 전송 (Ctrl+Enter)</button>' +
          '</div>' +
        '</section>' +
        '<section class="pkt-box">' +
          '<h4><span>실시간 송수신 이력</span><button type="button" data-pkt-clear="1">이력 비우기</button></h4>' +
          '<div class="pkt-log-wrap">' + renderPacketLogRowsHtml() + '</div>' +
        '</section>' +
      '</div>';

    status.textContent = '패킷 송수신기 · ' + (pktConnected ? (pktHost + ':' + pktPort + ' 연결됨') : '미연결') +
      ' · 송신 ' + pktSent + '건 · 수신 ' + pktRecv + '건';
  }

  function render() {
    if (!data || !data.available) {
      canvas.innerHTML = '<div class="empty">이 프로젝트에 Protocol/Schema/*.proto 정의가 없습니다.</div>';
      status.textContent = '스키마 없음';
      return;
    }
    if (subtab === 'tester') renderTester();
    else renderSchema();
  }

  function applyPacketSnapshot(snap, incremental = false) {
    pktConnected = Boolean(snap.connected);
    if (snap.host) pktHost = snap.host;
    if (snap.port) pktPort = snap.port;
    pktSent = Number(snap.sentCount || 0);
    pktRecv = Number(snap.recvCount || 0);
    pktLastSeq = Number(snap.lastSeq || 0);
    const incoming = snap.entries || [];
    if (incremental) {
      if (incoming.length) {
        pktEntries = pktEntries.concat(incoming).slice(-500);
      }
    } else {
      pktEntries = incoming;
    }
  }

  async function pollPacketStatus(full = false) {
    if (!project) return;
    try {
      const params = new URLSearchParams({project});
      if (!full && pktLastSeq > 0) params.set('since', String(pktLastSeq));
      const snap = await api('/api/packet/status?' + params);
      applyPacketSnapshot(snap, !full && pktLastSeq > 0);
      if (subtab === 'tester') updatePacketLogOnly();
    } catch {
      // ignore transient poll errors
    } finally {
      schedulePoll(pktConnected ? 600 : 2000);
    }
  }

  function parseFieldValue(fieldDef, rawText) {
    const ftype = fieldDef.type.split('.').pop();
    if (fieldDef.label === 'repeated') {
      try { return JSON.parse(rawText || '[]'); }
      catch { return String(rawText || '').split(',').map(s => s.trim()).filter(Boolean); }
    }
    if (ftype === 'string' || ftype === 'bytes') return String(rawText ?? '');
    if (ftype === 'bool') return String(rawText).toLowerCase() === 'true' || rawText === '1';
    if (enumByName(ftype)) return String(rawText ?? '');
    if (ftype === 'float' || ftype === 'double') return Number(rawText || 0);
    return Number.parseInt(String(rawText || '0'), 10) || 0;
  }

  async function handleToggleConnect() {
    pktError = '';
    const hostEl = canvas.querySelector('.pkt-host');
    const portEl = canvas.querySelector('.pkt-port');
    if (hostEl) pktHost = hostEl.value.trim() || '127.0.0.1';
    if (portEl) pktPort = Number.parseInt(portEl.value, 10) || 7777;
    try {
      const endpoint = pktConnected ? '/api/packet/disconnect' : '/api/packet/connect';
      const body = pktConnected ? {project} : {project, host: pktHost, port: pktPort};
      const snap = await api(endpoint, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
      });
      applyPacketSnapshot(snap, false);
      renderTester();
      schedulePoll(300);
    } catch (e) {
      pktError = e.message;
      renderTester();
    }
  }

  async function handleSendNormal() {
    pktError = '';
    const selPkt = ensureSelectedPacket();
    if (!selPkt) return;
    const msg = messageByName(selPkt.message);
    const rawVals = getFieldsForPacket(selPkt);
    const fields = {};
    if (msg) {
      for (const f of msg.items) {
        fields[f.name] = parseFieldValue(f, rawVals[f.name]);
      }
    }
    try {
      const res = await api('/api/packet/send', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({project, mode: 'schema', packetType: selPkt.name, fields, delivery: pktDelivery}),
      });
      applyPacketSnapshot(res.status, false);
      inspected = {kind: 'packet', entry: res.entry};
      updatePacketLogOnly();
      describe();
      setTimeout(() => { pollPacketStatus(false); }, 150);
    } catch (e) {
      pktError = e.message;
      renderTester();
    }
  }

  async function handlePreset(kind) {
    pktError = '';
    let payload = null;
    if (kind === 'undef') {
      payload = {project, mode: 'raw', rawType: 999, bodyHex: '08 01', label: 'RAW_UNDEF_999'};
    } else if (kind === 'corrupt') {
      payload = {project, mode: 'raw', rawType: 1, bodyHex: 'FF FF FF FF', label: 'RAW_CORRUPT_CS_LOGIN'};
    } else if (kind === 'oversize') {
      payload = {project, mode: 'raw', rawType: 1, rawSize: 1021, bodyHex: '01 02 03 04', label: 'RAW_OVERSIZE_1021B'};
    } else if (kind === 'longchat') {
      payload = {project, mode: 'schema', packetType: 'CS_CHAT', fields: {text: 'X'.repeat(220)}, delivery: 'normal'};
    }
    if (!payload) return;
    try {
      const res = await api('/api/packet/send', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
      });
      applyPacketSnapshot(res.status, false);
      inspected = {kind: 'packet', entry: res.entry};
      updatePacketLogOnly();
      describe();
      setTimeout(() => { pollPacketStatus(false); }, 180);
    } catch (e) {
      pktError = e.message;
      renderTester();
    }
  }

  function findItem(key) {
    if (!data || !key) return null;
    const [kind, name] = key.split(':');
    const pool = kind === 'message' ? (data.messages || []) : (data.enums || []);
    return pool.find(x => x.name === name) || null;
  }

  function inspectAndScroll(key) {
    const found = findItem(key);
    if (!found) return;
    subtab = 'schema';
    stopPoll();
    if (selectedFile && found.path !== selectedFile) {
      selectedFile = '';
      filePicker.value = '';
    }
    if (query) {
      query = '';
      searchInput.value = '';
    }
    inspected = found;
    render();
    describe();
    const card = canvas.querySelector('[data-proto-card="' + CSS.escape(key) + '"]');
    if (card) card.scrollIntoView({behavior: 'smooth', block: 'nearest'});
  }

  filePicker.addEventListener('change', () => {
    selectedFile = filePicker.value;
    if (subtab === 'schema') render();
  });

  searchInput.addEventListener('input', () => {
    query = searchInput.value.trim().toLowerCase();
    if (subtab === 'schema') render();
  });

  canvas.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && subtab === 'tester') {
      ev.preventDefault();
      if (pktConnected) handleSendNormal();
    }
  });

  canvas.addEventListener('input', ev => {
    const el = ev.target;
    if (el.dataset?.pktField) {
      const selPkt = ensureSelectedPacket();
      if (selPkt) getFieldsForPacket(selPkt)[el.dataset.pktField] = el.value;
    } else if (el.classList?.contains('pkt-host')) {
      pktHost = el.value;
    } else if (el.classList?.contains('pkt-port')) {
      pktPort = Number.parseInt(el.value, 10) || 7777;
    }
  });

  canvas.addEventListener('change', ev => {
    const el = ev.target;
    if (el.classList?.contains('pkt-type-select')) {
      pktSelectedType = el.value;
      renderTester();
    } else if (el.classList?.contains('pkt-delivery-select')) {
      pktDelivery = el.value;
    } else if (el.dataset?.pktField) {
      const selPkt = ensureSelectedPacket();
      if (selPkt) getFieldsForPacket(selPkt)[el.dataset.pktField] = el.value;
    }
  });

  root.addEventListener('click', ev => {
    const b = ev.target.closest('button');
    if (!b || !root.contains(b)) {
      const tr = ev.target.closest('tr[data-pkt-seq]');
      if (tr && root.contains(tr)) {
        const found = pktEntries.find(e => String(e.seq) === tr.dataset.pktSeq);
        if (found) {
          inspected = {kind: 'packet', entry: found};
          describe();
          updatePacketLogOnly();
        }
      }
      return;
    }
    const d = b.dataset;
    if ('close' in d) { inspected = null; describe(); if (subtab === 'tester') updatePacketLogOnly(); else render(); return; }
    if (d.openRuntime) { location.hash = '#runtime'; return; }
    if (d.subtab) {
      subtab = d.subtab;
      pktError = '';
      render();
      if (subtab === 'tester') pollPacketStatus(true);
      else stopPoll();
      return;
    }
    if (d.sendPacket) {
      pktSelectedType = d.sendPacket;
      subtab = 'tester';
      pktError = '';
      render();
      pollPacketStatus(true);
      return;
    }
    if (d.pktToggleConn) { handleToggleConnect(); return; }
    if (d.pktSend) { handleSendNormal(); return; }
    if (d.pktPreset) { handlePreset(d.pktPreset); return; }
    if (d.pktClear) {
      api('/api/packet/clear', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({project}),
      }).then(snap => { applyPacketSnapshot(snap, false); if (inspected?.kind === 'packet') inspected = null; updatePacketLogOnly(); describe(); }).catch(() => {});
      return;
    }
    if (d.path && d.line) { openLine(d.path, Number(d.line)); return; }
    if (d.protoJump) { inspectAndScroll(d.protoJump); return; }
    if (d.protoInspect) {
      const found = findItem(d.protoInspect);
      if (found) { inspected = found; describe(); render(); }
    }
  });

  async function load(id) {
    if (project !== id) { clear(); project = id; }
    if (busy) return;
    const job = {}; busy = job;
    const params = new URLSearchParams({project: id});
    if (signature) params.set('since', signature);
    try {
      const res = await api('/api/protocol?' + params);
      if (busy !== job) return;
      if (!res.unchanged) {
        data = res;
        signature = res.signature || '';
        const files = res.files || [];
        const opts = [new Option('전체 .proto (' + files.length + ')', '')]
          .concat(files.map(f => new Option(f.name + ' (메시지 ' + f.messageCount + ' · 열거형 ' + f.enumCount + ')', f.path)));
        filePicker.replaceChildren(...opts);
        filePicker.disabled = !files.length;
        filePicker.value = files.some(f => f.path === selectedFile) ? selectedFile : '';
        selectedFile = filePicker.value;
        if (inspected && inspected.kind !== 'packet') {
          inspected = findItem(inspected.kind + ':' + inspected.name);
        }
        render();
        describe();
      }
      if (subtab === 'tester') pollPacketStatus(pktEntries.length === 0);
    } catch (e) {
      if (busy !== job) return;
      status.textContent = '프로토콜 스키마를 읽지 못했습니다. ' + e.message;
    } finally {
      if (busy === job) busy = null;
    }
  }

  clear();
  return {clear, load};
}
