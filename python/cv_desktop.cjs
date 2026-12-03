// ChangeViewer용 독립 창과 설정을 유지한다. 창을 닫으면 연결된 로컬 백엔드 서버도 함께 종료한다.
const {app, BrowserWindow} = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function localURL(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
        !url.username && !url.password && url.pathname === '/' && !url.search &&
        ['', '#graph', '#diagram', '#structure', '#runtime', '#deps', '#protocol'].includes(url.hash)) return url.href;
  } catch { /* 로컬 뷰어 주소만 허용한다. */ }
  return null;
}

const url = process.argv.map(localURL).find(Boolean);
const initialSecret = String(process.env.CV_SHUTDOWN_SECRET || '');
// 선택 환경 변수(데모 녹화·자동화용)
// CV_WINDOW_SIZE=1600x900  최대화하지 않고 이 크기로 연다
// CV_DISABLE_GPU=1         하드웨어 가속을 끈다(화면 녹화 도구가 검은 화면을 잡는 경우)
// CV_WINDOW_TITLE=...      창 제목을 고정한다(ffmpeg gdigrab title= 녹화용)
// CV_REMOTE_DEBUGGING_PORT=9333  127.0.0.1에서만 쓰는 DevTools 원격 디버깅 포트를 연다
const fixedSize = /^(\d{3,5})x(\d{3,5})$/.exec(String(process.env.CV_WINDOW_SIZE || '').trim());
if (process.env.CV_DISABLE_GPU === '1') {
  app.disableHardwareAcceleration();
  // Windows: DirectComposition 창은 GDI 캡처(ffmpeg gdigrab title=)에서 검게 나온다.
  app.commandLine.appendSwitch('disable-direct-composition');
}
if (/^\d{4,5}$/.test(String(process.env.CV_REMOTE_DEBUGGING_PORT || ''))) {
  app.commandLine.appendSwitch('remote-debugging-port', String(process.env.CV_REMOTE_DEBUGGING_PORT));
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
}

if (!url) { console.error('ChangeViewer 로컬 서버 주소를 확인해 주세요.'); app.quit(); }
else {
  app.setName('ChangeViewer');
  const profile = app.commandLine.getSwitchValue('user-data-dir') || path.join(app.getPath('appData'), 'ChangeViewer');
  fs.mkdirSync(profile, {recursive:true});
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  if (!app.requestSingleInstanceLock({url, reload:process.argv.includes('--reload'), shutdownSecret:initialSecret})) {
    app.quit();
  } else {
    let window = null;
    let requested = url;
    let shutdownSecret = initialSecret;
    let shutdownSent = false;

    function shutdownBackendAndQuit() {
      if (shutdownSent) return;
      shutdownSent = true;
      if (!shutdownSecret || !requested) {
        app.quit();
        return;
      }
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        app.quit();
      };
      const timer = setTimeout(done, 1200);
      try {
        const target = new URL(requested);
        const req = http.request({
          hostname: '127.0.0.1',
          port: Number(target.port),
          path: '/api/app/shutdown',
          method: 'POST',
          headers: {
            'Host': `127.0.0.1:${target.port}`,
            'X-CV-Shutdown': shutdownSecret,
            'Content-Length': '0',
          },
          timeout: 1000,
        }, res => {
          res.resume();
          res.on('end', () => { clearTimeout(timer); done(); });
        });
        req.on('error', () => { clearTimeout(timer); done(); });
        req.on('timeout', () => { req.destroy(); clearTimeout(timer); done(); });
        req.end();
      } catch {
        clearTimeout(timer);
        done();
      }
    }

    function present() {
      if (!window || window.isDestroyed()) return;
      const active = window.isFocused();
      if (!active) window.setFocusable(false);
      if (!window.isVisible()) window.showInactive();
      if (window.isMinimized()) window.restore();
      if (!fixedSize && !window.isMaximized()) window.maximize();
      if (!active) window.setFocusable(true);
    }

    async function open(target, reload=false) {
      requested = target;
      if (!window) return;
      try {
        const current = window.webContents.getURL();
        if (reload && current === target) {
          window.webContents.reloadIgnoringCache();
        } else if (reload && current.split('#')[0] === target.split('#')[0]) {
          await window.loadURL(target);
          window.webContents.reloadIgnoringCache();
        } else if (current !== target) {
          await window.loadURL(target);
        }
        if (window && requested === target) present();
      } catch (error) { console.error('ChangeViewer 화면을 열 수 없습니다.', error.message); }
    }

    app.on('second-instance', (_event, _argv, _cwd, data) => {
      const target = localURL(data?.url);
      if (data?.shutdownSecret) shutdownSecret = String(data.shutdownSecret);
      if (target) open(target, data.reload === true);
    });

    app.whenReady().then(() => {
      app.setAppUserModelId('ChangeViewer.Desktop');
      window = new BrowserWindow({
        show: false,
        ...(fixedSize ? {width: Number(fixedSize[1]), height: Number(fixedSize[2]), center: true} : {}),
        focusable: false,
        backgroundColor: '#0B1120',
        autoHideMenuBar: true,
        title: (process.env.CV_WINDOW_TITLE || '').trim() || 'ChangeViewer',
        webPreferences: {
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true,
          backgroundThrottling: false,
        },
      });
      window.removeMenu();
      const fixedTitle = (process.env.CV_WINDOW_TITLE || '').trim();
      if (fixedTitle) {  // 녹화 도구가 창 제목으로 창을 찾을 수 있게 고정한다.
        window.setTitle(fixedTitle);
        window.on('page-title-updated', (event) => event.preventDefault());
      }
      window.webContents.setWindowOpenHandler(() => ({action:'deny'}));
      window.webContents.on('will-navigate', (event, address) => {
        if (!localURL(address) || new URL(address).origin !== new URL(requested).origin) event.preventDefault();
      });
      window.on('closed', () => { window = null; });
      open(requested).then(() => {
        for (const delay of [1500, 4000]) setTimeout(() => {
          if (window && !window.isDestroyed() && (window.isMinimized() || !window.isVisible())) present();
        }, delay);
      });
    });

    app.on('window-all-closed', () => {
      shutdownBackendAndQuit();
    });
  }
}
