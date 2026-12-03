// 자동 둘러보기: server.py --tour로 시작하면 주요 화면을 차례로 보여 준다(데모 영상 녹화용).
// 명령 팔레트가 아니라 서버 플래그로만 켜진다. 사용자의 저장소를 바꾸는 동작(기준 저장·빌드)은 하지 않는다.
(() => {
  'use strict';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (id) => document.getElementById(id);
  let caption = null;

  function say(step, text, sub) {
    if (!caption) {
      caption = document.createElement('div');
      caption.id = 'cvTourCaption';
      document.body.appendChild(caption);
    }
    caption.innerHTML = `<span class="step">${step}</span>${text}${sub ? `<small>${sub}</small>` : ''}`;
    caption.style.opacity = '1';
  }

  async function until(check, timeout = 15000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try { if (check()) return true; } catch { /* 아직 준비 중 */ }
      await sleep(150);
    }
    return false;
  }

  function app() { return window.CV_APP; }
  function st() { return app().state; }

  async function waitTimeline() {
    await until(() => st().project && st().nodes && st().nodes.length > 0, 20000);
    await sleep(600);
  }

  async function pickProject(match) {
    const p = st().projects.find((x) => match.test(x.name) || match.test(x.root));
    if (!p) return null;
    if (st().project?.id !== p.id) {
      $('projectSelect').value = p.id;
      $('projectSelect').dispatchEvent(new Event('change', { bubbles: true }));
      await until(() => st().project?.id === p.id);
    }
    await waitTimeline();
    return p;
  }

  function clickView(v) {
    const b = document.querySelector(`#changeViews [data-view="${v}"]`);
    if (b && !b.hidden) b.click();
  }

  async function selectWorktree() {
    const wt = st().nodes.find((n) => n.id === 'git:worktree');
    if (wt) app().userSelectNode(wt.id, { reveal: true });
    await until(() => st().changes && st().selNode === 'git:worktree');
    await sleep(500);
  }

  async function openFirstFile(ext) {
    const files = (st().changes && st().changes.files) || [];
    const f = files.find((x) => !ext || x.path.endsWith(ext)) || files[0];
    if (!f) return;
    app().setView('diff');
    await app().selectFile(f.path);
    await until(() => document.querySelector('#diffBody table.diff'));
  }

  async function typeInto(input, text) {
    input.value = '';
    for (const ch of text) {
      input.value += ch;
      await sleep(18);
    }
  }

  async function run() {
    if (!await until(() => window.CV_APP && window.CV_TOUR !== undefined, 20000) || !window.CV_TOUR) return;
    await waitTimeline();
    say('▶', 'ChangeViewer 데모', '로컬 전용 변경 리뷰 도구 · C++뿐 아니라 어떤 언어의 Git 저장소에서나');
    await sleep(4500);
    const total = 7;
    let n = 0;
    const step = () => `${++n}/${total}`;

    // 1) 저장소 열기
    say(step(), '어떤 언어의 Git 저장소든 경로만 넣으면 열립니다', 'Python · JavaScript/TypeScript · C/C++ · C# · Java · Go · Rust');
    const js = st().projects.find((x) => /js|web|node/i.test(x.name));
    $('openRepoBtn').click();
    await sleep(500);
    await typeInto($('openRepoPath'), js ? js.root : '');
    await sleep(900);
    if (js) {
      $('openRepoOk').click();
      await until(() => st().project?.id === js.id, 8000);
    } else {
      $('openRepoCancel').click();
    }
    await waitTimeline();
    await sleep(1200);

    // 2) 지금 작업의 변경 관계도
    say(step(), '커밋하지 않은 지금 작업을 클래스 단위로 묶어 보여 줍니다', '변경 관계도: 바뀐 줄이 속한 클래스·메서드와 상속·멤버 관계');
    await selectWorktree();
    clickView('graph');
    await sleep(5200);

    // 3) 파일 비교 + 구문 강조
    say(step(), '파일별 좌우 비교 · 구문 강조', 'highlight.js로 언어별 색을 입힌 diff');
    await openFirstFile('.ts');
    await sleep(5200);

    // 4) AI 편집 기록
    const ai = [...st().nodes].reverse().find((x) => x.lane && x.lane !== 'git' && x.id !== 'git:worktree' && x.kind !== 'worktree');
    if (ai) {
      say(step(), 'AI 에이전트(Claude·Codex·Gemini)가 고친 부분을 요청 단위로 구분합니다', `「${(ai.title || ai.label || '').slice(0, 60)}」 · 데모용 기록`);
      app().userSelectNode(ai.id, { reveal: true });
      await until(() => st().changes && st().selNode === ai.id);
      await sleep(700);
      await openFirstFile();
      await sleep(4800);
    } else {
      say(step(), '커밋 이력을 시간순으로 따라갑니다', '노드 타임라인');
      app().switchHistoryView(true);
      await sleep(4500);
    }

    // 5) 전체 클래스 구조(TypeScript)
    say(step(), '저장소 전체 클래스 구조 — tree-sitter로 언어와 상관없이 분석', 'TypeScript/JavaScript: 클래스 · 인터페이스 · 상속 · 멤버');
    clickView('structure');
    app().refreshProjectView();
    await sleep(5500);

    // 6) Python 저장소: 구조 + 종속 관계
    const py = await pickProject(/py/i);
    if (py) {
      say(step(), 'Python 저장소도 같은 화면 — 상속·구성(self.x = Foo()) 관계', 'tree-sitter가 없으면 표준 라이브러리 ast로 대신 분석');
      clickView('structure');
      app().refreshProjectView();
      await sleep(4200);
      clickView('deps');
      app().refreshProjectView();
      await sleep(4200);
    }

    // 7) C++ 저장소
    const cpp = await pickProject(/cpp|c\+\+|native/i);
    if (cpp) {
      say(step(), 'C++ 저장소는 기존 정밀 분석기를 그대로 사용', '변경 관계도 · 빌드 도구 자동 감지(CMake/MSBuild/npm/pytest/cargo/go)');
      await selectWorktree();
      clickView('graph');
      await sleep(5200);
    }
    say('✓', 'ChangeViewer — 로컬 전용 · 어떤 프로젝트에서나 쓰는 변경 리뷰 도구', 'github.com/PTH9043/ChangeViewer');
    await sleep(4000);
    document.title = 'ChangeViewer Demo (done)';
  }

  window.addEventListener('load', () => { run().catch((e) => console.error('tour', e)); });
})();
