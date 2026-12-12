const $ = (id) => document.getElementById(id);
const store = chrome.storage.local;
const DAY = 86400000;

let ORDERS = {}, SENT = {}, QUEUE = [], CUSTOMERS = [], FILTERED = [];
let segFilter = 'all';
const selected = new Set();

// ---------------- 工具 ----------------
const fmtDate = (ms) => (ms ? new Date(ms).toLocaleDateString('zh-TW') : '-');
const money = (n) => 'NT$ ' + Math.round(n).toLocaleString('zh-TW');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 蝦皮後台 API 的金額常是「實際金額 × 100000」，用中位數判斷要不要換算
function amountScale(orders) {
  const vals = orders.filter((o) => o.source === 'capture' && o.amountRaw > 0).map((o) => o.amountRaw).sort((a, b) => a - b);
  if (!vals.length) return 1;
  return vals[Math.floor(vals.length / 2)] >= 100000 ? 100000 : 1;
}

// ---------------- 分類 ----------------
function buildCustomers() {
  const orders = Object.values(ORDERS);
  const scale = amountScale(orders);
  const vipAmt = +$('vipAmt').value, vipCnt = +$('vipCnt').value, sleepDays = +$('sleepDays').value;
  const map = new Map();
  for (const o of orders) {
    const amt = o.source === 'import' ? o.amountRaw : o.amountRaw / scale;
    let c = map.get(o.buyerKey);
    if (!c) map.set(o.buyerKey, (c = { key: o.buyerKey, name: o.buyerName || o.buyerKey, id: o.buyerId, orders: [], total: 0 }));
    if (o.buyerName) c.name = o.buyerName;
    if (o.buyerId) c.id = o.buyerId;
    c.orders.push(o);
    c.total += amt || 0;
  }
  const now = Date.now();
  CUSTOMERS = [...map.values()].map((c) => {
    c.orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const last = c.orders[0];
    c.count = c.orders.length;
    c.last = last;
    c.lastAt = last.createdAt;
    c.items = [...new Set(c.orders.flatMap((o) => o.items || []))];
    const tags = [];
    if (c.count === 1) tags.push('new');
    if (c.count >= 2) tags.push('repeat');
    if (c.total >= vipAmt || c.count >= vipCnt) tags.push('vip');
    if (c.lastAt && now - c.lastAt > sleepDays * DAY) tags.push('sleep');
    // 最近一筆已送達，且是 30 天內的訂單 → 適合關心使用狀況、邀請評價
    if (last.delivered && (now - (last.deliveredSeenAt || last.createdAt || 0) < 30 * DAY)) tags.push('review');
    c.tags = tags;
    const s = SENT[c.key];
    c.lastSent = s && s.length ? s[s.length - 1].at : null;
    return c;
  }).sort((a, b) => b.total - a.total);
}

const SEGS = [
  ['all', '全部'], ['repeat', '回購客'], ['vip', 'VIP'], ['new', '新客'],
  ['review', '已送達・可催評價'], ['sleep', '沉睡客'],
];
const TAG_TEXT = { new: '新客', repeat: '回購', vip: 'VIP', sleep: '沉睡', review: '已送達' };

function applyFilter() {
  const q = $('search').value.trim().toLowerCase();
  const hide = $('hideSent').checked, days = +$('sentDays').value;
  const now = Date.now();
  FILTERED = CUSTOMERS.filter((c) =>
    (segFilter === 'all' || c.tags.includes(segFilter)) &&
    (!q || c.name.toLowerCase().includes(q) || c.items.some((i) => i.toLowerCase().includes(q))) &&
    !(hide && c.lastSent && now - c.lastSent < days * DAY));
}

function render() {
  buildCustomers();
  applyFilter();
  // 分類按鈕
  $('segs').innerHTML = SEGS.map(([k, t]) => {
    const n = k === 'all' ? CUSTOMERS.length : CUSTOMERS.filter((c) => c.tags.includes(k)).length;
    return `<span class="seg ${segFilter === k ? 'on' : ''}" data-k="${k}">${t}（${n}）</span>`;
  }).join('');
  // 統計
  const orders = Object.values(ORDERS);
  const repeat = CUSTOMERS.filter((c) => c.count >= 2).length;
  $('stats').innerHTML = [
    ['訂單', orders.length], ['客人', CUSTOMERS.length],
    ['回購客', repeat], ['回購率', CUSTOMERS.length ? Math.round((repeat / CUSTOMERS.length) * 100) + '%' : '-'],
    ['已送達', orders.filter((o) => o.delivered).length],
  ].map(([t, v]) => `<div class="stat">${t}<b>${v}</b></div>`).join('');
  // 表格（最多畫 500 列，避免卡）
  const rows = FILTERED.slice(0, 500).map((c) => `
    <tr>
      <td><input type="checkbox" data-k="${esc(c.key)}" ${selected.has(c.key) ? 'checked' : ''}></td>
      <td>${esc(c.name)}</td>
      <td>${c.tags.map((t) => `<span class="tag ${t}">${TAG_TEXT[t]}</span>`).join('')}</td>
      <td>${c.count}</td>
      <td>${money(c.total)}</td>
      <td>${fmtDate(c.lastAt)}</td>
      <td>${esc(c.last.statusText || '-')}</td>
      <td class="items">${esc(c.items.slice(0, 3).join('、'))}</td>
      <td>${fmtDate(c.lastSent)}</td>
    </tr>`).join('');
  $('tbody').innerHTML = rows || '<tr><td colspan="9" class="hint">還沒有資料，先到 ① 撈取訂單</td></tr>';
  $('pageInfo').textContent = `符合條件 ${FILTERED.length} 人${FILTERED.length > 500 ? '（只顯示前 500 人，全選或匯出時會包含全部）' : ''}，已勾選 ${selected.size} 人`;
  $('checkAll').checked = FILTERED.length > 0 && FILTERED.every((c) => selected.has(c.key));
  renderQueue();
}

// ---------------- 發送名單 ----------------
function fillTpl(tpl, c) {
  return tpl
    .replaceAll('{買家}', c.name)
    .replaceAll('{訂單數}', c.count)
    .replaceAll('{最後商品}', (c.last.items && c.last.items[0]) || '商品')
    .replaceAll('{最後訂單}', c.last.sn);
}

function renderQueue() {
  const left = QUEUE.filter((q) => !q.done).length;
  $('qInfo').textContent = QUEUE.length ? `名單 ${QUEUE.length} 人，未發送 ${left} 人` : '';
  $('queue').innerHTML = QUEUE.map((q, i) => `
    <div class="q ${q.done ? 'done' : ''}">
      <div class="who">${esc(q.name)}<div class="hint">${esc(q.campaign || '')}</div></div>
      <div class="msg">${esc(q.msg)}</div>
      <div>
        <button data-act="send" data-i="${i}" ${q.done ? 'disabled' : ''}>複製並開聊聊</button><br><br>
        <button data-act="done" data-i="${i}">${q.done ? '已發送 ✔' : '標記已發送'}</button>
      </div>
    </div>`).join('');
}

async function markSent(i) {
  const q = QUEUE[i];
  if (q.done) return;
  q.done = true;
  (SENT[q.key] ||= []).push({ at: Date.now(), campaign: q.campaign });
  await store.set({ queue: QUEUE, sent: SENT });
  render();
}

// ---------------- 撈取控制 ----------------
async function sellerTab() {
  const tabs = await chrome.tabs.query({ url: 'https://seller.shopee.tw/*' });
  return tabs.find((t) => t.active) || tabs[0];
}

async function refreshConn() {
  const t = await sellerTab();
  const el = $('conn');
  if (!t) { el.className = 'pill no'; el.textContent = '未偵測到蝦皮賣家中心分頁'; return null; }
  try {
    await chrome.tabs.sendMessage(t.id, { type: 'ping' });
    el.className = 'pill ok'; el.textContent = '✅ 已連上蝦皮賣家中心';
  } catch (_) {
    el.className = 'pill no'; el.textContent = '請重新整理蝦皮賣家中心分頁';
  }
  return t;
}

function renderCrawl(c) {
  const fill = $('barFill');
  if (!c) return;
  const max = +$('maxPages').value || 50;
  fill.style.width = Math.min(100, ((c.pages || 0) / max) * 100) + '%';
  if (!c.running) fill.style.width = '100%';
  fill.className = c.running ? 'run' : '';
  $('crawlMsg').textContent = c.msg || '';
  $('start').disabled = !!c.running;
}

// ---------------- Excel 匯入（蝦皮「我的銷售 → 匯出」） ----------------
function findCol(headers, words) {
  for (const w of words) { const i = headers.findIndex((h) => h.includes(w)); if (i >= 0) return i; }
  return -1;
}
async function importFile(file) {
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' });
  const headers = (rows[0] || []).map((h) => String(h).trim());
  const col = {
    sn: findCol(headers, ['訂單編號', 'Order ID']),
    buyer: findCol(headers, ['買家帳號', '買家用戶名稱', 'Username (Buyer)', '買家']),
    status: findCol(headers, ['訂單狀態', 'Order Status']),
    created: findCol(headers, ['訂單成立日期', '訂單成立時間', 'Order Creation Date']),
    amount: findCol(headers, ['買家總支付金額', '訂單總金額', '訂單小計', 'Grand Total', 'Total Amount']),
    item: findCol(headers, ['商品名稱', 'Product Name']),
  };
  if (col.sn < 0 || col.buyer < 0) throw new Error(`${file.name}：找不到「訂單編號」或「買家帳號」欄位`);
  const bySn = new Map();
  for (const r of rows.slice(1)) {
    const sn = String(r[col.sn] || '').trim();
    if (!sn) continue;
    let o = bySn.get(sn);
    if (!o) {
      const status = col.status >= 0 ? String(r[col.status]) : '';
      const created = col.created >= 0 ? r[col.created] : '';
      bySn.set(sn, (o = {
        sn, buyerKey: String(r[col.buyer]).trim(), buyerName: String(r[col.buyer]).trim(), buyerId: '',
        amountRaw: col.amount >= 0 ? Number(String(r[col.amount]).replace(/[^\d.]/g, '')) || 0 : 0,
        createdAt: created instanceof Date ? created.getTime() : Date.parse(String(created).replace(/-/g, '/')) || null,
        statusText: status, delivered: /已送達|已完成|completed|delivered/i.test(status),
        items: [], source: 'import',
      }));
    }
    if (col.item >= 0 && r[col.item] && o.items.length < 5) o.items.push(String(r[col.item]));
  }
  return [...bySn.values()];
}

// ---------------- 事件 ----------------
async function loadAll() {
  const d = await store.get(['orders', 'sent', 'queue', 'crawl', 'settings']);
  ORDERS = d.orders || {}; SENT = d.sent || {}; QUEUE = d.queue || [];
  const s = d.settings || {};
  for (const k of ['vipAmt', 'vipCnt', 'sleepDays', 'chatUrl', 'sentDays']) if (s[k] != null) $(k).value = s[k];
  if (s.notify != null) $('notify').checked = s.notify;
  if (s.tpl) $('tpl').value = s.tpl;
  renderCrawl(d.crawl);
  render();
}

async function saveSettings() {
  const s = { notify: $('notify').checked, tpl: $('tpl').value };
  for (const k of ['vipAmt', 'vipCnt', 'sleepDays', 'chatUrl', 'sentDays']) s[k] = $(k).value;
  await store.set({ settings: s });
}

$('start').onclick = async () => {
  const t = await refreshConn();
  if (!t) return alert('請先在另一個分頁打開蝦皮賣家中心「我的銷售」頁面');
  try {
    await chrome.tabs.sendMessage(t.id, { type: 'startCrawl', maxPages: +$('maxPages').value });
    await chrome.tabs.update(t.id, { active: true }); // 讓蝦皮分頁保持在前景，翻頁比較穩
  } catch (_) { alert('連不上蝦皮分頁，請重新整理該分頁後再試'); }
};
$('stop').onclick = async () => { const t = await sellerTab(); if (t) chrome.tabs.sendMessage(t.id, { type: 'stopCrawl' }).catch(() => {}); };

$('xlsx').onchange = async (e) => {
  let all = [];
  try { for (const f of e.target.files) all = all.concat(await importFile(f)); }
  catch (err) { return alert(err.message); }
  await chrome.runtime.sendMessage({ type: 'importOrders', orders: all });
  alert(`匯入 ${all.length} 筆訂單`);
  e.target.value = '';
};

$('segs').onclick = (e) => { const k = e.target.dataset.k; if (k) { segFilter = k; render(); } };
for (const id of ['search', 'hideSent', 'sentDays']) $(id).oninput = () => { saveSettings(); render(); };
for (const id of ['vipAmt', 'vipCnt', 'sleepDays', 'notify', 'chatUrl', 'tpl']) $(id).onchange = () => { saveSettings(); render(); };

$('tbody').onchange = (e) => {
  const k = e.target.dataset.k; if (!k) return;
  e.target.checked ? selected.add(k) : selected.delete(k);
  $('pageInfo').textContent = `符合條件 ${FILTERED.length} 人，已勾選 ${selected.size} 人`;
};
$('checkAll').onchange = (e) => { for (const c of FILTERED) e.target.checked ? selected.add(c.key) : selected.delete(c.key); render(); };

$('addQueue').onclick = async () => {
  const tpl = $('tpl').value, campaign = $('campaign').value.trim();
  const inQ = new Set(QUEUE.filter((q) => !q.done).map((q) => q.key));
  const picked = CUSTOMERS.filter((c) => selected.has(c.key) && !inQ.has(c.key));
  if (!picked.length) return alert('請先在 ② 勾選客人');
  for (const c of picked) QUEUE.push({ key: c.key, name: c.name, id: c.id, msg: fillTpl(tpl, c), campaign, done: false });
  selected.clear();
  await store.set({ queue: QUEUE });
  render();
  if (picked.length > 50) alert('提醒：一天大量發送聊聊，容易被蝦皮判定為廣告騷擾，建議分批、每天不要太多。');
};
$('clearQueue').onclick = async () => { if (confirm('清空發送名單？（發送紀錄會保留）')) { QUEUE = []; await store.set({ queue: QUEUE }); render(); } };

$('queue').onclick = async (e) => {
  const i = e.target.dataset.i; if (i == null) return;
  const q = QUEUE[+i];
  if (e.target.dataset.act === 'send') {
    await navigator.clipboard.writeText(q.msg);
    const url = $('chatUrl').value.replaceAll('{buyerId}', q.id || '').replaceAll('{買家}', encodeURIComponent(q.name));
    chrome.tabs.create({ url });
    e.target.textContent = `已複製！在聊聊搜尋「${q.name}」貼上送出`;
  } else if (e.target.dataset.act === 'done') await markSent(+i);
};

$('exportCsv').onclick = () => {
  const head = ['買家', '分類', '訂單數', '累積金額', '最後下單', '最近狀態', '買過的商品', '上次發送'];
  const lines = FILTERED.map((c) => [c.name, c.tags.map((t) => TAG_TEXT[t]).join('/'), c.count, Math.round(c.total), fmtDate(c.lastAt), c.last.statusText, c.items.join('、'), fmtDate(c.lastSent)]);
  const csv = '﻿' + [head, ...lines].map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `客人名單_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
};

$('dumpSamples').onclick = async () => {
  const { samples = [] } = await store.get('samples');
  if (!samples.length) return alert('還沒有擷取樣本：先到蝦皮「我的銷售」頁面瀏覽一下');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(samples, null, 2)], { type: 'application/json' }));
  a.download = 'shopee-samples.json';
  a.click();
  alert('提醒：樣本裡含有買家資料，傳給別人前請先把姓名、電話、地址遮掉。');
};
$('clearAll').onclick = async () => { if (confirm('確定清除所有訂單、名單、發送紀錄？')) { await store.clear(); location.reload(); } };

chrome.storage.onChanged.addListener((ch) => {
  if (ch.crawl) renderCrawl(ch.crawl.newValue);
  if (ch.orders) { ORDERS = ch.orders.newValue || {}; clearTimeout(window.__rt); window.__rt = setTimeout(render, 400); }
});

loadAll();
refreshConn();
setInterval(refreshConn, 5000);
