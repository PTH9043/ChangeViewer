'use strict';

// 선택한 클래스의 보관 기록을 최신순으로 보여 주고, 항목 아래에 변경 줄을 연다.
function createArchiveHistory(api, rowHtml, esc, inspector) {
  const root = document.createElement('section');
  root.className = 'archive-history';
  root.innerHTML = `<div class="archive-heading"><h4>클래스 변경 이력</h4>
    <span>최신순</span></div>
    <div class="archive-status" role="status"></div>
    <div class="archive-list"></div>
    <nav class="archive-pages" aria-label="보관 기록 페이지" hidden>
      <button type="button" data-page="newer">← 더 최근 기록</button>
      <button type="button" data-page="older">더 오래된 기록 →</button>
    </nav>
    <section class="archive-comparison" aria-label="선택한 기록의 변경 줄" hidden></section>`;
  const list = root.querySelector('.archive-list'), status = root.querySelector('.archive-status');
  const pages = root.querySelector('.archive-pages'), result = root.querySelector('.archive-comparison');
  const tools = {git:'Git', codex:'Codex', claude:'Claude', gemini:'Gemini', worktree:'작업 폴더'};
  const clock = new Intl.DateTimeFormat('sv-SE', {year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'});
  const stamp = ms => Number(ms) > 0 ? clock.format(new Date(ms)) : '시각 미상';
  let project = '', classId = '', cursors = [''], next = null, selected = '';
  let busy = null, detailJob = null, detailVersion = null, version = null, files = [];
  let rendered = null;

  function rowFor(id) {
    return list.querySelector('button[data-entry="' + CSS.escape(id) + '"]');
  }

  function positionComparison() {
    const row = rowFor(selected);
    // 다른 보기에서 직접 연 기록은 현재 보관함 페이지 밖에 있을 수 있다.
    const host = row?.parentElement || root;
    if (result.parentElement !== host) host.append(result);
  }

  function closeEntry() {
    inspector.clear(root);
    detailJob = null; detailVersion = null; selected = ''; files = [];
    result.replaceChildren(); result.hidden = true;
    if (result.parentElement !== root) root.append(result);
    list.querySelector('[aria-expanded="true"]')?.setAttribute('aria-expanded','false');
  }

  function resetList() {
    busy = null; cursors = ['']; next = null; version = null; rendered = null;
    closeEntry(); pages.hidden = true;
    list.replaceChildren(); list.scrollTop = 0;
    status.textContent = '보관 기록을 불러오는 중…';
  }

  function clear() {
    project = ''; classId = '';
    resetList(); root.remove();
  }

  function mount(host, id, owner = '') {
    if (project !== id || classId !== owner) {
      clear(); project = id; classId = owner;
    }
    if (root.parentElement !== host) host.append(root);
    return refresh();
  }

  function params() {
    const p = new URLSearchParams({project});
    if (classId) p.set('class', classId);
    return p;
  }

  function paintFile(block) {
    const target = block.querySelector('.archive-lines');
    if (!block.open || target.childElementCount) return;
    const file = files[Number(block.dataset.file)];
    if (!file) return;
    const changes = file.changes || [];
    target.innerHTML = (file.notice ? `<p>${esc(file.notice)}</p>` : '') + (changes.length
      ? `<table class="diff" style="--ln:4ch"><colgroup><col class="c-ln"><col class="c-cd"><col class="c-ln"><col class="c-cd"></colgroup><thead><tr><th colspan="2">변경 전</th><th colspan="2">변경 후</th></tr></thead><tbody>${changes.map((r,i) => rowHtml(r,i)).join('')}</tbody></table>`
      : file.notice ? '' : '<p>이 기록에는 비교할 텍스트 줄이 없습니다.</p>');
  }

  async function reveal(id, place) {
    if (selected !== id || detailJob || !files.length) await openEntry(id);
    if (selected !== id || !root.isConnected || !root.getClientRects().length) return;
    const blocks = [...result.querySelectorAll('details[data-file]')];
    const block = place?.path ? blocks.find(el => el.dataset.archivePath === place.path) : blocks[0];
    if (!block) { result.scrollIntoView({block:'nearest'}); return; }
    block.open = true; paintFile(block);
    const rows = files[Number(block.dataset.file)]?.changes || [];
    const index = historyDiffIndex(rows, place);
    const target = block.querySelector('tr[data-i="'+index+'"]');
    result.querySelector('.history-target')?.classList.remove('history-target');
    target?.classList.add('history-target');
    (target || block).scrollIntoView({block:'nearest',inline:'nearest'});
  }

  async function openEntry(id, {live = false} = {}) {
    const job = {};
    detailJob = job;
    if (!live) {
      selected = id; files = []; result.hidden = false;
      positionComparison();
      result.textContent = '변경 줄을 불러오는 중…';
      for (const b of list.querySelectorAll('[data-entry]')) b.setAttribute('aria-expanded', String(b.dataset.entry === id));
    }
    const p = params(); p.set('id', id);
    const atVersion = version;
    try {
      const data = await api('/api/history-entry?' + p);
      if (detailJob !== job) return;
      detailVersion = atVersion;
      // 갱신 중에 읽던 파일과 접어 둔 파일을 유지한다.
      const opened = live ? new Set([...result.querySelectorAll('details[open]')].map(el => el.dataset.archivePath)) : null;
      files = data.files || [];
      const heading = '<div class="archive-heading"><h4>변경 줄</h4><button type="button" data-close-entry>접기</button></div>';
      result.innerHTML = heading + `<p class="archive-record-meta">${esc(stamp(data.time))} · ${esc(tools[data.lane] || data.lane)} · ${esc(data.title || '')}${data.note ? '<br><small>'+esc(data.note)+'</small>' : ''}</p>` +
        (files.map((f,i) => `<details data-file="${i}" data-archive-path="${esc(f.path)}" ${(opened ? opened.has(f.path) : i === 0) ? 'open' : ''}><summary><code>${esc(f.path)}</code> <span>${(f.changes || []).length}행</span></summary>
          ${f.functions?.length ? '<p>'+esc(f.functions.join(' · '))+'</p>' : ''}<div class="archive-lines"></div></details>`).join('') || '<p>이 기록에는 비교할 파일이 없습니다.</p>');
      for (const block of result.querySelectorAll('details')) {
        block.addEventListener('toggle', () => paintFile(block)); paintFile(block);
      }
    } catch (error) {
      if (detailJob === job) {
        detailVersion = null;
        result.textContent = '변경 줄을 불러오지 못했습니다. ' + error.message;
      }
    } finally { if (detailJob === job) detailJob = null; }
  }

  async function refresh() {
    if (!project || !root.isConnected || busy) return;
    const job = {}; busy = job;
    const p = params();
    if (cursors.at(-1)) p.set('before', cursors.at(-1));
    try {
      const data = await api('/api/history?' + p);
      if (busy !== job) return;
      const items = data.items || [];
      const state = data.status || {};
      const notes = [];
      if (state.error) notes.push('일부 기록을 갱신하지 못했습니다. ' + state.error);
      else if (state.state && !['idle','ready','ok','disabled'].includes(state.state)) notes.push('변경 이력을 확인하는 중…');
      if (!items.length && !notes.length) notes.push('보관된 변경 이력이 없습니다.');
      status.textContent = notes.join(' · ');
      next = data.nextCursor || null; version = data.version;
      pages.hidden = !next && cursors.length === 1;
      pages.querySelector('[data-page="newer"]').disabled = cursors.length === 1;
      pages.querySelector('[data-page="older"]').disabled = !next;
      const signature = JSON.stringify(items);
      if (signature !== rendered) {
        rendered = signature;
        const top = list.scrollTop, focused = list.contains(document.activeElement) ? document.activeElement : null;
        const wasInline = result.parentElement !== root;
        list.innerHTML = items.map(item => {
          const paths = item.files || [];
          return `<div class="history-item"><button type="button" class="archive-row" data-entry="${esc(item.id)}" aria-expanded="${selected === item.id}"${item.note ? ' title="'+esc(item.note)+'"' : ''}>
            <span class="archive-row-meta"><time>${esc(stamp(item.time))}${item.note ? ' 감지' : ''}</time><b>${esc(tools[item.lane] || item.lane)}</b>${item.sha ? '<code>'+esc(item.sha.slice(0,8))+'</code>' : ''}</span>
            <strong>${esc(item.title || '변경 기록')}</strong><span class="archive-path" title="${esc(paths.join('\n'))}">${esc(paths[0] || '')}${paths.length > 1 ? ' 외 '+(paths.length-1)+'개' : ''}</span></button></div>`;
        }).join('');
        if (selected) {
          if (wasInline && !rowFor(selected)) closeEntry();
          else {
            positionComparison();
            inspector.syncAnchor(root);
          }
        }
        list.scrollTop = top;
        if (focused?.isConnected) focused.focus({preventScroll:true});
        else if (focused?.dataset.entry) rowFor(focused.dataset.entry)?.focus({preventScroll:true});
      }
      if (selected && !detailJob && detailVersion !== version) await openEntry(selected, {live:true});
    } catch (error) {
      if (busy === job) status.textContent = '보관 기록을 불러오지 못했습니다. ' + error.message;
    } finally { if (busy === job) busy = null; }
  }
  list.addEventListener('click', event => {
    const row = event.target.closest('[data-entry]');
    const id = row?.dataset.entry;
    if (id && id === selected) closeEntry();
    else if (id) {
      openEntry(id);
      const scope = {project,id};
      if (classId) scope.class = classId;
      inspector.select(scope, row.querySelector('strong').textContent, place => reveal(id,place), {owner:root, findRow:() => rowFor(id)});
    }
  });
  result.addEventListener('click', event => {
    if (!event.target.closest('[data-close-entry]')) return;
    const row = rowFor(selected);
    closeEntry(); row?.focus({preventScroll:true});
  });
  pages.addEventListener('click', event => {
    const dir = event.target.closest('[data-page]')?.dataset.page;
    if (dir === 'older' && next) cursors.push(next);
    else if (dir === 'newer' && cursors.length > 1) cursors.pop();
    else return;
    busy = null; closeEntry(); list.scrollTop = 0; refresh();
  });
  return {mount, refresh, clear, openEntry, reveal};
}
