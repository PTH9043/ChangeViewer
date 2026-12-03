(() => {
  'use strict';
  const select = document.getElementById('textSize');
  const key = 'changeviewer.textSize';
  const migrated = 'changeviewer.textSize.v2_100';
  try {
    let saved = localStorage.getItem(key);
    if (!localStorage.getItem(migrated)) {
      if (!saved || saved === '150') { saved = '100'; localStorage.setItem(key, saved); }
      localStorage.setItem(migrated, '1');
    }
    if (Array.from(select.options).some(option => option.value === saved)) select.value = saved;
  } catch { /* 로컬 저장소를 사용할 수 없어도 이 창에서 조절할 수 있다. */ }

  function apply() {
    document.documentElement.style.setProperty('--text-scale', String(Number(select.value) / 100));
  }
  apply();
  select.addEventListener('change', () => {
    apply();
    try { localStorage.setItem(key, select.value); } catch { /* 이 창에 적용한 값은 유지한다. */ }
    window.dispatchEvent(new Event('resize'));
  });
})();
