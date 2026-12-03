'use strict';

// '관계도 크게': 위쪽 이력·왼쪽 파일 목록을 접는다. 프로젝트 보기(구조·종속 관계도)에서만 적용된다.
function toggleWideDiagram() {
  const on = document.body.classList.toggle('cv-wide');
  document.querySelectorAll('[data-action=wide]').forEach(b => b.setAttribute('aria-pressed', String(on)));
  return on;
}

/* 관계도 공통 조작.
   - 배경이나 상자를 누른 채 끌면 가로·세로로 이동한다(5px 미만으로 움직이면 원래 클릭으로 처리한다).
   - 가운데 버튼으로 끌어도 이동한다.
   - Ctrl+휠은 커서가 가리키는 지점을 고정한 채 확대·축소한다.
   zoomBy(factor)는 화면별 배율을 바꾸고, 바꾸지 못했으면 false를 돌려준다. */
function attachPanZoom(scroller, {zoomBy}) {
  let drag = null, suppressClick = false;
  // 상위 요소의 CSS zoom(글자 배율)이 있어도 포인터 이동량을 스크롤 단위로 맞춘다.
  const ratio = () => {
    const rect = scroller.getBoundingClientRect();
    return rect.width ? scroller.clientWidth / rect.width : 1;
  };
  scroller.classList.add('pannable');

  scroller.addEventListener('mousedown', ev => { if (ev.button === 1) ev.preventDefault(); });  // 자동 스크롤 끄기
  scroller.addEventListener('pointerdown', ev => {
    if ((ev.button !== 0 && ev.button !== 1) || ev.target.closest('input,select,textarea,summary,label,[contenteditable]')) return;
    const rect = scroller.getBoundingClientRect(), k = ratio();
    // 스크롤 막대를 누른 경우는 브라우저 기본 동작에 맡긴다.
    if ((ev.clientX - rect.left) * k > scroller.clientWidth || (ev.clientY - rect.top) * k > scroller.clientHeight) return;
    drag = {id:ev.pointerId, x:ev.clientX, y:ev.clientY, left:scroller.scrollLeft, top:scroller.scrollTop, k, moved:false};
  });
  scroller.addEventListener('pointermove', ev => {
    if (!drag || ev.pointerId !== drag.id) return;
    const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 5) return;
      drag.moved = true;
      scroller.setPointerCapture(ev.pointerId);
      scroller.classList.add('panning');
      window.getSelection()?.removeAllRanges();
    }
    scroller.scrollLeft = drag.left - dx * drag.k;
    scroller.scrollTop = drag.top - dy * drag.k;
  });
  const end = ev => {
    if (!drag || ev.pointerId !== drag.id) return;
    if (drag.moved) {
      // 끌기를 마친 직후의 클릭은 상자 선택으로 처리하지 않는다.
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
      scroller.classList.remove('panning');
    }
    drag = null;
  };
  scroller.addEventListener('pointerup', end);
  scroller.addEventListener('pointercancel', end);
  scroller.addEventListener('click', ev => {
    if (!suppressClick) return;
    suppressClick = false;
    ev.stopPropagation(); ev.preventDefault();
  }, true);

  // 확대·축소 뒤에도 기준점(커서 또는 화면 가운데)이 같은 내용을 가리키게 스크롤을 맞춘다.
  function zoomAt(factor, clientX, clientY) {
    const rect = scroller.getBoundingClientRect(), k = ratio();
    const px = clientX == null ? scroller.clientWidth / 2 : (clientX - rect.left) * k;
    const py = clientY == null ? scroller.clientHeight / 2 : (clientY - rect.top) * k;
    const fx = (scroller.scrollLeft + px) / Math.max(1, scroller.scrollWidth);
    const fy = (scroller.scrollTop + py) / Math.max(1, scroller.scrollHeight);
    if (zoomBy(factor) === false) return;
    scroller.scrollLeft = fx * scroller.scrollWidth - px;
    scroller.scrollTop = fy * scroller.scrollHeight - py;
  }
  scroller.addEventListener('wheel', ev => {
    if (!ev.ctrlKey) return;
    ev.preventDefault();
    zoomAt(ev.deltaY < 0 ? 1.15 : 1 / 1.15, ev.clientX, ev.clientY);
  }, {passive:false});
  return {zoomAt};
}
