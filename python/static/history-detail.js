'use strict';

function historyDiffIndex(rows, place) {
  if (!place) return -1;
  const matches = row => {
    if (!row || !['add','del','mod'].includes(row.t)) return false;
    for (const [side, prefix] of [['old','l'],['new','r']]) {
      const text = place[side+'Text'], number = place[side+'Line'];
      if (number != null && row[prefix] !== number) return false;
      if (text != null && (place.excerpt ? !row[prefix+'t']?.startsWith(text.slice(0,-1)) : row[prefix+'t'] !== text)) return false;
    }
    return place.oldText != null || place.newText != null || place.oldLine != null || place.newLine != null;
  };
  if (Number.isInteger(place.diffIndex) && matches(rows[place.diffIndex])) return place.diffIndex;
  const index = rows.findIndex(matches);
  return index >= 0 && !rows.some((r,i) => i > index && matches(r)) ? index : -1;
}

function createHistoryDetail(root, api, esc, pollInterval) {
  const home = document.createComment('timeline detail');
  root.before(home);
  const find = selector => root.querySelector(selector);
  const title = find('[data-history-title]'), ideStatus = find('[data-ide-status]');
  const choices = find('[data-ide-choices]'), model = find('[data-analysis-model]');
  const status = find('[data-analysis-status]'), findings = find('[data-analysis-findings]');
  const deepRun = find('[data-deep-run]'), deepStatus = find('[data-deep-status]'), deepText = find('[data-deep-text]');
  let current = null, timer, deepTimer, lastSourceRevision;

  function post(path, body) {
    return api(path, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
  }

  function clear(owner) {
    if (owner && owner !== current?.owner) return;
    clearTimeout(timer); clearTimeout(deepTimer);
    const row = current?.findRow?.();
    if (row) {
      row.removeAttribute('aria-details');
      if (row.hasAttribute('aria-pressed')) row.setAttribute('aria-expanded', 'false');
    }
    current = null;
    root.hidden = true;
    if (home.nextSibling !== root) home.after(root);
  }

  // 목록이 다시 그려지면 같은 기록 아래에 기존 패널만 붙인다. 새 조회나 IDE 이동은 발생하지 않는다.
  function syncAnchor(owner) {
    if (owner !== current?.owner || !current?.findRow) return;
    const row = current.findRow();
    if (!row) { clear(owner); return; }
    if (row.nextElementSibling !== root) row.after(root);
    row.setAttribute('aria-details', root.id);
    if (row.hasAttribute('aria-pressed')) row.setAttribute('aria-expanded', 'true');
  }

  function rangeLabel(place) {
    const recorded = place.newLine || place.oldLine;
    const range = (start,end) => start + '행' + (end > start ? ' ~ ' + end + '행' : '');
    return [place.available && place.line && '현재 ' + range(place.line,place.endLine),
      !place.available && recorded && '기록 ' + range(recorded,place.recordEnd),
      place.available && recorded && recorded !== place.line && '기록 시작 ' + recorded + '행']
      .filter(Boolean).join(' · ') || '변경 위치';
  }

  function archivedButton(index, label, cls = '', locAttr = '') {
    return '<button type="button"'+(cls ? ' class="'+cls+'"' : '')+locAttr+' data-archive-location="'+index+'">'+esc(label)+'</button>';
  }

  function paintChoices(job, fallbackIndex = -1) {
    const places = job.places;
    if (!places.length) {
      choices.innerHTML = archivedButton(-1, '기록된 변경 줄 보기', 'history-location-btn is-archive');
      return;
    }
    // 같은 파일의 변경 위치들을 하나의 그룹으로 묶어 상단에 버튼, 하단에 변경 내용 박스를 배치한다.
    const groups = [];
    const byPath = new Map();
    places.forEach((place, index) => {
      const key = place.path || '';
      let group = byPath.get(key);
      if (!group) {
        group = {path: key, items: []};
        byPath.set(key, group);
        groups.push(group);
      }
      group.items.push({place, index});
    });

    choices.innerHTML = groups.map(group => {
      const hasLive = group.items.some(({place}) => place.available);
      const buttons = group.items.map(({place, index}) => {
        const range = rangeLabel(place);
        const locAttr = ' data-loc-index="'+index+'"';
        const mainBtn = place.available
          ? '<button type="button" class="history-location-btn is-ide"'+locAttr+' data-open-location="'+index+'">Visual Studio에서 열기 · '+esc(range)+'</button>'
          : archivedButton(index, '기록된 변경 줄 보기 · '+range, 'history-location-btn is-archive', locAttr);
        const fallbackBtn = place.available && fallbackIndex === index
          ? archivedButton(index, '기록된 변경 줄 보기 · '+range, 'history-location-btn is-archive', locAttr)
          : '';
        return mainBtn + fallbackBtn;
      }).join('');

      const rows = group.items.map(({place, index}) => {
        const range = rangeLabel(place);
        const summary = place.summary || place.scope || '변경 요약이 없습니다.';
        const kind = place.available ? 'is-ide' : 'is-archive';
        return '<li class="history-location-row" data-loc-row="'+index+'">'+
          '<span class="history-location-tag '+kind+'">'+esc(range)+'</span>'+
          '<span class="history-location-summary">'+esc(summary)+'</span>'+
          '</li>';
      }).join('');

      const reasons = [...new Set(group.items.map(({place}) => place.reason).filter(Boolean))];
      const reasonHtml = reasons.length
        ? '<div class="history-location-reasons">'+reasons.map(r => '<small class="history-location-reason">'+esc(r)+'</small>').join('')+'</div>'
        : '';

      const countText = '변경 '+group.items.length+'곳';
      return '<article class="history-location-group '+(hasLive ? 'has-ide' : 'only-archive')+'">'+
        '<div class="history-location-top">'+
          (group.path ? '<div class="history-location-file"><span class="history-location-path">'+esc(group.path)+'</span><span class="history-location-count">'+esc(countText)+'</span></div>' : '')+
          '<div class="history-location-buttons">'+buttons+'</div>'+
        '</div>'+
        '<div class="history-location-box">'+
          '<div class="history-location-box-title">변경 내용</div>'+
          '<ul class="history-location-list">'+rows+'</ul>'+
          reasonHtml+
        '</div>'+
        '</article>';
    }).join('');
  }

  async function openLocation(job, index) {
    const place = job.places[index];
    if (current !== job || job.opening || !place?.available) return;
    const generation = job.lookup;
    job.opening = true;
    ideStatus.textContent = 'Visual Studio에서 변경 위치를 여는 중…';
    choices.querySelectorAll('button').forEach(button => { button.disabled = true; });
    try {
      const result = await post('/api/ide-open', {...job.scope,key:place.key});
      if (current !== job || generation !== job.lookup) return;
      ideStatus.textContent = result.opened ? 'Visual Studio · '+result.path+' · '+result.line+'행' :
        (result.reason || '현재 코드에서 이 위치를 확인할 수 없습니다.');
      paintChoices(job, result.opened ? -1 : index);
    } catch (error) {
      if (current === job && generation === job.lookup) {
        ideStatus.textContent = 'Visual Studio에서 열지 못했습니다. '+error.message;
        paintChoices(job, index);
      }
    } finally { job.opening = false; }
  }

  // 새 소스를 확인할 때도 위치는 갱신한다. 자동 이동은 클릭 한 번에만 허용한다.
  async function locate(job) {
    const lookup = {}; job.lookup = lookup;
    job.places = []; choices.replaceChildren();
    try {
      const result = await api('/api/ide-locations?'+new URLSearchParams(job.scope));
      if (current !== job || job.lookup !== lookup) return;
      job.places = result.locations || [];
      if (job.autoOpen && job.places.length === 1 && job.places[0].available && !(job.places[0].regionCount > 1)) {
        await openLocation(job, 0);
        return;
      }
      ideStatus.textContent = job.places.length > 1 || job.places[0]?.available ? '확인할 변경 위치를 선택하세요.' :
        (result.message || '현재 코드에 대응하는 위치가 없습니다.');
      paintChoices(job);
      if (job.autoOpen && job.places.length === 1 && !job.places[0].available) job.showDiff(job.places[0]);
    } catch (error) {
      if (current === job && job.lookup === lookup) {
        ideStatus.textContent = '변경 위치를 확인하지 못했습니다. '+error.message;
        paintChoices(job);
      }
    }
  }

  function renderAnalysis(job, data) {
    model.textContent = data.model || '';
    const labels = {queued:'분석 대기 중…',running:'실제 변경 줄을 분석하는 중…',
      ready:'',error:'분석하지 못했습니다.',empty:'분석할 코드 변경 줄이 없습니다.'};
    const coverage = data.state === 'ready' && Number.isFinite(data.analyzedRows) && Number.isFinite(data.totalRows)
      ? '변경 '+data.totalRows+'행 중 '+data.analyzedRows+'행 분석' : '';
    status.textContent = [data.message || labels[data.state],coverage].filter(Boolean).join(' · ');
    const texts = data.findings || [];
    job.evidence = [];
    findings.innerHTML = (texts.length ? '<ul>'+texts.map(finding => {
      const sources = finding.evidence || [];
      return '<li'+(finding.failed ? ' class="analysis-failed"' : '')+'>'+esc(finding.summary)+(sources.length ? '<details><summary>근거 '+sources.length+'곳</summary>'+
        sources.map(source => {
          const index = job.evidence.push(source)-1;
          return '<button type="button" data-evidence="'+index+'">'+
            esc([source.path,source.owner,source.function,(source.side==='old'?'변경 전 ':'변경 후 ')+(source.line ? source.line+'행' : '줄'),source.excerpt && '발췌'].filter(Boolean).join(' · '))+
            '<code>'+esc(source.text || '')+'</code></button>';
        }).join('')+'</details>' : '')+'</li>';
    }).join('')+'</ul>' : '')+(data.state==='error' ? '<button type="button" data-analysis-retry>다시 분석</button>' : '');
  }

  async function analyze(job, {retry = false, poll = false} = {}) {
    if (job.busy) return;
    const request = {}; job.busy = request;
    try {
      let data;
      if (poll && job.key) {
        try { data = await api('/api/analysis?'+new URLSearchParams({project:job.scope.project,key:job.key})); }
        catch (error) { if (error.status !== 404) throw error; }
      }
      if (current !== job || job.busy !== request) return;
      if (!data) data = await post('/api/analysis', retry ? {...job.scope,retry:true} : job.scope);
      if (current !== job || job.busy !== request) return;
      job.key = data.key;
      job.pending = ['queued','running'].includes(data.state) || (data.state === 'error' && data.retryable);
      renderAnalysis(job, data);
    } catch (error) {
      if (current === job && job.busy === request) {
        job.pending = false;
        renderAnalysis(job, {state:'error',message:error.message,model:model.textContent});
      }
    } finally {
      if (job.busy === request) {
        job.busy = null;
        if (current === job && job.pending && !document.hidden) {
          clearTimeout(timer);
          timer = setTimeout(() => { if (current === job && !document.hidden) analyze(job,{poll:true}); },pollInterval);
        }
      }
    }
  }

  // 버튼을 누를 때만 Sonnet 설명을 요청한다. 같은 변경은 서버가 저장한 결과를 바로 돌려준다.
  function resetDeep() {
    clearTimeout(deepTimer);
    deepRun.disabled = false; deepRun.hidden = false;
    deepStatus.textContent = ''; deepText.textContent = '';
  }
  function renderDeep(data) {
    const labels = {queued:'Sonnet 설명 대기 중…', running:'Sonnet이 변경을 읽는 중…(보통 수십 초)', empty:'', 'too-large':'', error:''};
    const cost = Number.isFinite(data.cost) ? ' · 비용 약 $' + data.cost.toFixed(3) : '';
    deepStatus.textContent = data.state === 'ready' ? (data.model || 'Sonnet') + cost : (data.message || labels[data.state] || '');
    deepText.textContent = data.state === 'ready' ? data.text || '' : '';
    deepRun.hidden = data.state === 'ready' || data.state === 'empty' || data.state === 'too-large';
    deepRun.disabled = data.state === 'queued' || data.state === 'running';
    deepRun.textContent = data.state === 'error' ? 'Sonnet으로 다시 설명' : 'Sonnet으로 자세히';
  }
  async function explain(job, {poll = false} = {}) {
    try {
      const data = poll && job.deepKey
        ? await api('/api/analysis/deep?' + new URLSearchParams({project:job.scope.project, key:job.deepKey}))
        : await post('/api/analysis/deep', {...job.scope, retry:true});
      if (current !== job) return;
      job.deepKey = data.key;
      renderDeep(data);
      if (data.state === 'queued' || data.state === 'running') {
        clearTimeout(deepTimer);
        deepTimer = setTimeout(() => { if (current === job) explain(job, {poll:true}); }, 2000);
      }
    } catch (error) {
      if (current === job) renderDeep({state:'error', message:'Sonnet 설명을 요청하지 못했습니다. ' + error.message});
    }
  }

  function select(scope, label, showDiff, {owner, findRow, revision, autoOpen = true} = {}) {
    clear();
    const job = {scope, owner, findRow, revision, showDiff, places:[], evidence:[],autoOpen};
    current = job;
    syncAnchor(owner);
    if (current !== job) return;
    root.hidden = false;
    title.textContent = label || '변경 이력';
    ideStatus.textContent = '현재 코드에서 변경 위치를 확인하는 중…';
    status.textContent = 'AI 분석을 불러오는 중…';
    root.scrollTop = 0;
    model.textContent = '';
    choices.replaceChildren(); findings.replaceChildren();
    resetDeep();
    analyze(job);
    locate(job);
  }

  function refresh(revisionOf, sourceRevision) {
    const sourceChanged = lastSourceRevision !== undefined && sourceRevision !== lastSourceRevision;
    lastSourceRevision = sourceRevision;
    const job = current;
    if (!job) return;
    if (job.scope.node) {
      const revision = revisionOf(job.scope.node);
      if (revision == null) { clear(); return; }
      if (job.revision !== revision) {
        select(job.scope, title.textContent, job.showDiff, {owner:job.owner, findRow:job.findRow, revision, autoOpen:false});
        return;
      }
    }
    if (sourceChanged) {
      job.autoOpen = false;
      locate(job);
    }
  }

  // 위치를 찾는 동안 사용자가 다른 화면이나 항목으로 이동했으면 선택 버튼만 남긴다.
  function cancelAutomaticOpen() { if (current) current.autoOpen = false; }
  document.addEventListener('pointerdown',cancelAutomaticOpen,true);
  document.addEventListener('keydown',cancelAutomaticOpen,true);
  window.addEventListener('blur',cancelAutomaticOpen);
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (document.hidden) cancelAutomaticOpen();
    if (!document.hidden && current?.pending) analyze(current,{poll:true});
  });

  function highlightLocation(index) {
    choices.querySelectorAll('.history-location-row.is-active').forEach(el => el.classList.remove('is-active'));
    if (index == null || index === '') return;
    choices.querySelector('.history-location-row[data-loc-row="'+index+'"]')?.classList.add('is-active');
  }
  choices.addEventListener('pointerover', event => {
    const button = event.target.closest('button[data-loc-index]');
    highlightLocation(button ? button.dataset.locIndex : null);
  });
  choices.addEventListener('pointerleave', () => highlightLocation(null));
  choices.addEventListener('focusin', event => {
    const button = event.target.closest('button[data-loc-index]');
    highlightLocation(button ? button.dataset.locIndex : null);
  });
  choices.addEventListener('focusout', event => {
    if (!choices.contains(event.relatedTarget)) highlightLocation(null);
  });

  root.addEventListener('click', event => {
    const button = event.target.closest('button');
    const job = current;
    if (!button || !job) return;
    if (button.hasAttribute('data-history-close')) {
      const row = job.findRow?.();
      clear();
      row?.focus({preventScroll:true});
    }
    else if (button.hasAttribute('data-open-location')) openLocation(job, Number(button.dataset.openLocation));
    else if (button.hasAttribute('data-archive-location')) job.showDiff(job.places[Number(button.dataset.archiveLocation)]);
    else if (button.hasAttribute('data-deep-run')) {
      button.disabled = true; deepStatus.textContent = 'Sonnet에 요청하는 중…'; explain(job);
    }
    else if (button.hasAttribute('data-analysis-retry')) {
      button.disabled = true; analyze(job,{retry:true});
    } else if (button.hasAttribute('data-evidence')) {
      const e = job.evidence[Number(button.dataset.evidence)];
      if (e) job.showDiff({path:e.path, diffIndex:e.diffIndex, excerpt:e.excerpt,
        [e.side+'Line']:e.line, [e.side+'Text']:e.text});
    }
  });
  return {select, clear, refresh, syncAnchor};
}
