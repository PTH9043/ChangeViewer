// UI timing on a real repository: node tests/ui_perf.mjs http://127.0.0.1:PORT
// Measures model load + index build, each tab's first render, and the worst flow graph (depth 6, both directions).
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const base = process.argv[2];
const chrome = process.env.CHROME || 'google-chrome';
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'cvperf-'));
const port = 9800 + Math.floor(Math.random() * 100);
const ch = spawn(chrome, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, '--no-first-run', '--window-size=1600,900', base], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let list = [];
for (let i = 0; i < 100; i++) { try { list = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (list.some((t) => t.type === 'page')) break; } catch {} await sleep(100); }
const ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0; const pend = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => { const m = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }); if (m.result?.exceptionDetails) console.error("EXC", JSON.stringify(m.result.exceptionDetails).slice(0, 600)); return m.result?.result?.value; };
try {
  await send('Runtime.enable');
  for (let i = 0; i < 300 && !(await ev('!!(window.CV && CV.S.model)')); i++) await sleep(100);
  const r = await ev(`(async () => {
    const out = {};
    let t = performance.now(); await CV.loadModel(); out.loadModel_ms = +(performance.now() - t).toFixed(1);
    out.funcs = CV.S.model.funcs.length; out.calls = CV.S.model.calls.length;
    for (const tab of [...document.querySelectorAll('button[data-tab]')].map((b) => b.dataset.tab)) {
      t = performance.now(); CV.setTab(tab); await new Promise((r) => requestAnimationFrame(() => r())); out['tab_' + tab + '_ms'] = +(performance.now() - t).toFixed(1);
    }
    let best = 0, bi = 0; for (const [k, v] of CV.S.callees) if (v.length > best) { best = v.length; bi = k; }
    CV.S.flowRoot = bi; CV.setTab('flow'); document.getElementById('flowDepth').value = '6'; document.getElementById('flowDir').value = 'both';
    const runs = []; for (let i = 0; i < 5; i++) { t = performance.now(); CV.drawFlow(); runs.push(performance.now() - t); }
    out.flow_root = CV.S.model.funcs[bi].qual; out.flow_nodes = document.querySelectorAll('#flowSvg .node').length;
    out.flow_draw_ms = runs.map((x) => +x.toFixed(1));
    return out;
  })()`);
  console.log(JSON.stringify(r, null, 1));
} finally { ws.close(); ch.kill(); }
