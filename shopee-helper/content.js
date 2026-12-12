// 跑在擴充功能的隔離環境：把 inject.js 旁聽到的 JSON 解析成訂單，交給 background 儲存；
// 另外負責「自動翻頁」撈取。
(() => {
  // ---------- 解析：在任意 JSON 裡找出「長得像訂單」的物件 ----------
  const pick = (o, keys) => {
    for (const k of keys) {
      const v = k.split('.').reduce((a, p) => (a == null ? a : a[p]), o);
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
  };

  const isOrderLike = (o) =>
    o && typeof o === 'object' && !Array.isArray(o) &&
    (('order_sn' in o) || ('ordersn' in o) || ('order_id' in o && ('buyer_user' in o || 'buyer_user_id' in o)));

  const toMs = (t) => {
    if (t == null) return null;
    if (typeof t === 'string' && !/^\d+$/.test(t)) { const d = Date.parse(t); return isNaN(d) ? null : d; }
    const n = Number(t);
    if (!n) return null;
    return n < 1e12 ? n * 1000 : n;
  };

  const DELIVERED_RE = /已送達|已完成|已取件|取件完成|配達|delivered|completed|COMPLETED|DELIVERED/i;

  function normalize(o) {
    const sn = pick(o, ['order_sn', 'ordersn', 'order_id']);
    if (!sn) return null;
    const buyerId = pick(o, ['buyer_user.user_id', 'buyer_user.userid', 'buyer_user_id', 'buyer_userid', 'buyer_id', 'user_id']);
    const buyerName = pick(o, ['buyer_user.user_name', 'buyer_user.username', 'buyer_username', 'buyer_user_name', 'buyer_name', 'username']);
    if (!buyerId && !buyerName) return null;
    const statusText = String(pick(o, [
      'status_info.description', 'status_info.status_text', 'order_status_text', 'status_text',
      'status_description', 'list_type_text', 'order_status', 'status',
    ]) ?? '');
    let amount = Number(pick(o, [
      'total_price', 'order_price', 'buyer_total_amount', 'payment_info.total_price',
      'total_amount', 'order_total', 'escrow_amount', 'merchandise_subtotal',
    ]) ?? 0);
    const items = [];
    const list = pick(o, ['item_list', 'order_items', 'items', 'item_info_list', 'order_item_list']);
    if (Array.isArray(list)) {
      for (const it of list) {
        const name = pick(it, ['name', 'item_name', 'product_name', 'item_brief_info.name', 'item_info.name']);
        if (name) items.push(String(name));
      }
    }
    return {
      sn: String(sn),
      buyerKey: String(buyerId || buyerName),
      buyerId: buyerId ? String(buyerId) : '',
      buyerName: buyerName ? String(buyerName) : '',
      amountRaw: amount,
      createdAt: toMs(pick(o, ['create_time', 'ctime', 'order_create_time', 'created_at'])),
      statusText,
      delivered: DELIVERED_RE.test(statusText) || !!pick(o, ['delivery_time', 'complete_time', 'completed_time']),
      items: items.slice(0, 5),
      source: 'capture',
    };
  }

  function findOrders(node, out = [], depth = 0) {
    if (!node || typeof node !== 'object' || depth > 12) return out;
    if (Array.isArray(node)) { for (const x of node) findOrders(x, out, depth + 1); return out; }
    if (isOrderLike(node)) {
      const n = normalize(node);
      if (n) { out.push(n); return out; }
    }
    for (const k in node) findOrders(node[k], out, depth + 1);
    return out;
  }

  // ---------- 接收 inject.js 的資料 ----------
  let capturedThisPage = 0;
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || !e.data.__shHelper) return;
    let json;
    try { json = JSON.parse(e.data.body); } catch (_) { return; }
    const orders = findOrders(json);
    // 保留少量原始樣本，方便之後對欄位（只在你本機）
    chrome.runtime.sendMessage({ type: 'sample', url: e.data.url, body: e.data.body.slice(0, 60000), hit: orders.length });
    if (orders.length) {
      capturedThisPage += orders.length;
      chrome.runtime.sendMessage({ type: 'orders', orders, url: e.data.url });
    }
  });

  // ---------- 自動翻頁 ----------
  let crawling = false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.random() * (b - a);

  function findNextButton() {
    const sels = [
      '.shopee-pager__button-next', '.eds-pager__button-next', '.eds-react-pagination-pager__button-next',
      'button[class*="pager"][class*="next"]', 'button[class*="pagination"][class*="next"]',
      'li[class*="next"] > button', 'button[aria-label*="next" i]', 'button[aria-label*="下一頁"]',
    ];
    for (const s of sels) {
      const els = document.querySelectorAll(s);
      for (const el of els) if (el.offsetParent !== null) return el;
    }
    return null;
  }
  const isDisabled = (el) =>
    el.disabled || el.getAttribute('aria-disabled') === 'true' || /disabled/.test(el.className);

  async function crawl(maxPages) {
    if (crawling) return;
    crawling = true;
    let pages = 1, idleRounds = 0;
    const report = (state, msg) => chrome.runtime.sendMessage({ type: 'crawl', state: { running: state, pages, msg, at: Date.now() } });
    report(true, '開始撈取，請不要關閉這個分頁');
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(2000);
    while (crawling && pages < maxPages) {
      const btn = findNextButton();
      if (!btn) { report(false, '找不到「下一頁」按鈕：請先切到「我的銷售」訂單列表頁'); crawling = false; return; }
      if (isDisabled(btn)) break;
      const before = capturedThisPage;
      btn.click();
      pages++;
      report(true, `已翻到第 ${pages} 頁`);
      await sleep(rand(2500, 4500)); // 放慢速度，像真人在翻
      if (capturedThisPage === before) { if (++idleRounds >= 3) { report(false, '連續 3 頁沒有新資料，已停止。可能已到底，或頁面結構不同'); crawling = false; return; } }
      else idleRounds = 0;
    }
    report(false, crawling ? `完成，共翻 ${pages} 頁` : `已手動停止（第 ${pages} 頁）`);
    crawling = false;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg.type === 'ping') reply({ ok: true, url: location.href, captured: capturedThisPage });
    if (msg.type === 'startCrawl') { crawl(msg.maxPages || 200); reply({ ok: true }); }
    if (msg.type === 'stopCrawl') { crawling = false; reply({ ok: true }); }
  });
})();
