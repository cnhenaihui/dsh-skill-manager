// 用 CDP 驱动 headless Chrome：截总览 → 点簇展开 → 点节点开抽屉 → 切卡片流。
// 用法：node .design/click-shot.mjs <html相对路径> <输出前缀相对路径> [宽] [高]
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const port = 9333;
const [htmlRel, outPrefix, w = '1600', h = '1400'] = process.argv.slice(2);
const html = new URL('file:///' + path.resolve(htmlRel).replace(/\\/g, '/')).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const proc = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
  `--window-size=${w},${h}`, `--remote-debugging-port=${port}`,
  '--user-data-dir=' + path.resolve('.design/.chrome-profile'), 'about:blank',
], { stdio: 'ignore' });

let targets;
for (let i = 0; i < 40; i++) {
  try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); break; } catch { await sleep(300); }
}
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0; const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
};
await new Promise((r) => { ws.onopen = r; });
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: html });
await sleep(2600);

const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.resolve(outPrefix + name), Buffer.from(r.data, 'base64'));
  console.log('shot', name);
};
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  return r && r.result && r.result.value;
};

await shot('-overview.png');
// 点第一个簇球
await ev(`(() => { const g = document.querySelector('.skm-cluster-bubble'); if (g) g.dispatchEvent(new MouseEvent('click', { bubbles: true })); return !!g; })()`);
await sleep(700);
await shot('-zoom.png');
// 点簇内第一个节点 → 抽屉
await ev(`(() => { const g = document.querySelector('.skm-node'); if (g) g.dispatchEvent(new MouseEvent('click', { bubbles: true })); return !!g; })()`);
await sleep(900);
await shot('-drawer.png');
// 关抽屉，切卡片
await ev(`(() => { const v = document.querySelector('.skm-drawer-veil'); if (v) v.dispatchEvent(new MouseEvent('click', { bubbles: true })); return !!v; })()`);
await sleep(400);
await ev(`(() => { const b = [...document.querySelectorAll('.skm-viewswitch button')].find((x) => x.textContent.includes('卡片')); if (b) b.click(); return !!b; })()`);
await sleep(600);
await shot('-cards.png');

ws.close();
proc.kill();
