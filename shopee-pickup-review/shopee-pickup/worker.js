importScripts('notification-settings.js');

const shippingUrl = 'https://seller.shopee.tw/portal/sale/order?type=shipping';
const pickupScheduleTimes = ['10:00', '13:00', '15:00', '17:00', '19:00', '21:00'];
const pickupSchedules = new Map(pickupScheduleTimes.map(time => ['pickup-schedule-' + time, time]));
const scanConcurrency = 3;
const dayMs = 86400000;
const trackingPrefix = 'pickupTracking:';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const defaultStuckDays = 5;

// Desktop notifications, so problems are seen the same day instead of only inside the popup.
async function notifySeller(id, title, message) {
  const {desktopNotices} = await chrome.storage.local.get('desktopNotices').catch(() => ({}));
  if (desktopNotices === false) return;
  await chrome.notifications.create('shopee-pickup-' + id + '-' + Date.now(), {
    type: 'basic', iconUrl: 'icon128.png', title, message: message.slice(0, 250), priority: 1
  }).catch(() => {});
}

chrome.notifications.onClicked.addListener(id => {
  if (!id.startsWith('shopee-pickup-')) return;
  void chrome.notifications.clear(id).catch(() => {});
  void chrome.tabs.create({url: chrome.runtime.getURL('preview.html')}).catch(() => {});
});

// Remember when each order was first seen in the shipping list. Orders that stay there
// for days without an arrival being detected are listed, in case the scan is missing them.
async function updateStuckOrders(results) {
  const {pickupFirstSeen = {}, stuckDays, pickupStuckNotified = []} =
    await chrome.storage.local.get(['pickupFirstSeen', 'stuckDays', 'pickupStuckNotified']);
  const days = Number.isSafeInteger(stuckDays) && stuckDays > 0 ? stuckDays : defaultStuckDays;
  const now = Date.now();
  const seen = {};
  for (const row of results.orders) {
    if (!validOrderUrl(row.url)) continue;
    const url = row.url.split(/[?#]/)[0];
    seen[url] = Number.isFinite(pickupFirstSeen[url]) ? pickupFirstSeen[url] : now;
  }
  // A partial scan does not prove that missing orders have left the list.
  const firstSeen = results.error || results.limit ? {...pickupFirstSeen, ...seen} : seen;
  results.stuckDays = days;
  results.stuck = results.orders.filter(row => validOrderUrl(row.url) && !row.ready &&
    !row.confirmedPickedUp && row.status !== '已取件').map(row => {
    const url = row.url.split(/[?#]/)[0];
    return {url, orderNumber: row.orderNumber ?? null, status: row.status,
      days: Math.floor((now - firstSeen[url]) / dayMs)};
  }).filter(row => row.days >= days).sort((a, b) => b.days - a.days);
  const notified = new Set(pickupStuckNotified);
  const fresh = results.stuck.filter(row => !notified.has(row.url));
  await chrome.storage.local.set({pickupFirstSeen: firstSeen,
    pickupStuckNotified: results.stuck.map(row => row.url)});
  if (fresh.length) {
    await notifySeller('stuck', '有 ' + fresh.length + ' 筆訂單可能漏抓',
      '運送中超過 ' + days + ' 天還沒偵測到到店：' +
      fresh.slice(0, 5).map(row => row.orderNumber ?? row.url.split('/').at(-1)).join('、') +
      (fresh.length > 5 ? ' 等' : '') + '。請到蝦皮後台看物流紀錄。');
  }
}
async function waitWhilePaused() {
  while ((await chrome.storage.local.get('scanPaused')).scanPaused) {
    await sleep(1000);
  }
}

async function execute(tabId, func, args = [], allowPaused = false) {
  if (!allowPaused && (func !== orderChat || args[0] !== 'verify')) await waitWhilePaused();
  const [value] = await chrome.scripting.executeScript({target: {tabId}, func, args});
  return value.result;
}

async function waitFor(read, accepts = Boolean) {
  for (let attempt = 0; attempt < 43; attempt++) {
    const value = await read();
    if (accepts(value)) return value;
    await sleep(350);
  }
  throw new Error('等待頁面資料逾時，請檢查登入或賣家中心畫面。');
}

function shippingPage(expected) {
  const rows = Array.from(document.querySelectorAll('a[href*="/portal/sale/order/"]'))
    .filter(a => /^https:\/\/seller\.shopee\.tw\/portal\/sale\/order\/\d+(?:[/?#]|$)/.test(a.href));
  const links = rows.map(a => a.href);
  const ids = [...new Set(links)];
  const orderNumbers = Object.fromEntries(rows.flatMap(row => {
    const number = row.innerText.match(/訂單編號\s*[：:]?\s*([A-Z0-9]{10,})\b/i)?.[1];
    return number ? [[row.href, number]] : [];
  }));
  const singlePackage = ids.filter(url => {
    const matching = rows.filter(row => row.href === url);
    return matching.length === 1 && /蝦皮店到店/.test(matching[0].innerText) &&
      new Set(matching[0].innerText.match(/\bTW\d{12}[A-Z0-9]\b/gi) ?? []).size === 1;
  });
  const delivered = ids.filter(url => rows.filter(row => row.href === url).every(row =>
    row.innerText.split('\n').some(line => line.trim() === '已送達')));
  const counts = document.body.innerText.split('\n').map(text => text.trim().match(/^([\d,]+)\s*訂單$/))
    .filter(Boolean).map(match => Number(match[1].replaceAll(',', '')));
  const pager = document.querySelector('.order-list-table-pagination');
  const current = Number(pager?.querySelector('.eds-pager__page.active, [aria-current="page"]')?.textContent.trim()) || null;
  if (expected === null) {
    const filtered = Boolean(document.querySelector('input[placeholder="請輸入訂單編號"]')?.value.trim());
    return {ids, singlePackage, delivered, orderNumbers, total: counts.at(-1) ?? null, current, filtered};
  }
  const next = pager?.querySelector('.eds-pager__button-next');
  if (current !== expected - 1) return false;
  if (!next || next.disabled ||
      next.getAttribute('aria-disabled') === 'true' || next.classList.contains('eds-button--disabled')) {
    return 'end';
  }
  next.click();
  return true;
}

function readPackages() {
  const heading = [...document.querySelectorAll('.package-label')];
  if (!heading.length) return null;
  const tidy = value => (value ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '');
  const datePattern = /(?<!\d)(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?!\d)/g;
  function datesIn(text) {
    return [...tidy(text).matchAll(datePattern)].map(([, year, month, day]) =>
      year + '/' + Number(month) + '/' + Number(day));
  }
  return heading.map(label => {
    const packageSection = label.closest('.package-log');
    const header = label.closest('.log-header-row');
    const tracking = tidy(header?.innerText).match(/#\s*([A-Z0-9-]{8,})/i)?.[1]?.toUpperCase();
    const latest = packageSection?.querySelector('.lg-log.first');
    const event = latest?.querySelector('.status')?.innerText.trim();
    // Read the whole log, newest first. Shopee can add more events after the arrival
    // (for example a store notice), so the arrival is not always the newest line.
    const logs = [...(packageSection?.querySelectorAll('.lg-log') ?? [])];
    const ordered = latest ? [latest, ...logs.filter(node => node !== latest)] : logs;
    const events = ordered.map(node => ({node,
      text: tidy(node.querySelector('.status')?.innerText || node.querySelector('.status')?.textContent).trim()}));
    const arrivalPattern = /^包裹已配達買家取件門市(?:\s|-|－|：|:|$)/;
    const pickedPattern = /^買家取件成功/;
    const closingPattern = /已(?:完成)?退回|退回(?:賣家|中|物流|倉|理貨)|逾期未取(?!將)|買家拒收|拒收|遺失/;
    const arrivalIndex = events.findIndex(item => arrivalPattern.test(item.text));
    const pickedIndex = events.findIndex(item => pickedPattern.test(item.text));
    const newerThanArrival = arrivalIndex >= 0 ? events.slice(0, arrivalIndex) : events.slice(0, 1);
    const closed = newerThanArrival.some(item => closingPattern.test(item.text));
    const status = pickedIndex >= 0 && (arrivalIndex < 0 || pickedIndex < arrivalIndex) ? '已取件' :
      arrivalIndex >= 0 && !closed ? '待取件' : '其他';
    const arrivalNode = status === '待取件' ? events[arrivalIndex].node : latest;
    const arrivalEvent = status === '待取件' ? events[arrivalIndex].text : event;
    const visibleDates = datesIn(arrivalNode?.innerText);
    const dates = new Set(visibleDates.length ? visibleDates : [
      ...datesIn(arrivalNode?.textContent),
      ...Array.from(arrivalNode?.querySelectorAll('time[datetime]') ?? [])
        .flatMap(node => datesIn(node.getAttribute('datetime')))
    ]);
    const date = status === '待取件' && dates.size === 1 ? [...dates][0] : null;
    const deadlineText = tidy(packageSection?.innerText)
      .match(/(?:最[後后]取件日(?:期)?|取件截止(?:日(?:期)?)?|取件期限)\s*(?:為|至)?\s*:?\s*(20[^\r\n]{4,22})/)?.[1];
    const deadline = datesIn(deadlineText)[0] ?? null;
    const store = status === '待取件'
      ? arrivalEvent.match(/^包裹已配達買家取件門市\s*[-－:：]\s*([^\r\n]+)$/)?.[1]?.trim() : null;
    const serviceRules = [
      {name: '蝦皮店到店', days: 5, label: /蝦皮(?:店到店|店到門市|智取店)/},
      {name: '7-ELEVEN', days: 7, label: /(?:^|[^A-Z0-9])(?:7[-‐‑–—]?ELEVEN|7[-‐‑–—]?11|統一超商)(?![A-Z0-9])/},
      {name: '全家', days: 7, label: /全家|FAMILYMART/}
    ];
    const headerText = tidy(header?.innerText || header?.textContent || label.innerText);
    const packageLine = tidy(packageSection?.innerText).split(/\r?\n/).find(line =>
      /^\s*包裹\s*\d+/.test(line) && tracking && line.includes(tracking));
    const carrier = [headerText, packageLine].filter(Boolean).join('\n')
      .replace(/\s+/g, '').toUpperCase();
    const services = serviceRules.filter(item => item.label.test(carrier));
    const homeDelivery = /宅配|到家|上門配送/.test(carrier);
    // The arrival event identifies Shopee's smart locker when its service label is outside the header.
    const smartLocker = status === '待取件' && /[-:：]\s*智取店$/.test(tidy(store));
    let trackingService;
    if (status === '待取件' && tracking) {
      if (/^TW\d{12}[A-Z0-9]$/.test(tracking)) trackingService = serviceRules[0];
      else if (/^[A-Z]\d{7,}$/.test(tracking)) trackingService = serviceRules[1];
      else if (/^\d{8,}$/.test(tracking)) trackingService = serviceRules[2];
    }
    const service = homeDelivery ? null : services.length === 1 ? services[0] :
      services.length === 0 ? (smartLocker ? serviceRules[0] : trackingService) : null;
    const pickupDays = service?.days ?? null;
    const terminal = status === '已取件' || closed;
    return {tracking, status, eventVerified: Boolean(event), hasLog: logs.length > 0, date, deadline, pickupDays,
      carrier: service?.name ?? null, store, terminal};
  });
}

function calendarDay(value) {
  const parts = value?.match(/^(20\d{2})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (!parts) return null;
  const [year, month, day] = parts.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.getTime() / dayMs : null;
}

function taipeiDay(now = Date.now()) {
  return Math.floor((now + 8 * 3600000) / dayMs);
}

function pickupDeadline(item) {
  const confirmed = calendarDay(item.deadline);
  if (confirmed !== null) return confirmed;
  const arrival = calendarDay(item.date);
  return arrival !== null && item.pickupDays ? arrival + item.pickupDays : null;
}

function sharedStore(packages) {
  const first = packages[0]?.store;
  return first && packages.every(item => item.store === first) ? '【' + first + '】' : '取件門市';
}

function customNotification(settings, type, number, packages) {
  const carrier = packages[0]?.carrier;
  if (!notificationCarriers.includes(carrier) || !packages.every(item => item.carrier === carrier)) return null;
  const configured = settings?.templates?.[type]?.[carrier];
  const customized = typeof configured === 'string' && Boolean(configured.trim()) && configured.length <= 1000;
  const template = customized ? configured : defaultNotificationTemplate(type, carrier);
  const store = packages[0]?.store;
  const deadlines = packages.map(item => ({
    day: pickupDeadline(item),
    confirmed: calendarDay(item.deadline) !== null
  }));
  let deadlineText = '蝦皮到貨通知所示日期';
  if (deadlines.length && deadlines.every(item => item.day !== null)) {
    const earliest = Math.min(...deadlines.map(item => item.day));
    const date = new Date(earliest * dayMs).toISOString().slice(0, 10).replaceAll('-', '/');
    const estimated = deadlines.some(item => !item.confirmed);
    const multipleDays = deadlines.some(item => item.day !== earliest);
    deadlineText = date + (estimated || multipleDays
      ? '（' + [estimated && '預估', multipleDays && '最早截止'].filter(Boolean).join('、') + '）' : '');
  }
  const message = renderNotification(template, {
    訂單編號: '【' + number + '】',
    取件門市: store && packages.every(item => item.store === store) ? '【' + store + '】' : '取件門市',
    取件截止日: deadlineText
  });
  return {message, deadlineText, source: carrier + ' · ' + (customized ? '自訂文案' : '設定頁預設文案')};
}

function firstPickupMessage(number, packages) {
  const ready = packages.filter(item => item.tracking && item.status === '待取件');
  const first = ready[0];
  const carrier = first?.carrier && ready.every(item => item.carrier === first.carrier) ? first.carrier : null;
  const partial = ready.length !== packages.length;
  const subject = '您好，您的訂單【' + number + '】' + (partial ? '有部分包裹' : '');
  const prefix = carrier && carrier !== '蝦皮店到店' ? carrier : '';
  const store = sharedStore(ready);
  const destination = prefix && store !== '取件門市' ? prefix + store : store;
  const separator = carrier === '蝦皮店到店' ? '\n' : '';
  const title = '《' + (carrier ? carrier + (carrier === '蝦皮店到店' ? '' : ' ') : '包裹') + '到貨通知 📦》';
  const deadline = carrier
    ? '請於包裹到店後 ' + first.pickupDays + ' 天內取件，實際截止日以蝦皮到貨通知顯示為準。'
    : '請在蝦皮到貨通知顯示的期限內取件。';
  return title + '\n' + subject + separator + '已抵達' + destination + '，可以取貨囉！\n' +
    deadline + '謝謝您的訂購 😊\n\n（此為自動通知，若已取件請忽略。有任何問題歡迎用聊聊聯繫我們。）';
}

function reminderMessage(number, due) {
  const store = sharedStore(due);
  const subject = '您好，您的訂單【' + number + '】';
  const today = due.some(item => item.offset === 0);
  const soon = due.some(item => item.offset === 1);
  const title = today ? '《今天是取件最後一天 ⏰》' : soon ? '《取件期限將至 ⏰》' : '《包裹取件提醒 📦》';
  const detail = today
    ? '仍有包裹在' + store + '待取，今天是取件期限最後一天。若您還沒領取，請記得今天取貨，以免包裹被退回唷！'
    : soon
    ? '仍有包裹在' + store + '待取。取件期限快到了，若您還沒領取，記得在期限內取貨，以免包裹被退回唷！'
    : '仍有包裹在' + store + '等您領取。距取件期限約剩 2 天，方便時記得取貨唷！';
  return title + '\n' + subject + detail + '\n實際截止日請以蝦皮到貨通知為準，謝謝您 😊\n\n' +
    '（此為自動提醒，若已取件請忽略。）';
}

function readOrderNumber() {
  return document.body.innerText.match(/訂單編號\s*[：:]?\s*([A-Z0-9]{10,})\b/i)?.[1] ?? null;
}

async function readOrderIndex(page, tabCode = 400) {
  const path = '/api/v3/order/search_order_list_index';
  const observed = performance.getEntriesByType('resource').find(entry => {
    const url = new URL(entry.name);
    return url.origin === location.origin && url.pathname === path;
  });
  if (!observed) return null;
  const response = await fetch(observed.name, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      order_list_tab: tabCode,
      entity_type: 1,
      pagination: {from_page_number: page, page_number: page, page_size: 40},
      filter: {},
      sort: {sort_type: 3, ascending: false}
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(6000)
  });
  if (!response.ok) return null;
  const body = await response.json();
  if (body.code !== 0 || !body.data) return null;
  const lists = [];
  function find(value, depth) {
    if (!value || typeof value !== 'object' || depth > 5) return;
    if (Array.isArray(value) && value.length && value.every(item =>
      /^\d{8,20}$/.test(String(item?.order_id ?? '')))) {
      lists.push(value.map(item => ({
        orderId: String(item.order_id), shopId: Number(item.shop_id), regionId: item.region_id
      })));
      return;
    }
    Object.values(value).forEach(child => find(child, depth + 1));
  }
  find(body.data, 0);
  if (lists.length !== 1) return null;
  return lists[0];
}

async function readOrderCards(entries, includePurchase = false) {
  const observed = performance.getEntriesByType('resource').find(entry => {
    const url = new URL(entry.name);
    return url.origin === location.origin && url.pathname === '/api/v3/order/get_order_list_card_list';
  });
  if (!observed) return [];
  const response = await fetch(observed.name, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({order_list_tab: 0, need_count_down_desc: false,
      order_param_list: entries.map(item => ({
        order_id: Number(item.orderId), shop_id: item.shopId, region_id: item.regionId
      }))}),
    redirect: 'error',
    signal: AbortSignal.timeout(6000)
  });
  if (!response.ok) return [];
  const body = await response.json();
  if (body.code !== 0 || !Array.isArray(body.data?.card_list)) return [];
  const records = [];
  const readIdentity = (obj, keys, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 4) return null;
    for (const key of keys) if (obj[key] != null) return String(obj[key]);
    for (const value of Object.values(obj)) {
      const found = readIdentity(value, keys, depth + 1);
      if (found) return found;
    }
    return null;
  };
  for (const entry of body.data.card_list) {
    const card = entry?.order_card;
    const orderId = readIdentity(entry, ['order_id', 'orderid']);
    const orderNumber = readIdentity(entry, ['order_sn', 'ordersn', 'order_number']);
    if (!entries.some(item => item.orderId === orderId) || !/^[A-Z0-9]{10,24}$/.test(orderNumber ?? '')) continue;
    const tracking = card?.fulfilment_info?.tracking_number_list;
    const trackingNumber = tracking?.[0]?.tracking_number ?? tracking?.[0]?.tracking_no ?? tracking?.[0];
    const single = card?.package_ext_info_list?.length === 1 && Array.isArray(tracking) &&
      tracking.length === 1 && /^TW\d{12}[A-Z0-9]$/i.test(trackingNumber);
    // The status field may be a number code; the card also carries the label shown on the list.
    const statusLabels = Object.values(card?.status_info ?? {}).filter(value => typeof value === 'string')
      .map(value => value.trim());
    const record = {orderId, orderNumber, single,
      delivered: card?.status_info?.status === '已送達' || statusLabels.includes('已送達')};
    if (includePurchase) {
      const products = new Map();
      function collectProducts(value, depth = 0) {
        if (!value || typeof value !== 'object' || depth > 7) return;
        const id = String(value.item_id ?? value.product_id ?? '');
        for (const [key, child] of Object.entries(value)) {
          if (/^(item_name|product_name)$/.test(key) && typeof child === 'string' && child.trim()) {
            const name = child.trim();
            const itemId = /^\d{1,20}$/.test(id) ? id : null;
            products.set(JSON.stringify([itemId, name]), {name, itemId});
          } else {
            collectProducts(child, depth + 1);
          }
        }
      }
      collectProducts(card);
      const timestamp = Number(readIdentity(card, ['order_create_time', 'create_time', 'ctime']));
      record.purchase = {
        buyer: readIdentity(card, ['buyer_username', 'buyer_user_name', 'buyer_name']) ??
          readIdentity(card?.buyer_info, ['username']),
        purchasedAt: timestamp > 1e12 ? timestamp : timestamp * 1000,
        shopId: String(entries.find(item => item.orderId === orderId)?.shopId ?? ''),
        products: [...products.values()]
      };
    }
    records.push(record);
  }
  return records;
}

async function previewRepurchase() {
  if ((await chrome.storage.local.get('scanPaused')).scanPaused) {
    throw new Error('目前已暫停。請先在擴充小視窗按「全部繼續」。');
  }
  const tabs = await chrome.tabs.query({url: 'https://seller.shopee.tw/portal/sale/order*'});
  const tab = tabs.find(tab => tab.status === 'complete' &&
    new URL(tab.url).searchParams.get('type') === 'completed');
  if (!tab) throw new Error('請先在蝦皮賣家中心開啟「我的銷售 → 已完成」，等列表載入後再讀取。');
  const orders = [];
  const seen = new Set();
  let incomplete = false;
  for (let page = 1; page <= 5; page++) {
    const batch = await execute(tab.id, readOrderIndex, [page, 500]).catch(() => null);
    if (!batch?.length) {
      if (!seen.size) return previewCompletedList(tab.id);
      incomplete = true;
      break;
    }
    const pending = batch.filter(item => !seen.has(item.orderId));
    if (!pending.length) { incomplete = true; break; }
    pending.forEach(item => seen.add(item.orderId));
    for (let index = 0; index < pending.length; index += 20) {
      const group = pending.slice(index, index + 20);
      const eligible = group.filter(item => Number.isSafeInteger(Number(item.orderId)) &&
        Number.isSafeInteger(item.shopId) && item.shopId > 0).map(item => ({...item, regionId: item.regionId ?? 'TW'}));
      if (eligible.length) {
        const cards = await execute(tab.id, readOrderCards, [eligible, true]).catch(() => []);
        orders.push(...(cards ?? []));
        await sleep(500);
      }
    }
    if (batch.length < 40) break;
    if (page === 5) incomplete = true;
  }
  if (!orders.some(row => row.purchase?.buyer && row.purchase.purchasedAt > 0 && row.purchase.products.length)) {
    return previewCompletedList(tab.id);
  }
  return {orders, seen: seen.size, incomplete};
}

function readCompletedList() {
  if (location.pathname !== '/portal/sale/order' ||
      new URL(location.href).searchParams.get('type') !== 'completed') return [];
  return [...document.querySelectorAll('a[href*="/portal/sale/order/"]')].flatMap(row => {
    const link = new URL(row.href);
    const orderId = link.pathname.match(/^\/portal\/sale\/order\/(\d+)\/?$/)?.[1];
    const orderNumber = row.querySelector('.order-sn')?.textContent.match(/\b[A-Z0-9]{10,24}\b/)?.[0];
    const buyer = row.querySelector('.buyer-username')?.textContent.trim();
    const status = row.querySelector('.order-status .status')?.textContent.trim();
    const products = [...row.querySelectorAll('.item-name')].map(item => ({name: item.textContent.trim(), itemId: null}))
      .filter(item => item.name);
    if (link.origin !== location.origin || !orderId || !orderNumber || !buyer || !status?.startsWith('已完成') ||
        !products.length) return [];
    return [{orderId, orderNumber, purchase: {buyer, products}}];
  });
}

function readCompletedPurchaseDate(number) {
  const lines = document.body.innerText.split('\n').map(line => line.trim()).filter(Boolean);
  const shownNumber = document.body.innerText.match(/訂單編號\s*[：:]?\s*([A-Z0-9]{10,24})\b/i)?.[1];
  if (shownNumber !== number) return null;
  const history = lines.lastIndexOf('訂單歷史');
  if (history < 0) return null;
  const created = lines.indexOf('新訂單', history + 1);
  return created < 0 ? null : lines[created + 1]?.match(/^(20\d{2}\/\d{1,2}\/\d{1,2})\s+\d{1,2}:\d{2}/)?.[1] ?? null;
}

async function previewCompletedList(tabId) {
  const rows = await execute(tabId, readCompletedList);
  if (!rows?.length) throw new Error('賣家中心的已完成列表沒有可讀取的訂單卡片。');
  const records = [...new Map(rows.map(row => [row.orderId, row])).values()].slice(0, 40);
  const detail = await chrome.tabs.create({active: false});
  const orders = [];
  try {
    for (const row of records) {
      await waitWhilePaused();
      await chrome.tabs.update(detail.id, {url: 'https://seller.shopee.tw/portal/sale/order/' + row.orderId});
      const date = await waitFor(() => execute(detail.id, readCompletedPurchaseDate, [row.orderNumber]).catch(() => null))
        .catch(() => null);
      const day = calendarDay(date);
      if (day !== null) orders.push({...row, purchase: {...row.purchase, purchasedAt: day * dayMs - 8 * 3600000}});
      if (orders.length === 0 && row === records[2]) {
        throw new Error('已找到完成訂單，但無法從前三筆詳情核對下單日期。');
      }
    }
  } finally {
    await chrome.tabs.remove(detail.id).catch(() => {});
  }
  return {orders, seen: records.length, incomplete: true, listFallback: true};
}

function pickupCompletedKey(url) {
  return 'pickupCompleted:' + new URL(url).pathname.split('/').filter(Boolean).at(-1);
}

async function rememberCompletedPickup(url, orderNumber) {
  if (!validOrderUrl(url) || !/^[A-Z0-9]{10,}$/i.test(orderNumber ?? '')) return;
  await chrome.storage.local.set({[pickupCompletedKey(url)]: orderNumber.toUpperCase()}).catch(() => {});
}

async function batchOrderUrls(limit) {
  const tabs = await chrome.tabs.query({url: 'https://seller.shopee.tw/portal/sale/order*'});
  const tab = tabs.find(tab => tab.status === 'complete' &&
    new URL(tab.url).pathname === '/portal/sale/order' &&
    new URL(tab.url).searchParams.get('type') === 'shipping');
  if (!tab) throw new Error('沒有已載入的運送中清單');
  const visible = await execute(tab.id, shippingPage, [null]);
  const total = visible?.total;
  if (visible?.filtered || visible?.current !== 1 || !Number.isSafeInteger(total) || total < 1) {
    throw new Error('清單有搜尋條件、未在第 1 頁，或讀不到訂單總數');
  }
  const wanted = limit ? Math.min(limit, total) : total;
  // Orders keep arriving and leaving during busy hours, which shifts the pages a little.
  // Allow a small difference instead of falling back to slow page-by-page reading.
  const tolerance = Math.max(3, Math.ceil(total * 0.03));
  const lastPage = Math.ceil((total + tolerance) / 40) + 1;
  const urls = new Set();
  const entries = [];
  async function readIndexPass() {
    for (let page = 1; page <= lastPage && (!limit || urls.size < wanted); page++) {
      const batch = await execute(tab.id, readOrderIndex, [page]);
      if (!batch?.length) {
        // An empty or unreadable page right after a full one is the end of the list.
        if (page > 1 && urls.size >= wanted - tolerance) return;
        throw new Error('批次清單第 ' + page + ' 頁回傳無效');
      }
      if (batch.length > 40) throw new Error('批次清單第 ' + page + ' 頁回傳無效');
      for (const item of batch) {
        const url = 'https://seller.shopee.tw/portal/sale/order/' + item.orderId;
        if (urls.has(url)) continue;
        urls.add(url);
        entries.push(item);
      }
      if (batch.length < 40) return;
    }
  }
  await readIndexPass();
  // A second pass catches orders that moved across a page boundary during the first one.
  if (!limit && urls.size !== total) await readIndexPass();
  if (urls.size < wanted - tolerance) throw new Error('批次清單筆數少於頁面總數');
  const missingVisible = visible.ids.filter(url => !urls.has(url.split(/[?#]/)[0])).length;
  if (visible.current === 1 && visible.ids.length && missingVisible > tolerance) {
    throw new Error('批次清單與畫面上的訂單不一致');
  }
  const target = limit ? Math.min(limit, urls.size) : urls.size;
  const singlePackage = visible.singlePackage.map(url => url.split(/[?#]/)[0]);
  const delivered = visible.delivered.map(url => url.split(/[?#]/)[0]);
  const orderNumbers = Object.fromEntries(Object.entries(visible.orderNumbers).map(([url, number]) =>
    [url.split(/[?#]/)[0], number]));
  const selected = [...urls].slice(0, target);
  const completed = await chrome.storage.local.get(selected.map(pickupCompletedKey)).catch(() => ({}));
  let cardsRead = 0;
  const eligible = entries.slice(0, target).filter(item => {
    const url = 'https://seller.shopee.tw/portal/sale/order/' + item.orderId;
    const number = completed[pickupCompletedKey(url)];
    return !number || (orderNumbers[url] && orderNumbers[url].toUpperCase() !== number);
  }).filter(item => Number.isSafeInteger(Number(item.orderId)) &&
    Number.isSafeInteger(item.shopId) && item.shopId > 0 && item.regionId === 'TW');
  for (let index = 0; index < eligible.length; index += 20) {
    const cards = await execute(tab.id, readOrderCards, [eligible.slice(index, index + 20), true]).catch(() => []);
    if (!cards?.length) break;
    const cached = {};
    for (const card of cards) {
      const url = 'https://seller.shopee.tw/portal/sale/order/' + card.orderId;
      if (orderNumbers[url] && orderNumbers[url] !== card.orderNumber) continue;
      orderNumbers[url] = card.orderNumber;
      if (usableCachedPurchase(card)) {
        const {orderId, orderNumber, purchase} = card;
        cached[purchaseCacheKey(purchase.shopId, orderId)] = {orderId, orderNumber, purchase};
      }
      if (card.single) singlePackage.push(url);
      if (card.delivered) delivered.push(url);
      cardsRead++;
    }
    if (Object.keys(cached).length) await chrome.storage.local.set(cached).catch(() => {});
  }
  return {urls: selected, singlePackage, delivered, orderNumbers, cardsRead, completed};
}

const purchaseCacheKey = (shopId, orderId) => 'pickupPurchase:' + shopId + ':' + orderId;
const usableCachedPurchase = row => row?.purchase?.buyer?.trim() && row.purchase.purchasedAt >= Date.UTC(2020, 0, 1) &&
  row.purchase.purchasedAt <= Date.now() && row.purchase.products?.length &&
  row.purchase.products.every(item => item.name?.trim() && item.itemId);

// Serve matching purchase fields only to the paired repurchase extension.
chrome.runtime.onMessageExternal.addListener((message, sender, respond) => {
  if (sender.id !== 'ecakalakkmdfbbedddpemjibcijlionf' || message?.action !== 'readPickupPurchaseCache' ||
      !Array.isArray(message.orders) || message.orders.length > 20 ||
      !message.orders.every(row => /^\d{1,20}$/.test(row?.orderId) && /^\d{1,20}$/.test(row?.shopId))) return;
  const keys = message.orders.map(row => purchaseCacheKey(row.shopId, row.orderId));
  chrome.storage.local.get(keys).then(records => respond(Object.values(records).filter(usableCachedPurchase)),
    () => respond([]));
  return true;
});

async function readTrackingData(orderId) {
  // The URL stays inside the signed-in Shopee tab. Use only the observed read endpoint.
  const route = '/api/v3/logistics/get_logistics_tracking_history';
  const entry = performance.getEntriesByType('resource').find(resource => {
    const request = new URL(resource.name);
    return request.origin === location.origin && request.pathname === route &&
      request.searchParams.has('order_id');
  });
  if (!entry) return null;
  const request = new URL(entry.name);
  request.searchParams.set('order_id', orderId);
  const response = await fetch(request, {
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(6000)
  });
  if (!response.ok) return null;
  const body = await response.json();
  if (Number(body.code) !== 0 || !body.data) return null;

  const histories = [];
  const inspect = value => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value) && value.length && value.every(event =>
      typeof event?.description === 'string' && Number.isFinite(Number(event.ctime)) && Number(event.ctime) > 0
    )) {
      histories.push(value);
      return;
    }
    Object.values(value).forEach(inspect);
  };
  inspect(body.data);
  if (histories.length !== 1) return null;
  const events = histories[0].map(event => ({time: Number(event.ctime), text: event.description.trim()}))
    .sort((a, b) => b.time - a.time);
  if (events.filter(event => event.time === events[0].time).length !== 1) return null;
  // Same rule as the order page: look through the whole history, not only the newest line.
  const arrivalIndex = events.findIndex(event => /^包裹已配達買家取件門市(?:\s|-|－|：|:|$)/.test(event.text));
  const pickedIndex = events.findIndex(event => /^買家取件成功/.test(event.text));
  const closingPattern = /已(?:完成)?退回|退回(?:賣家|中|物流|倉|理貨)|逾期未取(?!將)|買家拒收|拒收|遺失/;
  if (pickedIndex >= 0 && (arrivalIndex < 0 || pickedIndex < arrivalIndex)) return '已取件';
  if (arrivalIndex >= 0) {
    return events.slice(0, arrivalIndex).some(event => closingPattern.test(event.text)) ? '其他' : '待取件';
  }
  if (/出貨交接中|抵達理貨中心|運送中|退回/.test(events[0].text)) return '其他';
  return null;
}

async function readStablePackages(tabId) {
  let attempts = 0;
  return waitFor(() => execute(tabId, readPackages).catch(() => null), value => {
    attempts++;
    if (!value?.length) return false;
    if (value.every(item => item.eventVerified)) return true;
    // A package that has not shipped yet has no logistics log at all. After the page has
    // had time to load, do not let it block the packages that did reach the store.
    return attempts >= 12 && value.some(item => item.eventVerified) &&
      value.every(item => item.eventVerified || !item.hasLog);
  });
}

async function scanOrder(tab, url, results, orderNumber) {
  try {
    await waitWhilePaused();
    await chrome.tabs.update(tab.id, {url});
    const expected = new URL(url);
    await waitFor(() => chrome.tabs.get(tab.id), current => {
      if (current.status !== 'complete' || !current.url) return false;
      const loaded = new URL(current.url);
      return loaded.origin === expected.origin && loaded.pathname === expected.pathname;
    });
    const packages = await readStablePackages(tab.id);
    const ready = packages.filter(item => item.status === '待取件' && item.tracking).length;
    orderNumber ||= await execute(tab.id, readOrderNumber).catch(() => null);
    const needsReview = packages.some(item => item.status === '待取件' && !item.tracking);
    const status = needsReview ? '需重新核對' :
      packages.every(item => item.status === '已取件') ? '已取件' : '未確認到店待取';
    const record = {url, orderNumber, ready, packages: packages.length, status,
      confirmedPickedUp: status === '已取件'};
    if (record.confirmedPickedUp) {
      const verifiedNumber = await execute(tab.id, readOrderNumber).catch(() => null);
      if (verifiedNumber && verifiedNumber.toUpperCase() === orderNumber?.toUpperCase()) {
        await rememberCompletedPickup(url, verifiedNumber);
      }
    }
    results.orders.push(record);
    if (ready && !needsReview) results.candidates.push(record);
    results.scanned++;
    if (needsReview) results.failures++;
  } catch {
    results.failures++;
    results.orders.push({url, orderNumber, ready: 0, status: '查詢失敗'});
  }
}

async function scan(sample, limit, autoSend) {
  const results = {running: true, single: Boolean(sample), limit, scanned: 0, direct: 0, failures: 0, orders: [], candidates: []};
  await chrome.storage.local.set({results});
  let list;
  const detailTabs = [];
  async function openScanTab(url) {
    const tab = await chrome.tabs.create({url, active: false, pinned: true});
    detailTabs.push(tab);
    if (!tab?.id) throw new Error('無法取得背景掃描分頁。');
    return tab;
  }
  try {
    if (sample && !/^https:\/\/seller\.shopee\.tw\/portal\/sale\/order\/\d+\/?(?:#\/?)?$/.test(sample)) {
      throw new Error('請輸入蝦皮賣家中心的訂單詳情網址。');
    }
    let completed = {};
    let urls = sample ? [sample] : [];
    const singles = new Set();
    const delivered = new Set();
    const orderNumbers = {};
    if (!sample) {
      await waitWhilePaused();
      const batch = await batchOrderUrls(limit).catch(error => {
        results.listFallbackReason = error.message;
        return null;
      });
      if (batch) {
        urls = batch.urls;
        completed = batch.completed;
        batch.singlePackage.forEach(url => singles.add(url));
        batch.delivered.forEach(url => delivered.add(url));
        Object.assign(orderNumbers, batch.orderNumbers);
        results.batchListed = urls.length;
        results.cardsRead = batch.cardsRead;
      }
    }
    if (!sample && !results.batchListed) {
      list = await openScanTab(shippingUrl);
      const read = () => execute(list.id, shippingPage, [null]).catch(() => null);
      let page = await waitFor(read, value => value && (value.ids.length > 0 || value.total === 0));
      const total = page.total;
      if (total === null) throw new Error('找不到運送中訂單總數。');
      const seen = new Set(page.ids);
      page.singlePackage.forEach(url => singles.add(url));
      page.delivered.forEach(url => delivered.add(url));
      Object.assign(orderNumbers, page.orderNumbers);
      // New orders can enter (or leave) the list while it is being paged, so the total and the
      // page contents may shift a little. Keep paging until the last page instead of stopping at the first count.
      for (let number = 2; total > 0 && (!limit || seen.size < limit); number++) {
        await waitWhilePaused();
        try {
          const previous = new Set(page.ids);
          const ready = value => value?.current === number && value.ids.length &&
            value.ids.some(url => !previous.has(url));
          const advance = () => execute(list.id, shippingPage, [number]).catch(() => false);
          let moved;
          try {
            moved = await waitFor(advance);
            if (moved === 'end') break;
            page = await waitFor(read, ready);
          } catch {
            // Retry only from the preceding page. If the pager already moved, wait for fresh rows.
            const visible = await read();
            if (visible?.current === number - 1) {
              moved = await waitFor(advance);
              if (moved === 'end') break;
            }
            page = await waitFor(read, ready);
          }
          const before = seen.size;
          page.ids.forEach(url => seen.add(url));
          page.singlePackage.forEach(url => singles.add(url));
          page.delivered.forEach(url => delivered.add(url));
          Object.assign(orderNumbers, page.orderNumbers);
          if (seen.size === before) throw new Error('翻頁後沒有新增訂單。');
        } catch (error) {
          results.error = '只取得前 ' + (number - 1) + ' 頁，無法讀取第 ' + number + ' 頁。' + error.message;
          break;
        }
      }
      urls = limit ? [...seen].slice(0, limit) : [...seen];
      completed = await chrome.storage.local.get(urls.map(pickupCompletedKey)).catch(() => ({}));
    }
    const remaining = [];
    for (const url of urls) {
      const number = completed[pickupCompletedKey(url)];
      if (number && (!orderNumbers[url] || orderNumbers[url].toUpperCase() === number)) {
        results.orders.push({url, orderNumber: number, ready: 0, status: '已取件', confirmedPickedUp: true});
        results.scanned++;
        results.completedSkipped = (results.completedSkipped ?? 0) + 1;
      } else if (delivered.has(url)) {
        // 「已送達」 means the buyer has picked the parcel up (confirmed by the seller), so skip it.
        results.orders.push({url, orderNumber: orderNumbers[url], ready: 0, status: '已取件', confirmedPickedUp: true});
        results.scanned++;
        results.deliveredSkipped = (results.deliveredSkipped ?? 0) + 1;
      } else {
        remaining.push(url);
      }
    }
    urls = remaining;
    results.total = results.orders.length + urls.length;
    await chrome.storage.local.set({results});
    if (!urls.length) return;
    await waitWhilePaused();
    // The list is already in memory. Reuse its tab for detail verification.
    let scanTab = list;
    if (!scanTab && results.batchListed) scanTab = await openScanTab('about:blank');
    if (!scanTab) scanTab = await openScanTab('about:blank');
    // Verify that the request and rendered status agree before reusing the endpoint.
    let sourceVerified = false;
    const seed = urls.find(url => singles.has(url)) || (sample ? urls[0] : null);
    if (seed) {
      await scanOrder(scanTab, seed, results, orderNumbers[seed]);
      await chrome.storage.local.set({results});
      const orderId = new URL(seed).pathname.split('/').filter(Boolean).at(-1);
      const packages = await execute(scanTab.id, readPackages).catch(() => null);
      const apiStatus = await execute(scanTab.id, readTrackingData, [orderId]).catch(() => null);
      sourceVerified = Boolean(apiStatus && packages?.length === 1 && packages[0].status === apiStatus);
      urls = urls.filter(url => url !== seed);
    }
    if (!sourceVerified && !sample) results.trackingFallbackReason = seed
      ? '快速物流結果與訂單詳情未能互相驗證' : '沒有可用的單包裹驗證樣本';
    // Read eligible orders while the verified detail page is still open.
    const pendingDetails = [];
    for (let index = 0; index < urls.length; index += scanConcurrency) {
      await waitWhilePaused();
      const batch = urls.slice(index, index + scanConcurrency);
      const statuses = await Promise.all(batch.map(async url => {
        if (!sourceVerified || !singles.has(url) || !orderNumbers[url]) return null;
        const orderId = new URL(url).pathname.split('/').filter(Boolean).at(-1);
        return execute(scanTab.id, readTrackingData, [orderId]).catch(() => null);
      }));
      for (const [slot, url] of batch.entries()) {
        const status = statuses[slot];
        if (!status) {
          pendingDetails.push(url);
          continue;
        }
        results.direct++;
        results.scanned++;
        const record = {url, orderNumber: orderNumbers[url], ready: Number(status === '待取件'),
          packages: 1, status: status === '其他' ? '未確認到店待取' : status,
          confirmedPickedUp: status === '已取件'};
        if (record.confirmedPickedUp) await rememberCompletedPickup(url, orderNumbers[url]);
        results.orders.push(record);
        if (record.ready) results.candidates.push(record);
      }
      await chrome.storage.local.set({results});
      if (sourceVerified) await sleep(400);
    }
    results.detailFallback = pendingDetails.length;
    if (sourceVerified && pendingDetails.length && !sample) {
      results.trackingFallbackReason = '其餘訂單未符合快速查詢條件或未取得可用貨態';
    }
    for (const url of pendingDetails) {
      await scanOrder(scanTab, url, results, orderNumbers[url]);
      await chrome.storage.local.set({results});
    }
  } catch (error) {
    results.error = error.message;
  } finally {
    await closePickupTabs(...detailTabs);
    results.running = false;
    results.finished = new Date().toISOString();
    // Every candidate is re-checked on its order page before sending, so a partial scan
    // can still send the orders it did confirm. The rest are picked up next round.
    if (autoSend && !sample && results.candidates.length) results.autoSendQueued = true;
    if (!sample && results.orders.length) await updateStuckOrders(results).catch(() => {});
    const updates = {results};
    if (!sample && (!results.error || results.scanned > 0)) {
      updates.pickupOverview = {
        pieces: results.orders.reduce((total, order) => total + order.ready, 0),
        scanned: results.scanned,
        finished: results.finished,
        partial: Boolean(results.error || results.failures)
      };
    }
    await chrome.storage.local.set(updates);
  }
  return results;
}

let active = false;
let refreshActive = false;
async function start(sample) {
  if (active || batchActive) return;
  if ((await chrome.storage.local.get('scanPaused')).scanPaused || active || batchActive) return;
  active = true;
  let completed;
  try {
    const {scanLimit, autoSendAfterScan} = await chrome.storage.local.get(['scanLimit', 'autoSendAfterScan']);
    completed = await scan(sample, !sample && Number.isSafeInteger(scanLimit) && scanLimit > 0 ? scanLimit : null,
      autoSendAfterScan !== false);
  } finally {
    active = false;
  }
  if (!sample && completed?.candidates.length) {
    try {
      await sendBatch(completed);
    } finally {
      if (completed.autoSendQueued) {
        const {results} = await chrome.storage.local.get('results');
        if (results?.finished === completed.finished && results.autoSendQueued) {
          await chrome.storage.local.set({results: {...results, autoSendQueued: false}});
        }
      }
    }
  }
  return completed;
}

function orderChat(action, buyer, orderPath, message, firstNoticeNumber) {
  const reconciling = action === 'reconcile' || action === 'reconcileReminder';
  if (location.pathname !== orderPath) return reconciling ? 'wrongPage' : null;
  const chat = document;
  const history = chat?.querySelector('#messageSection');
  // Shopee renames its generated class names when the site updates. Try the known name first,
  // then look for the buyer name shown above the conversation (outside the list and the messages).
  const findHeader = () => {
    const known = chat.querySelector('.UcYjICexD_');
    if (known) return known;
    if (!history || !buyer) return null;
    const top = history.getBoundingClientRect().top + 5;
    const matches = [...chat.querySelectorAll('div, span, p, h1, h2, h3, h4, a')].filter(node =>
      node.getClientRects().length && !node.closest('#sidebar') && !history.contains(node) &&
      node.textContent.trim() === buyer && node.getBoundingClientRect().bottom <= top &&
      ![...node.children].some(child => child.textContent.trim() === buyer));
    return matches.length === 1 ? matches[0] : null;
  };
  const header = findHeader();
  const editor = chat?.querySelector('textarea[placeholder="輸入文字"]');
  if (!header || header.textContent.trim() !== buyer) return reconciling ? 'buyerUnavailable' : null;
  if (!history) return reconciling ? 'historyUnavailable' : null;
  const plain = text => (text ?? '').normalize('NFKC').replace(/[\s\p{Cf}]/gu, '');
  const readable = [plain(history.innerText), plain(history.textContent)];
  const letters = text => text.replace(/[^\p{L}\p{N}]/gu, '');
  const expected = plain(message);
  const expectedWords = letters(expected);
  const seen = Boolean(expected) && (
    readable.some(text => text.includes(expected)) ||
    (firstNoticeNumber && expectedWords.length >= 30 && expectedWords.includes(firstNoticeNumber) &&
      readable.some(text => letters(text).includes(expectedWords)))
  );
  const historyWords = readable.map(letters);
  const verification = ['verify', 'reconcile', 'reconcileReminder'].includes(action);
  // Web Chat only renders part of the conversation. Bring the newest bubbles into view
  // in the extension's background chat and let the next poll read them.
  if (verification) {
    const scrollable = [history, ...history.querySelectorAll('div')].find(node =>
      node.scrollHeight > node.clientHeight + 8 && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY));
    if (scrollable && scrollable.scrollTop + scrollable.clientHeight < scrollable.scrollHeight - 8) {
      scrollable.scrollTop = scrollable.scrollHeight;
    }
  }
  // Chat can insert timestamps or hide the footer, so verify the arrival header and the same order's arrival line.
  const heading = letters(plain(message?.split(/\r?\n/, 1)[0]));
  const noticeOrder = firstNoticeNumber ?? expected.match(/(?:訂單|訂單編號)[【[(：:]?([A-Z0-9]{10,24})(?![A-Z0-9])/)?.[1];
  const distinctive = Boolean(noticeOrder && heading.length >= 5 && expectedWords.includes(heading + '您好您的訂單' + noticeOrder));
  const matchingNotice = distinctive && historyWords.some(text => {
    for (let index = text.indexOf(heading); index >= 0; index = text.indexOf(heading, index + heading.length)) {
      const fragment = text.slice(index + heading.length, index + heading.length + 125);
      const orderOffset = fragment.indexOf(noticeOrder);
      if (orderOffset < 0 || orderOffset > 35 || !fragment.slice(0, orderOffset).includes('您好您的訂單')) continue;
      const tail = fragment.slice(orderOffset + noticeOrder.length, orderOffset + noticeOrder.length + 60);
      const expectedTail = expectedWords.slice(expectedWords.indexOf(noticeOrder) + noticeOrder.length);
      const marker = firstNoticeNumber ? /(?:已抵達|已到店|可以取貨|可以取件)/ : /(?:仍有包裹|待取|領取|取件期限)/;
      const phrase = expectedTail.match(marker)?.[0];
      if (phrase && tail.includes(phrase)) return true;
    }
    return false;
  });
  // Keep the original store and order in the match. Some templates put the
  // pickup instruction in the title and end the order line after the store.
  const arrivalLine = firstNoticeNumber && (message ?? '').split(/\r?\n/).map(line => plain(line))
    .find(line => line.includes(firstNoticeNumber) &&
      /(?:已抵達|已到店|已送達|已到貨)/.test(line.slice(line.indexOf(firstNoticeNumber) + firstNoticeNumber.length)));
  const arrivalWords = letters(arrivalLine || '');
  const matchingArrivalLine = arrivalWords.length >= firstNoticeNumber?.length + 10 &&
    historyWords.some(text => text.includes(arrivalWords));
  const arrivalSeen = seen || (firstNoticeNumber && matchingNotice) || matchingArrivalLine;
  if (action === 'verify') return Boolean(arrivalSeen);
  const unmatched = historyWords.some(Boolean) ? 'noMatch' : 'historyEmpty';
  if (action === 'reconcileReminder') return seen || (expectedWords.length >= 30 &&
    historyWords.some(text => text.includes(expectedWords))) ? true : unmatched;
  const priorFirstNotice = firstNoticeNumber && (
    ['商品送達超商提醒訂單編號', '蝦皮店到店到貨通知您好您的訂單', '7ELEVEN到貨通知您好您的訂單',
      '全家到貨通知您好您的訂單', '包裹到貨通知您好您的訂單'].some(prefix =>
      historyWords.some(text => text.includes(prefix + firstNoticeNumber)))
  );
  if (action === 'reconcile') return arrivalSeen || priorFirstNotice ? true : unmatched;
  if (!editor || !editor.getClientRects().length) return null;
  if (arrivalSeen || priorFirstNotice) return 'duplicate';
  if (action === 'fill') {
    if (editor.value) return 'draft';
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(editor, message);
    editor.dispatchEvent(new Event('input', {bubbles: true}));
    return 'filled';
  }
  if (editor.value !== message) return null;
  const icons = [...chat.querySelectorAll('svg path[d^="M4 14.497v3.724L18.409 12"]')];
  let send = icons.length === 1 ? icons[0].closest('svg')?.parentElement : null;
  if (!send) {
    // Fallback: a single button next to the input box labelled as send.
    const label = node => [node.getAttribute('aria-label'), node.getAttribute('title'), node.textContent]
      .map(text => (text ?? '').trim()).find(Boolean) ?? '';
    for (let box = editor.parentElement, depth = 0; box && depth < 6 && !send; box = box.parentElement, depth++) {
      const buttons = [...box.querySelectorAll('button, [role="button"], [aria-label], [title]')].filter(node =>
        node.getClientRects().length && !node.contains(editor) && /^(送出|發送|傳送|send)$/i.test(label(node)));
      if (buttons.length === 1) send = buttons[0];
      else if (buttons.length > 1) break;
    }
  }
  if (!send || !send.getClientRects().length || send.getAttribute('aria-disabled') === 'true') return null;
  send.click();
  return 'clicked';
}

function searchChat(action, number, buyer) {
  if (location.pathname !== '/new-webchat/conversations') return null;
  const input = document.querySelector('#sidebar input[placeholder="搜尋全部"]');
  if (!input || !input.getClientRects().length) return null;
  if (action === 'search') {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    input.focus();
    setter.call(input, number);
    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', code: 'Enter', bubbles: true}));
    return true;
  }
  if (input.value.toUpperCase() !== number) return null;
  const sidebar = document.querySelector('#sidebar');
  let rows = [...document.querySelectorAll('#sidebar .SW7LUhQFDH')].filter(row => {
    const order = row.querySelector('.VDgFLd0Nkb [title]');
    return order?.getAttribute('title')?.toUpperCase() === number && row.getClientRects().length;
  });
  if (rows.length) {
    if (rows.some(row => row.querySelector('.RWr1KSlda2')?.getAttribute('title') !== buyer)) return null;
    rows[0].click();
    return true;
  }
  // Fallback when Shopee renames its class names: find the order number in the result list,
  // then the smallest block around it that also shows this buyer's name.
  if (!sidebar || !buyer) return null;
  const showsBuyer = node => node.getAttribute('title') === buyer || node.textContent.trim() === buyer;
  const orders = [...sidebar.querySelectorAll('[title]')].filter(node =>
    node.getClientRects().length && node.getAttribute('title').trim().toUpperCase() === number);
  rows = orders.map(node => {
    for (let row = node.parentElement, depth = 0; row && row !== sidebar && depth < 8; row = row.parentElement, depth++) {
      if ([...row.querySelectorAll('*')].some(showsBuyer)) {
        const ordersInRow = [...row.querySelectorAll('[title]')].filter(item =>
          item.getAttribute('title').trim().toUpperCase() === number);
        return ordersInRow.length === 1 ? row : null;
      }
    }
    return null;
  });
  if (!rows.length || rows.some(row => !row)) return null;
  rows[0].click();
  return true;
}

async function deliverPickup(tabId, buyer, path, message, keys, onSent = {}, templateSource, deadlineText) {
  // Only the first arrival notice of an order uses the looser order-based matching.
  // Later-package notices and reminders must match their own text exactly.
  const firstNoticeNumber = /^pickupMessage:([A-Z0-9]+)$/i.exec(keys[0] ?? '')?.[1] ?? null;
  const interact = action => execute(tabId, orderChat, [action, buyer, path, message, firstNoticeNumber]);
  const filled = await waitFor(() => interact('fill')).catch(error => {
    throw new Error(chatErrorPrefix + '找不到輸入框或買家名稱。' + error.message);
  });
  if (filled === 'duplicate') throw new Error('對話已出現相同通知，已阻止重複送出。');
  if (filled === 'draft') throw new Error('聊聊輸入框已有草稿，已停止發送。');
  await waitWhilePaused();
  const attemptedAt = Date.now();
  const record = status => Object.fromEntries(keys.map(key => [key, {
    status, time: attemptedAt, ...(templateSource && {templateSource, message, ...(deadlineText && {deadlineText})})
  }]));
  const pending = record('pending');
  const trackingUpdate = Object.entries(onSent).find(([key]) => key.startsWith(trackingPrefix))?.[1];
  if (firstNoticeNumber || trackingUpdate) Object.assign(pending[keys[0]], {message, tracking: trackingUpdate});
  await chrome.storage.local.set(pending);
  let sendReason = '聊聊未回傳點擊結果，需核對原對話。';
  try {
    const clicked = await interact('send');
    if (clicked !== 'clicked') {
      await chrome.storage.local.remove(keys);
      throw new Error(chatErrorPrefix + '無法核對送出按鈕或買家，未執行發送。');
    }
    sendReason = '已點送出，但未在聊聊找到可確認的訊息。';
    await waitFor(() => interact('verify').catch(() => false));
    sendReason = '聊聊已確認訊息，但寫入已發送紀錄時發生錯誤。';
    await chrome.storage.local.set({...record('sent'), ...onSent});
  } catch (error) {
    const saved = await chrome.storage.local.get(keys);
    if (keys.some(key => saved[key])) {
      const unresolved = keys.filter(key => saved[key]?.status === 'pending' && saved[key].time === attemptedAt);
      if (unresolved.length) {
        await chrome.storage.local.set(Object.fromEntries(unresolved.map(key => [key, {
          ...saved[key], sendReason
        }]))).catch(() => {});
      }
      throw new Error('發送結果待確認，已鎖定這筆避免重複發送。');
    }
    throw error;
  }
}

async function verifyPickupOrder(tabId, order) {
  const url = new URL(order.url);
  if (url.origin !== 'https://seller.shopee.tw' || !/^\/portal\/sale\/order\/\d+\/?$/.test(url.pathname)) {
    throw new Error('訂單網址無法驗證。');
  }
  await waitFor(() => chrome.tabs.get(tabId), loaded =>
    loaded.status === 'complete' && loaded.url && new URL(loaded.url).origin === url.origin &&
    new URL(loaded.url).pathname === url.pathname);
  const packages = await readStablePackages(tabId);
  const verifiedOrder = await execute(tabId, readOrderNumber);
  if (verifiedOrder?.toUpperCase() !== order.orderNumber.toUpperCase()) throw new Error('詳情頁的訂單編號不一致。');
  return packages;
}

function readOrderBuyer() {
  const names = document.querySelectorAll('.user-view-item .username');
  return names.length === 1 ? names[0].textContent.trim() : null;
}

const chatPath = '/new-webchat/conversations';
const chatErrorPrefix = '聊聊：';
async function openPickupChat(allowPaused = false) {
  if (!allowPaused) await waitWhilePaused();
  return chrome.tabs.create({
    url: 'https://seller.shopee.tw' + chatPath + '#/',
    active: false,
    pinned: true
  });
}

async function closePickupTabs(...tabs) {
  await Promise.all(tabs.filter(tab => Number.isInteger(tab?.id))
    .map(tab => chrome.tabs.remove(tab.id).catch(() => {})));
}

async function retryPickupPage(work, reset) {
  const {autoReconcilePickup} = await chrome.storage.local.get('autoReconcilePickup');
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      // An ambiguous send already has a pending record and must go through chat reconciliation.
      if (autoReconcilePickup === false || attempt >= 2 ||
          !/等待頁面資料逾時|Frame with ID \d+ was removed|No frame with id|No tab with id|frame was detached/i.test(error.message)) throw error;
      await reset();
      await sleep(1500 * (attempt + 1));
      await waitWhilePaused();
    }
  }
}

async function openBatchChat() {
  const {batchChatTabId} = await chrome.storage.local.get('batchChatTabId');
  const chatUrl = 'https://seller.shopee.tw' + chatPath;
  const existing = Number.isInteger(batchChatTabId)
    ? await chrome.tabs.get(batchChatTabId).catch(() => null) : null;
  await waitWhilePaused();
  let chat;
  if (existing?.url?.split('#')[0] === chatUrl) {
    chat = existing.pinned ? existing : await chrome.tabs.update(existing.id, {pinned: true});
  } else {
    chat = await chrome.tabs.create({url: chatUrl + '#/', active: false, pinned: true});
  }
  await chrome.storage.local.set({batchChatTabId: chat.id});
  return chat;
}

async function openOrderConversation(chat, detail, number, allowPaused = false) {
  const buyer = await waitFor(() => execute(detail.id, readOrderBuyer, [], allowPaused).catch(() => null));
  try {
    await waitFor(() => execute(chat.id, searchChat, ['search', number, buyer], allowPaused).catch(() => null));
    await waitFor(() => execute(chat.id, searchChat, ['select', number, buyer], allowPaused));
  } catch (error) {
    throw new Error(chatErrorPrefix + '找不到這筆訂單的買家對話。' + error.message);
  }
  return buyer;
}

function trackOrder(order, packages, sentAt) {
  return {
    url: order.url,
    orderNumber: order.orderNumber.toUpperCase(),
    sentAt,
    packages: packages.filter(item => item.tracking && item.status === '待取件')
      .map(({tracking, date, deadline, pickupDays, carrier}) =>
        ({tracking, date, deadline, pickupDays, carrier, notifiedAt: sentAt})),
    // Every package that has had an arrival notice, including ones already picked up.
    notified: packages.filter(item => item.tracking && item.status === '待取件').map(item => item.tracking)
  };
}

let batchActive = false;
async function reconcilePickupBatch({automatic = false} = {}) {
  const saved = await chrome.storage.local.get(null);
  if (active || batchActive) throw new Error('請等目前工作結束。');
  if (automatic && (saved.scanPaused || saved.autoReconcilePickup === false)) return;
  const urls = new Map((saved.results?.orders ?? saved.results?.candidates ?? []).filter(row =>
    /^[A-Z0-9]{10,24}$/i.test(row.orderNumber ?? '') &&
    /^https:\/\/seller\.shopee\.tw\/portal\/sale\/order\/\d+\/?(?:#\/?)?$/.test(row.url ?? '')
  ).map(row => [row.orderNumber.toUpperCase(), row.url]));
  const pendingByNotice = new Map();
  for (const [key, record] of Object.entries(saved)) {
    if (record?.status !== 'pending') continue;
    const arrival = /^pickupMessage:([A-Z0-9]{10,24})$/.exec(key);
    const later = /^pickupMessage:([A-Z0-9]{10,24}):[A-Z0-9-]+$/.exec(key);
    const reminder = /^pickupReminder:([A-Z0-9]{10,24}):[A-Z0-9-]+:[012]$/.exec(key);
    const number = (arrival ?? reminder ?? later)?.[1];
    if (!number) continue;
    const id = arrival ? key : JSON.stringify([number, record.time, record.message]);
    // A later-package notice is checked like a reminder: by its exact text.
    if (!pendingByNotice.has(id)) pendingByNotice.set(id, {number, time: record.time,
      reminder: Boolean(reminder || later), later: Boolean(later), keys: []});
    pendingByNotice.get(id).keys.push(key);
  }
  const pending = [...pendingByNotice.values()].map(row => {
    const record = saved[row.keys[0]];
    const trackedUrl = record.tracking?.url ?? saved[trackingPrefix + row.number]?.url;
    const url = urls.get(row.number) ?? (validOrderUrl(trackedUrl) ? trackedUrl : null);
    const blocked = row.reminder && (!record.message || !record.message.includes(row.number))
      ? '到期提醒缺少可核對的原文' : !url ? '缺少可用的訂單連結' : '';
    return {...row, url, blocked, lastChecked: record.reconcileCheckedAt ?? 0};
  }).sort((a, b) => a.lastChecked - b.lastChecked || b.time - a.time);
  const started = Date.now();
  const eligible = automatic ? pending.filter(row => !row.blocked && started - row.lastChecked >= 6 * 3600000)
    .sort((a, b) => Number(taipeiDay(b.time) === taipeiDay(started)) -
      Number(taipeiDay(a.time) === taipeiDay(started)) || a.lastChecked - b.lastChecked || b.time - a.time) : pending;
  const selected = automatic ? eligible.slice(0, 12) : eligible;
  const reminderRun = saved.reminderRun;
  const reasons = Object.fromEntries(pending.filter(row => row.blocked).map(row => [row.number, row.blocked]));
  const run = {running: true, total: selected.length, pendingTotal: pending.length, checked: 0, confirmed: 0,
    reasons, automatic};
  batchActive = true;
  let detail;
  let chat;
  try {
    await chrome.storage.local.set({pickupReconcile: run});
    if (!selected.length) return;
    for (const row of selected) {
      if (automatic && run.checked > 0 && Date.now() - started >= 120000) break;
      if (automatic && (await chrome.storage.local.get('autoReconcilePickup')).autoReconcilePickup === false) {
        run.interrupted = true;
        break;
      }
      const record = saved[row.keys[0]];
      const {url} = row;
      let reason = row.blocked;
      if (!reason) {
        try {
          if (automatic) await waitWhilePaused();
          reason = '無法開啟背景聊聊或訂單分頁';
          chat ??= await openPickupChat(!automatic);
          detail ??= await chrome.tabs.create({active: false, pinned: true});
          reason = '無法開啟或核對訂單頁';
          await chrome.tabs.update(detail.id, {url});
          await waitFor(() => execute(detail.id, readOrderNumber, [], !automatic).catch(() => null),
            number => number === row.number);
          reason = '無法開啟或核對買家聊聊';
          const buyer = await openOrderConversation(chat, detail, row.number, !automatic);
          reason = record.message ? '目前可讀的聊聊內容未比對到原通知' : '舊紀錄缺原文，目前可讀的聊聊內容未比對到已知通知';
          const readReasons = {
            wrongPage: '聊聊未停留在對話頁',
            buyerUnavailable: '無法辨識目前對話的買家',
            historyUnavailable: '未找到目前對話的訊息區',
            historyEmpty: '訊息區尚無可讀的對話文字'
          };
          const noMatch = reason;
          const match = await waitFor(async () => {
            const result = await execute(chat.id, orderChat,
              [row.reminder ? 'reconcileReminder' : 'reconcile', buyer, chatPath,
                record.message ?? '', row.reminder ? null : row.number], !automatic).catch(() => null);
            reason = readReasons[result] ?? (result === null ? '無法讀取聊聊頁面' : noMatch);
            return result;
          }, value => value === true);
          if (match) {
            const confirmedAt = Date.now();
            const updates = Object.fromEntries(row.keys.map(key => {
              const {tracking, ...original} = saved[key];
              return [key, {...original, status: 'sent', reconciled: true, confirmedAt}];
            }));
            if (record.tracking) updates[trackingPrefix + row.number] = record.tracking;
            reason = '已找到通知，但寫入補登紀錄失敗';
            await chrome.storage.local.set(updates);
            Object.assign(saved, updates);
            if (row.reminder && !row.later && reminderRun?.failures?.some(issue => issue.number === row.number &&
                issue.error.startsWith('發送結果待確認')) &&
                !pending.some(other => other.reminder && other.number === row.number &&
                  other.keys.some(key => saved[key]?.status === 'pending'))) {
              reminderRun.failures = reminderRun.failures.filter(issue =>
                issue.number !== row.number || !issue.error.startsWith('發送結果待確認'));
              reminderRun.sent++;
              (reminderRun.sentRows ??= []).push({number: row.number,
                source: (record.templateSource ?? '到期提醒') + '（聊聊補登）'});
              await chrome.storage.local.set({reminderRun});
            }
            reason = '';
            run.confirmed++;
          }
        } catch {
          // Keep the pending record when the conversation cannot be verified.
        }
      }
      if (reason) {
        run.reasons[row.number] = reason;
        if (!row.blocked && saved[row.keys[0]]?.status === 'pending') {
          const reconcileCheckedAt = Date.now();
          await chrome.storage.local.set(Object.fromEntries(row.keys.map(key =>
            [key, {...saved[key], reconcileCheckedAt, reconcileReason: reason}])));
        }
      }
      run.checked++;
      await chrome.storage.local.set({pickupReconcile: run});
    }
  } catch (error) {
    run.error = error.message;
  } finally {
    await closePickupTabs(detail, chat);
    run.running = false;
    run.finished = Date.now();
    batchActive = false;
    await chrome.storage.local.set({pickupReconcile: run});
  }
}

async function autoReconcilePickupBatch() {
  const {autoReconcilePickup, scanPaused} = await chrome.storage.local.get(['autoReconcilePickup', 'scanPaused']);
  if (autoReconcilePickup === false || scanPaused || active || batchActive) return;
  await reconcilePickupBatch({automatic: true});
}

async function sendLaterPackages(order, number, packages, getChat, detail) {
  const trackKey = trackingPrefix + number;
  const tracked = (await chrome.storage.local.get(trackKey))[trackKey];
  const notified = new Set(tracked?.notified ?? tracked?.packages?.map(item => item.tracking) ?? []);
  // Older records that do not say which packages were notified are left alone, to avoid repeat messages.
  if (!tracked || !notified.size) throw new Error('已發送過');
  const later = packages.filter(item => item.tracking && item.status === '待取件' && !notified.has(item.tracking));
  if (!later.length) throw new Error('已發送過');
  const keys = later.map(item => 'pickupMessage:' + number + ':' + item.tracking);
  const existing = await chrome.storage.local.get(keys);
  if (keys.some(key => existing[key])) throw new Error('已發送過或待確認（後到包裹）');
  const { [notificationKey]: notices } = await chrome.storage.local.get(notificationKey);
  if (notices?.enabled?.arrival === false) throw new Error('到店通知已關閉。');
  const custom = customNotification(notices, 'arrival', number, later);
  const note = '\n（本次通知的包裹：物流單號 ' + later.map(item => item.tracking).join('、') + '）';
  const message = (custom === null ? firstPickupMessage(number, later) : custom.message) + note;
  const sentAt = Date.now();
  const update = {
    ...tracked,
    packages: [...(tracked.packages ?? []), ...trackOrder(order, later, sentAt).packages],
    notified: [...notified, ...later.map(item => item.tracking)]
  };
  const chat = await getChat();
  const buyer = await openOrderConversation(chat, detail, number);
  await deliverPickup(chat.id, buyer, chatPath, message, keys, {[trackKey]: update},
    '後到包裹到店通知 · ' + (custom?.source ?? '通用文案（物流不明或不一致）'), custom?.deadlineText);
  return '已發送（後到包裹）';
}

async function sendBatch(scanResult) {
  if (batchActive || active) return;
  const settings = await chrome.storage.local.get(['scanPaused', 'autoSendAfterScan', notificationKey]);
  if (batchActive || active || (scanResult ? settings.autoSendAfterScan === false : settings.scanPaused)) return;
  batchActive = true;
  const batch = {running: true, automatic: Boolean(scanResult), sent: 0, skipped: 0, rows: []};
  let chat;
  let detail;
  try {
    const results = scanResult ?? (await chrome.storage.local.get('results')).results;
    const orders = [...new Map((results?.candidates ?? []).filter(order =>
      order.ready && /^[A-Z0-9]{10,}$/i.test(order.orderNumber ?? '')
    ).map(order => [order.orderNumber.toUpperCase(), order])).values()];
    batch.total = orders.length;
    await chrome.storage.local.set({batch});
    if (settings[notificationKey]?.enabled?.arrival === false) {
      batch.error = '到店通知已在通知設定關閉。';
      return;
    }
    if (!orders.length) return;
    await waitWhilePaused();
    const resetTabs = async () => {
      await closePickupTabs(detail, chat);
      detail = chat = undefined;
    };
    for (const order of orders) {
      await waitWhilePaused();
      const number = order.orderNumber.toUpperCase();
      const key = 'pickupMessage:' + number;
      let status;
      try {
        await retryPickupPage(async () => {
        const prior = (await chrome.storage.local.get(key))[key];
        if (prior && prior.status !== 'sent') throw new Error('上次發送待確認');
        if (prior) {
          // Skip the page visit when every package of the order has already had a notice.
          const tracked = (await chrome.storage.local.get(trackingPrefix + number))[trackingPrefix + number];
          const notified = tracked?.notified ?? tracked?.packages?.map(item => item.tracking) ?? [];
          if (!notified.length || (Number.isSafeInteger(order.packages) && notified.length >= order.packages)) {
            throw new Error('已發送過');
          }
        }
        await waitWhilePaused();
        detail ??= await chrome.tabs.create({active: false, pinned: true});
        await chrome.tabs.update(detail.id, {url: order.url});
        const packages = await verifyPickupOrder(detail.id, order);
        if (prior) {
          // The order already had an arrival notice. Send one more only for packages
          // that reached the store later (split shipments).
          status = await sendLaterPackages(order, number, packages, async () => chat ??= await openPickupChat(), detail);
          return;
        }
        const tracked = trackOrder(order, packages, Date.now());
        if (!tracked.packages.length) throw new Error('這筆訂單已無確認到店待取的包裹。');
        const { [notificationKey]: notices } = await chrome.storage.local.get(notificationKey);
        if (notices?.enabled?.arrival === false) throw new Error('到店通知已關閉。');
        const ready = packages.filter(item => item.tracking && item.status === '待取件');
        const custom = customNotification(notices, 'arrival', number, ready);
        const message = custom === null ? firstPickupMessage(number, packages) :
          custom.message + (ready.length < packages.length ? '\n本則通知僅適用於已到店的部分包裹。' : '');
        chat ??= await openPickupChat();
        const buyer = await openOrderConversation(chat, detail, number);
        await deliverPickup(chat.id, buyer, chatPath, message, [key], {[trackingPrefix + number]: tracked},
          '到店通知 · ' + (custom?.source ?? '通用文案（物流不明或不一致）'), custom?.deadlineText);
        status = '已發送';
        }, resetTabs);
        batch.sent++;
      } catch (error) {
        batch.skipped++;
        status = error.message;
      }
      batch.rows.push({number, status, processedAt: Date.now()});
      await chrome.storage.local.set({batch});
      await sleep(600);
    }
  } catch (error) {
    batch.error = error.message;
  } finally {
    await closePickupTabs(detail, chat);
    batch.running = false;
    batch.finished = Date.now();
    batchActive = false;
    await chrome.storage.local.set({batch});
  }
}

function checkTrackedPackages(order, livePackages, today) {
  const due = [];
  const remaining = order.packages.flatMap(saved => {
    const latest = livePackages.find(item => item.tracking === saved.tracking);
    if (latest?.terminal) return [];
    const updated = latest?.status === '待取件' ? {
      ...saved, date: latest.date || saved.date, deadline: latest.deadline || saved.deadline,
      pickupDays: latest.pickupDays || saved.pickupDays,
      carrier: latest.carrier || saved.carrier
    } : saved;
    const deadline = pickupDeadline(updated);
    if ((deadline !== null && today > deadline + 3) || today > taipeiDay(order.sentAt) + 30) return [];
    const offset = deadline === null ? null : deadline - today;
    // Any day from 2 days before the deadline up to the deadline itself. A reminder missed
    // because Chrome was closed is caught up on the next run (see runReminders).
    const notifiedDay = taipeiDay(saved.notifiedAt ?? order.sentAt);
    if (latest?.status === '待取件' && today > notifiedDay && offset !== null && offset >= 0 && offset <= 2) {
      const carrier = updated.carrier || (updated.pickupDays === 5 ? '蝦皮店到店' : null);
      const base = 'pickupReminder:' + order.orderNumber + ':' + saved.tracking + ':';
      due.push({offset, base, tracking: saved.tracking, store: latest.store, carrier, deadline: updated.deadline,
        date: updated.date, pickupDays: updated.pickupDays, key: base + offset});
    }
    return [updated];
  });
  return {remaining, due};
}

function pickedUpInScan(results) {
  return new Map((results?.orders ?? []).filter(row => row.confirmedPickedUp && row.orderNumber && validOrderUrl(row.url))
    .map(row => [row.orderNumber, new URL(row.url).pathname.replace(/\/$/, '')]));
}

async function runReminders({checkOnly = false, scanResult} = {}) {
  if (active || batchActive) return false;
  const saved = await chrome.storage.local.get(null);
  if (saved.scanPaused || active || batchActive) return false;
  batchActive = true;
  const reminderRun = {running: true, checkOnly, sent: 0, checked: 0, processed: 0, tracked: 0, pending: 0,
    unknownDeadline: 0, failures: [], deadlineRows: [], sentRows: []};
  const pickedUp = pickedUpInScan(scanResult);
  let detail;
  let chat;
  try {
    const orders = new Map(Object.entries(saved).filter(([key, order]) =>
      key.startsWith(trackingPrefix) && order?.packages?.length
    ).map(([, order]) => [order.orderNumber, order]));
    for (const order of saved.results?.candidates ?? []) {
      const number = order.orderNumber?.toUpperCase();
      const prior = saved['pickupMessage:' + number];
      if (number && prior?.status === 'sent' && prior.time && !saved[trackingPrefix + number]) {
        // Earlier versions recorded the order but did not record which packages were notified.
        orders.set(number, {...order, orderNumber: number, sentAt: prior.time, legacy: true});
      }
    }
    reminderRun.total = orders.size;
    await chrome.storage.local.set({reminderRun});
    if (!orders.size) return true;
    await waitWhilePaused();
    for (let order of orders.values()) {
      await waitWhilePaused();
      const number = order.orderNumber;
      const trackKey = trackingPrefix + number;
      try {
        if (validOrderUrl(order.url) && (saved[pickupCompletedKey(order.url)] === number.toUpperCase() ||
            pickedUp.get(number) === new URL(order.url).pathname.replace(/\/$/, ''))) {
          if (!checkOnly) await chrome.storage.local.set({[trackKey]: {...order, packages: []}});
          reminderRun.reusedPickedUp = (reminderRun.reusedPickedUp ?? 0) + 1;
          reminderRun.checked++;
          continue;
        }
        const live = await retryPickupPage(async () => {
          detail ??= await chrome.tabs.create({active: false, pinned: true});
          await chrome.tabs.update(detail.id, {url: order.url});
          return verifyPickupOrder(detail.id, order);
        }, async () => {
          await closePickupTabs(detail, chat);
          detail = chat = undefined;
        });
        if (live.every(item => item.status === '已取件')) {
          await rememberCompletedPickup(order.url, number);
        }
        if (order.legacy) {
          order = trackOrder(order, live.length === 1 ? live : [], order.sentAt);
          if (!order.packages.length) {
            if (!checkOnly) await chrome.storage.local.set({[trackKey]: order});
            continue;
          }
        }
        const today = taipeiDay();
        const {remaining, due} = checkTrackedPackages(order, live, today);
        if (!checkOnly) await chrome.storage.local.set({[trackKey]: {...order, packages: remaining}});
        reminderRun.checked++;
        reminderRun.tracked += remaining.length;
        const readyTracking = new Set(live.filter(item => item.status === '待取件' && !item.terminal).map(item => item.tracking));
        const waiting = remaining.filter(item => readyTracking.has(item.tracking));
        reminderRun.pending += waiting.length;
        for (const item of waiting) {
          const deadline = pickupDeadline(item);
          const days = deadline === null ? null : deadline - today;
          if (days === null) reminderRun.unknownDeadline++;
          if (days === null || (days >= 0 && days <= 2)) {
            reminderRun.deadlineRows.push({
              number, url: order.url, tracking: item.tracking, days,
              date: deadline === null ? null : new Date(deadline * dayMs).toISOString().slice(0, 10),
              estimated: deadline !== null && calendarDay(item.deadline) === null,
              missingDate: days === null && calendarDay(item.date) === null,
              missingCarrier: days === null && !item.pickupDays
            });
          }
        }
        if (!checkOnly) {
          const { [notificationKey]: notices } = await chrome.storage.local.get(notificationKey);
          const enabled = offset => notices?.enabled?.['reminder' + offset] !== false;
          const fresh = due.flatMap(item => {
            // Nothing more once this reminder, or a later one, has gone out.
            if ([0, 1, 2].some(offset => offset <= item.offset && saved[item.base + offset])) return [];
            // On the deadline day, fall back to the 1-day reminder if the deadline-day one is switched off.
            const sendOffset = enabled(item.offset) ? item.offset :
              item.offset === 0 && enabled(1) ? 1 : null;
            if (sendOffset === null || saved[item.base + sendOffset]) return [];
            return [{...item, offset: sendOffset, dueOffset: item.offset,
              key: item.base + sendOffset}];
          });
          if (fresh.length) {
            const type = 'reminder' + Math.min(...fresh.map(item => item.offset));
            const template = customNotification(notices, type, number, fresh);
            const message = template?.message ?? reminderMessage(number, fresh);
            const source = notificationTypes[type] + ' · ' + (template?.source ?? '通用文案（物流不明或不一致）');
            await retryPickupPage(async () => {
              const keys = fresh.map(item => item.key);
              const current = await chrome.storage.local.get(keys);
              if (keys.some(key => current[key])) throw new Error('已存在通知紀錄，交由聊聊複查。');
              if (!detail) {
                detail = await chrome.tabs.create({active: false, pinned: true});
                await chrome.tabs.update(detail.id, {url: order.url});
                const latest = await verifyPickupOrder(detail.id, order);
                const currentDue = checkTrackedPackages(order, latest, taipeiDay()).due;
                if (!fresh.every(item => currentDue.some(current =>
                  current.base === item.base && current.offset === item.dueOffset))) {
                  throw new Error('重查後已不符合到期提醒條件。');
                }
              }
              chat ??= await openPickupChat();
              const buyer = await openOrderConversation(chat, detail, number);
              await deliverPickup(chat.id, buyer, chatPath, message, keys, {}, source, template?.deadlineText);
            }, async () => {
              await closePickupTabs(detail, chat);
              detail = chat = undefined;
            });
            reminderRun.sentRows.push({number, source});
            reminderRun.sent++;
          }
        }
      } catch (error) {
        reminderRun.failures.push({number, error: error.message});
      } finally {
        reminderRun.processed++;
        await chrome.storage.local.set({reminderRun});
      }
      await sleep(400);
    }
  } catch (error) {
    reminderRun.error = error.message;
  } finally {
    await closePickupTabs(detail, chat);
    reminderRun.running = false;
    reminderRun.finished = new Date().toISOString();
    batchActive = false;
    await chrome.storage.local.set(checkOnly ? {reminderRun} : {
      reminderRun, lastReminderSend: reminderRun.sent
    });
  }
  return true;
}

chrome.runtime.onMessage.addListener(message => {
  if (!refreshActive && message.action === 'scan') {
    const sample = message.sample?.trim();
    void start(sample).then(() => sample ? undefined : autoReconcilePickupBatch());
  }
  if (!refreshActive && message.action === 'sendBatch') void sendBatch().then(autoReconcilePickupBatch);
  if (message.action === 'recoverStatus') void recoverInterruptedStatus();
});

async function recoverInterruptedStatus() {
  const keys = ['results', 'batch', 'reminderRun', 'pickupReconcile', 'pickupRefresh'];
  const saved = await chrome.storage.local.get(keys);
  const updates = {};
  for (const key of keys) {
    const stillRunning = key === 'pickupRefresh' ? refreshActive : key === 'results' ? active : batchActive;
    if (saved[key]?.running && !stillRunning) {
      updates[key] = {...saved[key], running: false, interrupted: true};
    }
  }
  if (saved.results?.autoSendQueued && !active && !batchActive) {
    updates.results = {...saved.results, autoSendQueued: false, running: false, interrupted: true};
  }
  if (Object.keys(updates).length) await chrome.storage.local.set(updates);
}

const backupRecordKey = /^(?:pickupMessage:[A-Z0-9]{10,}(?::[A-Z0-9-]{1,80})?|pickupTracking:[A-Z0-9]{10,}|pickupReminder:[A-Z0-9]{10,}:[A-Z0-9-]{1,80}:[012])$/i;

function validOrderUrl(url) {
  return typeof url === 'string' &&
    /^https:\/\/seller\.shopee\.tw\/portal\/sale\/order\/\d+\/?(?:#\/?)?$/.test(url);
}

async function importBackup(backup) {
  if (active || batchActive) throw new Error('請等目前的掃描或發送完成，再匯入備份。');
  if (backup?.format !== 'shopee-pickup-backup' || backup.version !== 1 ||
      !backup.data || typeof backup.data !== 'object' || Array.isArray(backup.data)) {
    throw new Error('這個檔案不是蝦米攏災備份。');
  }
  batchActive = true;
  try {
    const current = await chrome.storage.local.get(null);
    const updates = {};
    let restored = 0;
    for (const [key, record] of Object.entries(backup.data)) {
      if (!backupRecordKey.test(key) || !record || typeof record !== 'object') continue;
      if (key.startsWith(trackingPrefix)) {
        const number = key.slice(trackingPrefix.length);
        if (!validOrderUrl(record.url) || record.orderNumber !== number || !Number.isFinite(record.sentAt) ||
            !Array.isArray(record.packages) || !record.packages.every(item =>
              typeof item?.tracking === 'string' && /^[A-Z0-9-]{1,80}$/i.test(item.tracking) &&
              [null, undefined, 5, 7].includes(item.pickupDays) &&
              [item.date, item.deadline].every(date => date == null || (typeof date === 'string' && calendarDay(date) !== null))
            )) continue;
        if (current[key]) continue;
      } else {
        if (!['sent', 'pending'].includes(record.status) || !Number.isFinite(record.time)) continue;
        if (current[key]?.status === 'sent' || (current[key] && record.status === 'pending')) continue;
      }
      updates[key] = record;
      restored++;
    }
    const results = backup.data.results;
    const validRows = rows => Array.isArray(rows) && rows.every(row =>
      validOrderUrl(row?.url) && Number.isSafeInteger(row.ready) && row.ready >= 0 &&
      (row.orderNumber == null || (typeof row.orderNumber === 'string' && /^[A-Z0-9]{10,}$/i.test(row.orderNumber))));
    if (!current.results && results && validRows(results.candidates) &&
        validRows(results.orders ?? results.candidates) &&
        [results.scanned, results.failures].every(count => Number.isSafeInteger(count) && count >= 0)) {
      updates.results = {...results, running: false};
    }
    const limit = backup.data.scanLimit;
    if (current.scanLimit === undefined && (limit === null || (Number.isSafeInteger(limit) && limit > 0))) {
      updates.scanLimit = limit;
    }
    const notices = cleanNotificationSettings(backup.data[notificationKey]);
    if (!current[notificationKey] && notices) updates[notificationKey] = notices;
    if (current.autoSendAfterScan === undefined && typeof backup.data.autoSendAfterScan === 'boolean') {
      updates.autoSendAfterScan = backup.data.autoSendAfterScan;
    }
    if (Object.keys(updates).length) await chrome.storage.local.set(updates);
    return {restored, resultsRestored: Boolean(updates.results)};
  } finally {
    batchActive = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.action === 'reconcilePickupBatch' && sender.url === chrome.runtime.getURL('preview.html')) {
    if (refreshActive) {
      respond({ok: false});
      return;
    }
    void reconcilePickupBatch().catch(error => chrome.storage.local.set({
      pickupReconcile: {running: false, error: error.message}
    }));
    respond({ok: true});
    return;
  }
  if (message.action !== 'importBackup') return;
  importBackup(message.backup).then(
    value => respond({ok: true, ...value}),
    error => respond({ok: false, error: error.message})
  );
  return true;
});

function nextTaipeiTime(time, now = new Date()) {
  const [hour, minute] = time.split(':').map(Number);
  const offset = 8 * 60 * 60 * 1000;
  const taipei = new Date(now.getTime() + offset);
  taipei.setUTCHours(hour, minute, 0, 0);
  const next = new Date(taipei.getTime() - offset);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime();
}

async function ensureSchedules() {
  await Promise.all([
    chrome.alarms.clear('daily-pickup-scan'),
    chrome.alarms.clear('daily-pickup-reminder'),
    ...Array.from(pickupSchedules, async ([name, time]) => {
      if (!await chrome.alarms.get(name)) {
        await chrome.alarms.create(name, {when: nextTaipeiTime(time)});
      }
    })
  ]);
}

async function refreshPickup() {
  if (refreshActive || active || batchActive) throw new Error('請等目前工作完成。');
  refreshActive = true;
  const run = {running: true, stage: '準備讀取運送中訂單'};
  try {
    if ((await chrome.storage.local.get('scanPaused')).scanPaused || active || batchActive) {
      throw new Error('請先繼續工作，或等目前工作完成。');
    }
    await chrome.storage.local.set({pickupRefresh: run});
    const results = await start();
    run.stage = '準備核對取件期限';
    await chrome.storage.local.set({pickupRefresh: run});
    await waitWhilePaused();
    await runReminders({scanResult: results});
    run.stage = '準備核對聊聊紀錄';
    await chrome.storage.local.set({pickupRefresh: run});
    await waitWhilePaused();
    await autoReconcilePickupBatch();
    run.error = results?.error;
  } catch (error) {
    run.error = error.message;
  } finally {
    run.running = false;
    run.finished = Date.now();
    await chrome.storage.local.set({pickupRefresh: run}).finally(() => { refreshActive = false; });
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL('preview.html')) return;
  const operation = message.action === 'refreshPickup' ? refreshPickup() :
    message.action === 'checkReminders' ? (refreshActive ? Promise.resolve(false) : runReminders({checkOnly: true})) : null;
  if (!operation) return;
  operation.then(ok => respond({ok: ok !== false}), error => respond({ok: false, error: error.message}));
  return true;
});

chrome.runtime.onInstalled.addListener(() => { void ensureSchedules(); });
function productCardChat(action, buyer, product) {
  if (location.pathname !== '/new-webchat/conversations') return null;
  const knownHeader = document.querySelector('.UcYjICexD_');
  const messages = document.querySelector('#messageSection');
  const headerMatches = knownHeader ? [knownHeader] : messages ? [...document.querySelectorAll('div, span, p, h1, h2, h3, h4, a')]
    .filter(node => node.getClientRects().length && !node.closest('#sidebar') && !messages.contains(node) &&
      node.textContent.trim() === buyer &&
      node.getBoundingClientRect().bottom <= messages.getBoundingClientRect().top + 5 &&
      ![...node.children].some(child => child.textContent.trim() === buyer)) : [];
  if (headerMatches.length !== 1 || headerMatches[0].textContent.trim() !== buyer) return null;
  const visible = node => node.getClientRects().length > 0;
  const normalize = text => text.trim().replace(/\s+/g, ' ');
  const label = (root, value) => [...root.querySelectorAll('button, [role="button"], span, div')]
    .filter(node => visible(node) && normalize(node.textContent) === value &&
      ![...node.children].some(child => normalize(child.textContent) === value && visible(child)));
  const title = normalize(product);
  const history = document.querySelector('#messageSection');
  if (!history) return null;
  if (action === 'count') return label(history, title).length;
  const inputs = [...document.querySelectorAll('input[placeholder="搜尋商品名稱"]')].filter(visible);
  if (action === 'open') {
    if (inputs.length === 1) return true;
    const tabs = label(document, '商品').filter(node => !history.contains(node));
    if (tabs.length === 1) tabs[0].click();
    return null;
  }
  const [input] = inputs;
  if (!input || inputs.length !== 1) return null;
  if (action === 'search') {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, product);
    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', code: 'Enter', bubbles: true}));
    return true;
  }
  if (normalize(input.value) !== title) return null;
  let panel = input.parentElement;
  while (panel && panel !== document.body && !label(panel, '送出').length) panel = panel.parentElement;
  if (!panel || panel === document.body || panel.contains(history)) return null;
  const matches = label(panel, title);
  if (matches.length !== 1) return null;
  let row = matches[0].parentElement;
  while (row && row !== panel) {
    const buttons = label(row, '送出');
    if (buttons.length > 1) return null;
    if (buttons.length === 1) {
      if (label(row, '詳情').length !== 1) return null;
      const target = buttons[0].closest('button,[role="button"],[aria-disabled]') ?? buttons[0];
      if (!row.contains(target) || target.disabled || target.getAttribute('aria-disabled') === 'true') return null;
      if (action === 'send') target.click();
      return true;
    }
    row = row.parentElement;
  }
  return null;
}

async function sendRepurchaseCard(chat, buyer, product) {
  const interact = action => execute(chat.id, productCardChat, [action, buyer, product]);
  await waitFor(() => interact('open'));
  await waitFor(() => interact('search'));
  await waitFor(() => interact('match')).catch(() => {
    throw new Error('找不到唯一符合完整名稱的商品，請核對賣場商品名稱。');
  });
  const count = await interact('count');
  if (count === null) throw new Error('聊聊買家已變更，請重新選擇。');
  const key = 'repurchaseCard:' + JSON.stringify([buyer, product.replace(/\s+/g, ' ')]);
  const saved = (await chrome.storage.local.get(key))[key];
  if (saved?.status === 'pending') throw new Error('上一次商品卡結果待確認，請先查看聊聊紀錄。');
  if (saved?.status === 'sent' && Date.now() - saved.time < dayMs) {
    throw new Error('24 小時內已向這位買家送出相同商品卡。');
  }
  await chrome.storage.local.set({[key]: {status: 'pending', time: Date.now()}});
  if (!await interact('send')) {
    if (saved) await chrome.storage.local.set({[key]: saved});
    else await chrome.storage.local.remove(key);
    throw new Error('無法重新核對買家或商品，請重新搜尋。');
  }
  try {
    await waitFor(() => interact('count'), value => value > count);
  } catch {
    throw new Error('已按送出，聊聊尚未確認卡片。請查看對話，避免重複送出。');
  }
  await chrome.storage.local.set({[key]: {status: 'sent', time: Date.now()}});
}

async function openRepurchaseChat(order, product) {
  if (!/^\d{8,20}$/.test(order?.orderId ?? '') || !/^[A-Z0-9]{10,24}$/.test(order?.orderNumber ?? '') ||
      typeof order?.buyer !== 'string' || !order.buyer.trim()) {
    throw new Error('這筆訂單缺少可核對的資料。');
  }
  const {scanPaused} = await chrome.storage.local.get('scanPaused');
  if (active || batchActive || scanPaused) throw new Error('請等目前工作結束，並確認擴充未暫停。');
  batchActive = true;
  let detail;
  try {
    const url = 'https://seller.shopee.tw/portal/sale/order/' + order.orderId;
    detail = await chrome.tabs.create({url, active: false});
    await waitFor(() => execute(detail.id, readOrderNumber).catch(() => null),
      number => number === order.orderNumber);
    const buyer = await waitFor(() => execute(detail.id, readOrderBuyer).catch(() => null));
    if (buyer !== order.buyer) throw new Error('訂單買家與名單不一致，請重新讀取名單。');
    const chat = await openBatchChat();
    await openOrderConversation(chat, detail, order.orderNumber);
    await chrome.tabs.update(chat.id, {active: true});
    if (product) await sendRepurchaseCard(chat, buyer, product);
  } finally {
    if (detail?.id != null) await chrome.tabs.remove(detail.id).catch(() => {});
    batchActive = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL('repurchase.html')) return;
  let operation;
  if (message.action === 'previewRepurchase') operation = previewRepurchase();
  if (message.action === 'openRepurchaseChat') operation = openRepurchaseChat(message.order);
  if (message.action === 'sendRepurchaseCard' && typeof message.product === 'string' &&
      message.product.trim() && message.product.trim().length <= 160) {
    operation = openRepurchaseChat(message.order, message.product.trim());
  }
  if (!operation) return;
  operation.then(
    value => respond({ok: true, ...value}),
    error => respond({ok: false, error: error.message})
  );
  return true;
});
chrome.runtime.onStartup.addListener(() => { void ensureSchedules(); });
async function runScheduledPickup(alarm, time) {
  await chrome.alarms.create(alarm.name, {when: nextTaipeiTime(time)});
  const key = 'pickupScheduleResult:' + time;
  const run = {day: taipeiDay(alarm.scheduledTime), started: Date.now(), state: 'running', scanned: 0};
  await chrome.storage.local.set({[key]: run});
  try {
    const {scanPaused} = await chrome.storage.local.get('scanPaused');
    const busyReason = () => refreshActive ? '正在執行立即更新' : active ? '正在掃描訂單' :
      batchActive ? '正在發送或核對通知' : '';
    const reason = scanPaused ? '擴充已暫停' : busyReason();
    if (reason) {
      run.state = 'skipped';
      run.reason = reason || busyReason() ||
        ((await chrome.storage.local.get('scanPaused')).scanPaused ? '擴充已暫停' : '排程啟動時有其他工作');
      return;
    }
    const results = await start();
    run.scanned = results?.scanned ?? 0;
    const remindersRan = await runReminders({scanResult: results});
    if (!refreshActive && !active && !batchActive) await autoReconcilePickupBatch();
    const {reminderRun, batch} = await chrome.storage.local.get(['reminderRun', 'batch']);
    const sameBatch = batch?.finished >= run.started;
    const reminderFailures = remindersRan ? reminderRun?.failures?.length ?? 0 : 0;
    const failures = reminderFailures + (sameBatch ? batch.rows.filter(row =>
      !/^(已發送|已發過|發送結果待確認|上次發送待確認)/.test(row.status)).length : 0);
    run.reason = results?.error || (remindersRan ? reminderRun?.error : '未完成取件期限核對') || (sameBatch ? batch.error : null) ||
      (!results ? '未完成訂單掃描' : '') || (failures ? failures + ' 筆需查看' : '');
    run.state = run.reason ? 'attention' : 'done';
    // Several chat failures and nothing sent usually means Shopee changed the chat page.
    const chatErrors = [
      ...(sameBatch ? batch.rows.map(row => row.status) : []),
      ...(remindersRan ? (reminderRun?.failures ?? []).map(issue => issue.error) : [])
    ].filter(text => text?.startsWith(chatErrorPrefix) || text?.startsWith('發送結果待確認')).length;
    const sentCount = (sameBatch ? batch.sent : 0) + (remindersRan ? reminderRun?.sent ?? 0 : 0);
    if (chatErrors >= 2 && sentCount === 0) {
      await notifySeller('chat', '聊聊自動發送可能失效',
        time + ' 排程有 ' + chatErrors + ' 筆在聊聊步驟失敗，沒有成功送出。蝦皮可能改版了，請先手動發送並回報。');
    }
  } catch (error) {
    run.state = 'attention';
    run.reason = error.message;
  } finally {
    run.finished = Date.now();
    await chrome.storage.local.set({[key]: run});
    if (run.state === 'attention') {
      await notifySeller('schedule', '蝦米攏災 Plus ' + time + ' 排程需要查看', run.reason || '請打開擴充功能查看原因。');
    }
  }
}
chrome.alarms.onAlarm.addListener(alarm => {
  const time = pickupSchedules.get(alarm.name);
  if (time) void runScheduledPickup(alarm, time).catch(console.error);
});
