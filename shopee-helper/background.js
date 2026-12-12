// 儲存訂單、回報進度、到貨通知。所有資料都在 chrome.storage.local（只在你這台電腦）。
let queue = Promise.resolve();
const serial = (fn) => (queue = queue.then(fn).catch((e) => console.error(e)));

async function saveOrders(orders) {
  const { orders: db = {}, settings = {} } = await chrome.storage.local.get(['orders', 'settings']);
  const newlyDelivered = [];
  let added = 0;
  for (const o of orders) {
    const old = db[o.sn];
    if (!old) added++;
    if (o.delivered && (!old || !old.delivered)) newlyDelivered.push(o);
    // 合併：新資料覆蓋，但不要用空值蓋掉舊值
    const merged = { ...(old || {}) };
    for (const [k, v] of Object.entries(o)) if (v !== '' && v !== null && v !== undefined && !(Array.isArray(v) && !v.length)) merged[k] = v;
    merged.updatedAt = Date.now();
    if (o.delivered && !merged.deliveredSeenAt) merged.deliveredSeenAt = Date.now();
    db[o.sn] = merged;
  }
  await chrome.storage.local.set({ orders: db, lastCapture: { at: Date.now(), added, total: Object.keys(db).length } });

  // 只在「已經有舊資料」的訂單變成已送達時才跳通知，避免第一次撈取跳幾百則
  const notifyList = newlyDelivered.filter((o) => o.source === 'capture');
  if (settings.notify !== false && notifyList.length && notifyList.length <= 20) {
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icon.png',
      title: `📦 ${notifyList.length} 筆訂單已送達`,
      message: notifyList.slice(0, 4).map((o) => `${o.buyerName || o.buyerKey}｜${o.sn}`).join('\n'),
    });
  }
}

async function saveSample(s) {
  if (!s.hit && Math.random() > 0.3) return; // 沒抓到訂單的回應只留一部分
  const { samples = [] } = await chrome.storage.local.get('samples');
  samples.unshift({ url: s.url, hit: s.hit, at: Date.now(), body: s.body });
  await chrome.storage.local.set({ samples: samples.slice(0, 15) });
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'orders') serial(() => saveOrders(msg.orders));
  else if (msg.type === 'importOrders') { serial(() => saveOrders(msg.orders)).then(() => reply({ ok: true })); return true; }
  else if (msg.type === 'sample') serial(() => saveSample(msg));
  else if (msg.type === 'crawl') serial(() => chrome.storage.local.set({ crawl: { ...msg.state, tabId: sender.tab?.id } }));
});
