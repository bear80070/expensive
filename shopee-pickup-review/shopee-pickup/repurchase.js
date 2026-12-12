const el = id => document.getElementById(id);
const dateFormat = new Intl.DateTimeFormat('zh-TW', {timeZone: 'Asia/Taipei'});
let selected;
let orders;
let groups = [];
let editingId;
const checkedGroups = new Set();
const groupsKey = 'repurchaseGroups';

function productFromLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !['shopee.tw', 'www.shopee.tw'].includes(url.hostname) ||
        url.username || url.password) return null;
    const match = url.pathname.match(/^\/product\/(\d+)\/(\d+)\/?$/) ??
      url.pathname.match(/-i\.(\d+)\.(\d+)\/?$/);
    return match ? {shopId: match[1], itemId: match[2]} : null;
  } catch {
    return null;
  }
}

function repurchaseBuyers(records, group, now = Date.now()) {
  const day = value => Math.floor((value + 8 * 3600000) / 86400000);
  const latest = new Map();
  for (const {purchase, orderId, orderNumber} of records) {
    if (!purchase?.buyer?.trim() || !Number.isFinite(purchase.purchasedAt) ||
        purchase.purchasedAt < Date.UTC(2020, 0, 1) || purchase.purchasedAt > now) continue;
    const product = purchase.products.find(item => group.itemId
      ? item.itemId === group.itemId && purchase.shopId === group.shopId
      : item.name.toLowerCase().includes(group.query.toLowerCase()));
    if (!product) continue;
    const buyer = purchase.buyer.trim();
    const key = buyer.toLowerCase();
    if ((latest.get(key)?.purchasedAt ?? 0) < purchase.purchasedAt) {
      latest.set(key, {buyer, product: product.name, purchasedAt: purchase.purchasedAt, orderId, orderNumber});
    }
  }
  return [...latest.values()].filter(record => {
    const days = day(now) - day(record.purchasedAt);
    return days >= group.min && days <= group.max;
  }).sort((a, b) => b.purchasedAt - a.purchasedAt);
}

function mergeBuyers(lists) {
  const merged = new Map();
  for (const buyer of lists.flat()) {
    const key = buyer.buyer.toLowerCase();
    if ((merged.get(key)?.purchasedAt ?? 0) < buyer.purchasedAt) merged.set(key, buyer);
  }
  return [...merged.values()].sort((a, b) => b.purchasedAt - a.purchasedAt);
}

function preview() {
  el('preview-buyer').textContent = selected ? '預覽對象 ' + selected.buyer : '範例文案';
  el('message').textContent = el('copy').value.replaceAll('【商品】', () => selected?.product ?? 'iPhone 保護貼');
  el('card-title').textContent = el('product-name').value.trim() || '商品名稱';
  let productUrl;
  try {
    const url = new URL(el('product-link').value.trim());
    if (url.protocol === 'https:' && ['shopee.tw', 'www.shopee.tw'].includes(url.hostname) &&
        !url.username && !url.password) productUrl = url.href;
  } catch {}
  el('card-link').hidden = !productUrl;
  if (productUrl) el('card-link').href = productUrl;
  else el('card-link').removeAttribute('href');
  el('open-chat').disabled = !selected || opening;
  el('send-card').disabled = !selected || opening || !el('product-name').value.trim();
}

let opening = false;
el('product-name').oninput = preview;
el('product-link').oninput = preview;
el('send-card').onclick = async () => {
  const order = selected;
  const product = el('product-name').value.trim();
  if (!order || !product || opening ||
      !confirm('要將「' + product + '」的商品卡送給 ' + order.buyer + ' 嗎？')) return;
  opening = true;
  preview();
  el('card-status').textContent = '正在核對買家及商品…';
  try {
    const result = await chrome.runtime.sendMessage({action: 'sendRepurchaseCard', order, product});
    if (!result?.ok) throw new Error(result?.error ?? '無法確認，請查看聊聊紀錄。');
    el('card-status').textContent = '已在聊聊確認出現商品卡。';
  } catch (error) {
    el('card-status').textContent = error.message;
  } finally {
    opening = false;
    preview();
  }
};
el('open-chat').onclick = async () => {
  if (!selected || opening) return;
  opening = true;
  preview();
  el('card-status').textContent = '正在核對買家並開啟聊聊…';
  try {
    const result = await chrome.runtime.sendMessage({action: 'openRepurchaseChat', order: selected});
    if (!result?.ok) throw new Error(result?.error ?? '開啟聊聊失敗。');
    el('card-status').textContent = '已開啟指定買家的聊聊。請從蝦皮的「商品」選取要送出的商品卡。';
  } catch (error) {
    el('card-status').textContent = error.message;
  } finally {
    opening = false;
    preview();
  }
};

function show() {
  const activeLists = [];
  el('groups').replaceChildren();
  for (const group of groups) {
    const matches = orders ? repurchaseBuyers(orders.orders, group) : null;
    const row = document.createElement('div');
    row.className = 'group-row';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = checkedGroups.has(group.id);
    if (toggle.checked && matches) activeLists.push(matches);
    toggle.onchange = () => {
      if (toggle.checked) checkedGroups.add(group.id);
      else checkedGroups.delete(group.id);
      show();
      toggleFocus(group.id);
    };
    toggle.dataset.group = group.id;
    const label = document.createElement('label');
    label.append(toggle, document.createTextNode(group.name + (matches ? ' · ' + matches.length + ' 位' : '')));
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.textContent = '編輯';
    edit.onclick = () => editGroup(group);
    row.append(label, edit);
    el('groups').append(row);
  }
  if (!groups.length) el('groups').textContent = '尚未建立群組。';
  const matches = mergeBuyers(activeLists);
  el('group-total').textContent = '已選 ' + checkedGroups.size + ' 組' +
    (orders ? '・合併後 ' + matches.length + ' 位' : '');
  if (orders) {
    const usable = orders.orders.filter(row => row.purchase?.buyer && row.purchase.purchasedAt > 0 &&
      row.purchase.products.length).length;
    el('result').textContent = '讀到 ' + orders.seen + ' 筆訂單編號，其中 ' + usable + ' 筆有可用購買資料。' +
      (orders.listFallback ? ' 已從目前列表補查下單日期。此方式只支援商品關鍵字。' : '') +
      (orders.incomplete || usable < orders.seen ? ' 名單僅涵蓋本次讀到的資料。' : '') +
      (groups.some(group => checkedGroups.has(group.id) && group.itemId) &&
        !orders.orders.some(row => row.purchase?.products.some(item => item.itemId))
        ? ' 本次訂單未讀到商品 ID，無法比對商品連結群組。' : '');
  }
  el('buyers').replaceChildren();
  for (const buyer of matches) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = buyer.buyer + ' · ' + dateFormat.format(buyer.purchasedAt) + ' · ' + buyer.product;
    button.onclick = () => { selected = buyer; preview(); };
    li.append(button);
    el('buyers').append(li);
  }
  selected = matches.find(buyer => buyer.buyer === selected?.buyer) ?? matches[0];
  preview();
}

function toggleFocus(id) {
  [...el('groups').querySelectorAll('[data-group]')].find(input => input.dataset.group === id)?.focus();
}

function updateMatchType() {
  const link = el('match-type').value === 'link';
  el('query-label').textContent = link ? '蝦皮商品連結' : '商品關鍵字';
  el('keyword').placeholder = link ? 'https://shopee.tw/product/…' : '例如：玻璃貼';
}

function editGroup(group) {
  editingId = group.id;
  el('group-name').value = group.name;
  el('match-type').value = group.itemId ? 'link' : 'keyword';
  el('keyword').value = group.query;
  el('min').value = group.min;
  el('max').value = group.max;
  el('group-status').textContent = '正在編輯「' + group.name + '」。';
  updateMatchType();
  el('group-name').focus();
}

el('copy').oninput = preview;
el('match-type').onchange = updateMatchType;
el('filters').onsubmit = async event => {
  event.preventDefault();
  const name = el('group-name').value.trim();
  const query = el('keyword').value.trim();
  const min = el('min').valueAsNumber;
  const max = el('max').valueAsNumber;
  const byLink = el('match-type').value === 'link';
  const product = byLink ? productFromLink(query) : null;
  if (!name || !query || min > max || (byLink && !product)) {
    el('group-status').textContent = byLink
      ? '請輸入群組名稱、正確天數及從商品頁複製的完整蝦皮網址。'
      : '請輸入群組名稱、商品關鍵字及正確天數。';
    return;
  }
  if (groups.some(group => group.id !== editingId && group.name === name)) {
    el('group-status').textContent = '已有同名群組，請從清單編輯或改用其他名稱。';
    return;
  }
  const group = {id: editingId ?? crypto.randomUUID(), name, query, min, max, ...product};
  const next = editingId ? groups.map(item => item.id === editingId ? group : item) : [...groups, group];
  el('save-group').disabled = true;
  try {
    await chrome.storage.local.set({[groupsKey]: next});
    groups = next;
    checkedGroups.add(group.id);
    editingId = undefined;
    el('filters').reset();
    updateMatchType();
    el('group-status').textContent = '已儲存「' + name + '」。';
    show();
  } catch {
    el('group-status').textContent = '群組儲存失敗，請再試一次。';
  } finally {
    el('save-group').disabled = false;
  }
};

el('load').onclick = async () => {
  el('load').disabled = true;
  orders = null;
  selected = null;
  el('buyers').replaceChildren();
  preview();
  el('result').textContent = '正在讀取已完成訂單…';
  try {
    const response = await chrome.runtime.sendMessage({action: 'previewRepurchase'});
    if (!response?.ok) throw new Error(response?.error ?? '沒有收到讀取結果。');
    orders = response;
    show();
  } catch (error) {
    el('result').textContent = error.message;
  } finally {
    el('load').disabled = false;
  }
};
void chrome.storage.local.get(groupsKey).then(result => {
  groups = Array.isArray(result[groupsKey]) ? result[groupsKey] : [];
  el('save-group').disabled = false;
  show();
}).catch(() => { el('group-status').textContent = '無法載入已儲存的群組。'; });
preview();
