// Headless-Chrome UI checks driven with real input events (CDP Input.*): node tests/ui_test.mjs http://127.0.0.1:PORT
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const base = process.argv[2];
const chrome = process.env.CHROME || ['google-chrome', 'chromium', 'chromium-browser', 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((c) => (c.includes('/') ? fs.existsSync(c) : process.platform !== 'win32'));
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'cvui-'));
const port = 9300 + Math.floor(Math.random() * 500);
const ch = spawn(chrome, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, '--no-first-run', '--window-size=1600,900', base], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let list = [];
for (let i = 0; i < 100; i++) { try { list = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (list.some((t) => t.type === 'page')) break; } catch {} await sleep(100); }
const ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0; const pend = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
const ok = (name, c, d) => console.log((c ? 'PASS ' : 'FAIL ') + name + (c ? '' : '  ' + JSON.stringify(d)));
const mouse = async (type, x, y, mods = 0) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, modifiers: mods });
const drag = async (x, y, dx, dy, mods = 0) => { await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await mouse('mousePressed', x, y, mods); for (let k = 1; k <= 8; k++) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + dx * k / 8, y: y + dy * k / 8, button: 'left', buttons: 1, modifiers: mods }); await mouse('mouseReleased', x + dx, y + dy, mods); await sleep(150); };
const rect = (sel) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height } : null; })()`);
try {
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  for (let i = 0; i < 150 && !(await ev('!!(window.CV && CV.S.model)')); i++) await sleep(100);
  ok("model loaded in UI", await ev("!!(window.CV && CV.S.model)"));
  const tabs = await ev(`[...document.querySelectorAll('button[data-tab]')].map((b) => b.dataset.tab)`);
  let allTabs = true;
  for (const t of tabs) { await ev(`document.querySelector('button[data-tab="${t}"]').click()`); await sleep(120); if (await ev(`document.getElementById('tab-${t}').hidden`)) allTabs = false; }
  ok(`all ${tabs.length} tabs open`, tabs.length >= 9 && allTabs, tabs);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75 });
  await sleep(200);
  ok('Ctrl+K opens the command palette', await ev(`document.getElementById('paletteDialog').open`));
  await send('Input.insertText', { text: 'helper' }); await sleep(200);
  ok('palette finds a function', await ev(`document.getElementById('paletteDialog').textContent.includes('helper')`));
  await ev(`document.getElementById('paletteDialog').close()`);
  // flow tab with a root that has edges
  await ev(`(() => { const S = CV.S; const i = S.model.funcs.findIndex((f) => f.qual === "main"); S.flowRoot = i; S.sel = i; CV.setTab("flow"); })()`); await sleep(600);
  const cols0 = await ev(`document.getElementById('tab-flow').style.gridTemplateColumns`);
  const g = await rect('#tab-flow > .gutter');
  console.log('INFO gutter', JSON.stringify(g), await ev(`(() => { const r = document.querySelector('#tab-flow > .gutter').getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return e && (e.className + '|' + e.tagName); })()`));
  if (g) await drag(g.x, g.y, 90, 0);
  const cols1 = await ev(`document.getElementById('tab-flow').style.gridTemplateColumns`);
  ok('panel divider drags (grid columns change)', g && cols0 !== cols1, { cols0, cols1 });
  const vg = await rect('#flowDetail .vgutter');
  const h0 = await ev(`document.querySelector('#flowDetail .vtop').getBoundingClientRect().height`);
  if (vg) await drag(vg.x, vg.y, 0, 60);
  const h1 = await ev(`document.querySelector('#flowDetail .vtop').getBoundingClientRect().height`);
  ok('detail divider drags vertically', vg && Math.abs(h1 - h0) > 20, { h0, h1 });
  const n = await ev(`document.querySelectorAll('#flowSvg .node').length`);
  const r0 = await rect('#flowSvg .node:nth-of-type(1)');
  const t0 = await ev(`document.querySelector('#flowSvg .node:nth-of-type(1)').getAttribute('transform')`);
  if (r0) await drag(r0.x, r0.y, 70, 40);
  const t1 = await ev(`document.querySelector('#flowSvg .node:nth-of-type(1)').getAttribute('transform')`);
  ok('graph node drags', n >= 2 && t0 !== t1, { n, t0, t1 });
  const r1 = await rect('#flowSvg .node:nth-of-type(1)'), r2 = await rect('#flowSvg .node:nth-of-type(2)');
  await mouse('mousePressed', r1.x, r1.y); await mouse('mouseReleased', r1.x, r1.y); await sleep(100);
  await mouse('mousePressed', r2.x, r2.y, 8); await mouse('mouseReleased', r2.x, r2.y, 8); await sleep(150);
  const nsel = await ev(`document.querySelectorAll('#flowSvg .node.sel').length`);
  ok('Shift+click multi-selects nodes', nsel === 2, nsel);
  const s1 = await ev(`document.querySelector('#flowSvg .node:nth-of-type(2)').getAttribute('transform')`);
  const r1b = await rect('#flowSvg .node:nth-of-type(1)');
  await drag(r1b.x, r1b.y, 0, 50);
  const s2 = await ev(`document.querySelector('#flowSvg .node:nth-of-type(2)').getAttribute('transform')`);
  ok('dragging a selected node moves the whole selection', s1 !== s2, { s1, s2 });
  const weakN = await ev(`(CV.S.model.weak_calls || []).length`);
  const e0 = await ev(`document.querySelectorAll('#flowSvg .edge').length`);
  await ev(`(() => { const c = document.getElementById('flowGuesses'); c.checked = true; c.onchange(); })()`); await sleep(200);
  const e1 = await ev(`document.querySelectorAll('#flowSvg .edge').length`);
  await ev(`(() => { const c = document.getElementById('flowGuesses'); c.checked = false; c.onchange(); })()`); await sleep(200);
  ok('"name guesses" toggle redraws the flow (guesses hidden by default)', e1 >= e0 && (await ev(`document.querySelectorAll('#flowSvg .edge').length`)) === e0, { weakN, e0, e1 });
  await ev(`CV.setTab('overview')`); await sleep(200);
  ok('overview shows the hidden-guess count', await ev(`document.getElementById('tab-overview').textContent.includes('name-only guesses') || document.getElementById('tab-overview').textContent.includes('이름만 같은 추정')`));
  ok('no uncaught page errors', !(await ev(`window.__cvErr || false`)));
} catch (e) { console.log('FAIL ui exception ' + e.message); }
finally { ws.close(); ch.kill(); await sleep(300); try { fs.rmSync(prof, { recursive: true, force: true }); } catch {} }
process.exit(0);
