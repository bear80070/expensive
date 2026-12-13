const byId = id => document.getElementById(id);
function orderDateKey(number) {
  const match = /^(\d{2})(\d{2})(\d{2})[A-Z0-9]+$/i.exec(number ?? '');
  if (!match) return -1;
  const [year, month, day] = match.slice(1).map(Number);
  const time = Date.UTC(2000 + year, month - 1, day);
  const date = new Date(time);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? time : -1;
}

function newestOrdersFirst(rows, numberField) {
  return rows.map(row => ({row, date: orderDateKey(row[numberField])}))
    .sort((a, b) => b.date - a.date)
    .map(entry => entry.row);
}
byId('version').textContent = 'v' + chrome.runtime.getManifest().version;
byId('batch-probe').onclick = async () => {
  const output = byId('batch-probe-result');
  const orderNumber = byId('batch-probe-order').value.trim().toUpperCase();
  output.textContent = '正在讀取目前的訂單分頁…';
  try {
    const tabs = await chrome.tabs.query({url: 'https://seller.shopee.tw/portal/sale/order*'});
    const listings = tabs.filter(tab => new URL(tab.url).pathname === '/portal/sale/order' &&
      new URL(tab.url).searchParams.get('type') === 'shipping');
    if (!listings.length) {
      output.textContent = '請先開啟賣家中心的「運送中」訂單列表。';
      return;
    }
    for (const tab of listings) {
      const entries = await chrome.scripting.executeScript({
        target: {tabId: tab.id},
        world: 'MAIN',
        args: [orderNumber],
        func: number => window[Symbol.for('shopee-pickup.batch-probe')]?.(number)
      }).catch(() => []);
      const {samples, matched} = entries[0]?.result ?? {};
      if (!samples?.length) continue;
      output.textContent = samples.map(sample =>
        sample.method + ' ' + sample.path.split('/').at(-1) + '（HTTP ' + sample.status + '）\n' +
        '狀態文字線索：' + (sample.labels.join('、') || '無') + '\n' +
        '狀態代碼統計：' + (sample.statusCounts.map(([code, count]) => code + ' × ' + count).join('、') || '無') + '\n' +
        '物流相關欄位：' + (sample.fields.join('、') || '無')
      ).join('\n\n');
      if (orderNumber) {
        output.textContent += '\n\n' + (matched
          ? '指定訂單：' + Object.entries(matched).map(([name, values]) => name + ' ' + (values.join('/') || '無')).join('、')
          : '本分頁已觀察到的批次資料沒有這筆訂單。');
      }
      return;
    }
    output.textContent = '尚未觀察到批次回傳。請重新整理「運送中」頁面，等訂單出現後再讀取。';
  } catch {
    output.textContent = '讀取失敗，請確認 Chrome 裡有開啟已登入的賣家中心。';
  }
};
const inputLimit = byId('limit');
const autoSend = byId('auto-send');
autoSend.onchange = () => chrome.storage.local.set({autoSendAfterScan: autoSend.checked});
const autoReconcile = byId('auto-reconcile');
const stuckDaysInput = byId('stuck-days');
const desktopNotices = byId('desktop-notices');
desktopNotices.onchange = () => chrome.storage.local.set({desktopNotices: desktopNotices.checked});
stuckDaysInput.onchange = () => {
  const value = stuckDaysInput.valueAsNumber;
  if (!stuckDaysInput.value) return void chrome.storage.local.remove('stuckDays');
  if (Number.isSafeInteger(value) && value >= 1 && value <= 30) void chrome.storage.local.set({stuckDays: value});
};
void chrome.storage.local.get(['stuckDays', 'desktopNotices']).then(({stuckDays, desktopNotices: enabled}) => {
  stuckDaysInput.value = stuckDays ?? '';
  desktopNotices.checked = enabled !== false;
}).catch(() => {});

function showStuck(results) {
  const rows = results?.stuck ?? [];
  byId('stuck-panel').hidden = !rows.length;
  byId('stuck-title').textContent = '可能漏抓 ' + rows.length + ' 筆（運送中超過 ' + (results?.stuckDays ?? 5) + ' 天）';
  byId('stuck-note').textContent = '還沒偵測到到店。請到蝦皮後台看物流紀錄；宅配或還在路上的單也會出現在這裡。';
  byId('stuck-rows').replaceChildren(...rows.map(row => {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = row.url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = row.orderNumber || '查看訂單';
    const badge = document.createElement('span');
    badge.className = 'order-status error';
    badge.textContent = row.days + ' 天 · ' + (row.status || '未確認到店待取');
    item.append(link, badge);
    return item;
  }));
}
autoReconcile.onchange = () => chrome.storage.local.set({autoReconcilePickup: autoReconcile.checked});
let currentResults;
let isPaused = false;
let currentBatch;
let currentReminder;
let currentReconcile;
let currentRefresh;
let refreshRequested = false;
byId('refresh').onclick = async () => {
  if (!await saveLimit()) return;
  refreshRequested = true;
  show(currentResults);
  try {
    const response = await chrome.runtime.sendMessage({action: 'refreshPickup'});
    if (!response?.ok) throw new Error(response?.error ?? '無法開始更新，請稍後再試。');
  } catch (error) {
    byId('refresh-status').textContent = error.message;
  } finally {
    refreshRequested = false;
    byId('refresh').disabled = isPaused || Boolean(currentRefresh?.running || currentResults?.running ||
      currentBatch?.running || currentReminder?.running || currentReconcile?.running || currentResults?.autoSendQueued);
  }
};

async function showNextSchedule() {
  const alarms = await chrome.alarms.getAll().catch(() => []);
  const next = Math.min(...alarms.filter(alarm => alarm.name.startsWith('pickup-schedule-') &&
    alarm.scheduledTime > Date.now()).map(alarm => alarm.scheduledTime));
  byId('next-schedule').textContent = Number.isFinite(next)
    ? '下次 ' + new Intl.DateTimeFormat('zh-TW', {timeZone: 'Asia/Taipei', hour: '2-digit',
      minute: '2-digit', hourCycle: 'h23'}).format(next)
    : '下次 —';
}

let sendTotalsRead = 0;
async function showSendTotals() {
  const read = ++sendTotalsRead;
  const saved = await chrome.storage.local.get(null).catch(() => null);
  if (read !== sendTotalsRead) return;
  const today = time => Math.floor((time + 8 * 3600000) / 86400000);
  const day = today(Date.now());
  const notices = new Map();
  for (const [key, record] of Object.entries(saved ?? {})) {
    const match = /^(pickupMessage|pickupReminder):([A-Z0-9]+)(?::.*)?$/.exec(key);
    if (!match || !['sent', 'pending'].includes(record?.status) ||
        !Number.isFinite(record.time) || today(record.time) !== day) continue;
    const [, kind, number] = match;
    const id = JSON.stringify([kind, number, record.time]);
    const existing = notices.get(id);
    if (!existing || record.status === 'pending' &&
        (existing.status !== 'pending' || (record.reconcileCheckedAt ?? 0) >= (existing.reconcileCheckedAt ?? 0))) {
      notices.set(id, {...record, kind, number, id});
    }
  }
  const rows = [...notices.values()].sort((a, b) => b.time - a.time);
  const sent = rows.filter(row => row.status === 'sent');
  const arrivals = sent.filter(row => row.kind === 'pickupMessage').length;
  const reminders = sent.length - arrivals;
  const target = byId('send-totals');
  const open = new Set([...target.querySelectorAll('details[open]')].map(item => item.dataset.kind));
  showTodaySchedule(saved, day, rows);
  showNoticeHistory(rows);
  target.replaceChildren(...[
    ['今日首封已發', arrivals, 'pickupMessage'], ['今日到期提醒已發', reminders, 'pickupReminder']
  ].map(([label, count, kind]) => {
    const item = document.createElement('div');
    const total = document.createElement('strong');
    total.textContent = saved ? count : '—';
    item.append(label + '　', total);
    const pending = rows.filter(row => row.kind === kind && row.status === 'pending');
    if (pending.length) {
      const details = document.createElement('details');
      details.dataset.kind = kind;
      details.open = open.has(kind);
      const summary = document.createElement('summary');
      summary.textContent = '待確認 ' + pending.length + ' 筆 · 查看原因';
      const list = document.createElement('ul');
      for (const row of pending) {
        const entry = document.createElement('li');
        const reason = row.reconcileReason || saved.pickupReconcile?.reasons?.[row.number] ||
          row.sendReason || '尚無逐筆複查結果，送出狀態待確認。';
        entry.textContent = row.number + ' · ' + taipeiBatchTime.format(row.time) + ' · ' + reason;
        if (row.reconcileReason && Number.isFinite(row.reconcileCheckedAt)) {
          entry.textContent += '（複查 ' + taipeiBatchTime.format(row.reconcileCheckedAt) + '）';
        }
        list.append(entry);
      }
      details.append(summary, list);
      item.append(details);
    }
    return item;
  }));
}
function showTodaySchedule(saved, day, rows) {
  const taipeiNow = new Date(Date.now() + 8 * 3600000).toISOString().slice(11, 16);
  const target = byId('today-schedules');
  target.replaceChildren(...['10:00', '13:00', '15:00', '17:00', '19:00', '21:00'].map(time => {
    const slot = saved?.['pickupScheduleResult:' + time];
    const run = slot?.day === day ? slot : null;
    const notices = run ? rows.filter(row => row.time >= run.started && row.time <= (run.finished ?? Date.now())) : [];
    const sent = notices.filter(row => row.status === 'sent');
    const arrivals = sent.filter(row => row.kind === 'pickupMessage').length;
    const pending = notices.length - sent.length;
    const state = !saved ? '無法讀取紀錄' : !run ? (time > taipeiNow ? '尚未執行' : '尚無執行紀錄')
      : run.state === 'running' ? (isPaused ? '已暫停' : Date.now() - run.started > 7200000 ? '尚未記錄完成' : '執行中')
      : run.state === 'skipped' ? '本輪跳過' : run.state === 'attention' ? '需要查看'
      : pending ? pending + ' 則待確認' : '已完成';
    const item = document.createElement('li');
    const clock = document.createElement('strong');
    clock.textContent = time;
    const result = document.createElement('span');
    result.textContent = state;
    if (run?.finished) {
      const summary = document.createElement('small');
      summary.textContent = '掃描 ' + run.scanned + ' · 首封 ' + arrivals + ' · 提醒 ' + (sent.length - arrivals) +
        (pending ? ' · 待確認 ' + pending : '') + (run.reason ? ' · ' + run.reason : '');
      result.append(summary);
    }
    item.append(clock, result);
    return item;
  }));
}

function showNoticeHistory(rows) {
  const target = byId('notice-history-rows');
  const open = new Set([...target.querySelectorAll('details[open]')].map(item => item.dataset.notice));
  byId('notice-history').hidden = !rows.length;
  target.replaceChildren(...rows.map(row => {
    const details = document.createElement('details');
    details.dataset.notice = row.id;
    details.open = open.has(row.id);
    const title = document.createElement('summary');
    const confirmed = row.status === 'sent';
    title.textContent = row.number + ' · ' + (confirmed ? '已發送' : '待確認') + ' · ' + taipeiBatchTime.format(row.time);
    const source = document.createElement('p');
    source.className = 'status';
    source.textContent = row.templateSource ?? (row.kind === 'pickupMessage' ? '首封到貨通知' : '到期提醒');
    if (row.deadlineText) source.textContent += ' · 截止日 ' + row.deadlineText;
    const copy = document.createElement('p');
    copy.className = 'notice-copy';
    copy.textContent = row.message || '這筆舊紀錄沒有保存原文。';
    if (!confirmed) source.textContent += ' · 嘗試送出的文案';
    details.append(title, source, copy);
    return details;
  }));
}

setInterval(showSendTotals, 60000);
byId('reconcile-batch').onclick = async () => {
  byId('reconcile-batch').disabled = true;
  try {
    await chrome.runtime.sendMessage({action: 'reconcilePickupBatch'});
  } catch {
    byId('reconcile-status').textContent = '無法啟動核對，請再試一次。';
    byId('reconcile-batch').disabled = false;
  }
};
let pickupOverview;
const backupStatus = byId('backup-status');
byId('export-backup').onclick = async () => {
  try {
    const stored = await chrome.storage.local.get(null);
    const data = Object.fromEntries(Object.entries(stored).filter(([key]) =>
      ['results', 'scanLimit', 'autoSendAfterScan', 'pickupNotificationSettings'].includes(key) ||
      /^pickup(?:Message|Tracking|Reminder):/.test(key)));
    const now = new Date();
    const backup = {format: 'shopee-pickup-backup', version: 1, exportedAt: now.toISOString(), data};
    const url = URL.createObjectURL(new Blob([JSON.stringify(backup)], {type: 'application/json'}));
    const download = document.createElement('a');
    download.href = url;
    download.download = '蝦米攏災Plus備份-' + now.toISOString().slice(0, 10) + '.json';
    download.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    backupStatus.textContent = '已建立備份檔，請在 Chrome 下載清單確認。';
  } catch {
    backupStatus.textContent = '匯出失敗，請重新打開蝦米攏災後再試。';
  }
};
byId('import-backup').onclick = () => byId('backup-file').click();
byId('backup-file').onchange = async event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  try {
    const backup = JSON.parse(await file.text());
    const result = await chrome.runtime.sendMessage({action: 'importBackup', backup});
    if (!result?.ok) throw new Error(result?.error || '匯入失敗。');
    backupStatus.textContent = '已合併 ' + result.restored + ' 筆發送或追蹤紀錄。' +
      (result.resultsRestored ? '已還原掃描結果。' : '');
  } catch {
    backupStatus.textContent = '匯入失敗。請確認使用蝦米攏災匯出的 JSON，並等掃描或發送完成。';
  }
};

byId('batch-send').onclick = async () => {
  const count = new Set((currentResults?.candidates ?? []).filter(order =>
    order.ready && /^[A-Z0-9]{10,}$/i.test(order.orderNumber ?? '')
  ).map(order => order.orderNumber.toUpperCase())).size;
  if (!count || !confirm('開始處理 ' + count + ' 筆候選訂單？符合條件的買家會收到蝦皮聊聊通知。')) return;
  byId('batch-send').disabled = true;
  await chrome.runtime.sendMessage({action: 'sendBatch'});
};

const taipeiBatchTime = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

function showPickupOverview() {
  const past = currentResults;
  const overview = pickupOverview ?? (
    past?.finished && !past.single && !past.running && past.scanned > 1 ? {
      pieces: (past.orders ?? past.candidates).reduce((total, order) => total + order.ready, 0),
      scanned: past.scanned,
      finished: past.finished,
      partial: Boolean(past.error || past.failures)
    } : null
  );
  if (!overview) return;
  byId('pickup-count').textContent = overview.pieces + ' 件';
  const updated = Date.parse(overview.finished);
  if (Number.isFinite(updated)) {
    byId('pickup-updated').textContent = '最近更新 ' + taipeiBatchTime.format(updated);
  }
  byId('pickup-scope').textContent = '本次掃描 ' + overview.scanned + ' 筆訂單' +
    (overview.partial ? '（結果不完整）' : '');
}

async function showBatch() {
  const busy = Boolean(currentRefresh?.running || currentBatch?.running || currentReminder?.running ||
    currentResults?.running || currentReconcile?.running);
  byId('reconcile-batch').disabled = true;
  const run = currentReconcile;
  byId('reconcile-status').textContent = run ? run.error ||
    (run.running ? (isPaused && run.automatic ? '核對已暫停。' : '正在核對聊聊。') :
      run.interrupted ? '核對已中斷，可重新核對。' : '核對結束。') +
    '已檢查 ' + run.checked + '/' + run.total + ' 筆，補登成功 ' + run.confirmed + ' 筆，' +
    ((run.pendingTotal ?? run.total) - run.confirmed) + ' 則仍待確認。' +
    (run.automatic && (run.pendingTotal ?? run.total) > run.checked
      ? ' 本輪未查 ' + ((run.pendingTotal ?? run.total) - run.checked) + ' 則，保留在待確認清單。' : '') : '';
  byId('batch-send').disabled = Boolean(isPaused || busy ||
    !currentResults?.candidates.some(order => order.ready && order.orderNumber));
  const batch = currentBatch;
  const records = await chrome.storage.local.get(null).catch(() => ({}));
  if (currentBatch !== batch || currentReconcile !== run) return;
  const pending = new Map();
  for (const [key, record] of Object.entries(records)) {
    const match = /^(pickupMessage|pickupReminder):([A-Z0-9]+)(?::.*)?$/.exec(key);
    if (!match || record?.status !== 'pending') continue;
    const [, kind, number] = match;
    const id = JSON.stringify([kind, number, record.time, record.message]);
    pending.set(id, {kind, number, time: record.time, reason: record.reconcileReason});
  }
  const pendingRows = [...pending.values()].sort((a, b) => b.time - a.time);
  byId('reconcile-batch').disabled = busy || !pendingRows.length;
  byId('pending-notices').hidden = !pendingRows.length;
  byId('pending-notices-title').textContent = '待確認通知 · ' + pendingRows.length + ' 則';
  byId('pending-notice-rows').replaceChildren(...pendingRows.map(({kind, number, time, reason}) => {
    const item = document.createElement('li');
    item.textContent = number + ' · ' + (kind === 'pickupMessage' ? '首封到貨通知' : '到期提醒') +
      (Number.isFinite(time) ? ' · 嘗試時間 ' + taipeiBatchTime.format(time) : '') +
      (reason || run?.reasons?.[number] ? ' · ' + (reason || run.reasons[number]) : '');
    return item;
  }));
  if (!batch) return;
  const recovered = batch.rows.filter(row =>
    row.status.startsWith('發送結果待確認') && records['pickupMessage:' + row.number]?.reconciled).length;
  const counts = {sent: 0, pending: 0, failed: 0, skipped: 0};
  for (const row of batch.rows) {
    const record = records['pickupMessage:' + row.number];
    if (row.status === '已發送' || record?.reconciled && /待確認/.test(row.status)) counts.sent++;
    else if (record?.status === 'pending') counts.pending++;
    else if (/已發(?:送)?過|已通知|重複|無確認到店/.test(row.status)) counts.skipped++;
    else counts.failed++;
  }
  byId('batch-status').textContent = (currentBatch.automatic ? '自動批次｜' : '') +
    (currentBatch.running ? (isPaused ? '批次暫停中。' : '正在發送。') :
    currentBatch.interrupted ? '批次已中斷。' : '批次結束。') +
    '已發送 ' + counts.sent + ' 筆 · 待確認 ' + counts.pending + ' 筆 · 未送出 ' + counts.failed +
    ' 筆 · 跳過 ' + counts.skipped + ' 筆，共 ' +
    (currentBatch.total ?? 0) + ' 筆。' +
    (Number.isFinite(batch.finished) ? '完成時間 ' + taipeiBatchTime.format(batch.finished) + '（台灣時間）。' : '') +
    (currentBatch.error || '');
  if (recovered) byId('batch-status').textContent += ' 含聊聊補登 ' + recovered + ' 筆。';

  const lastSent = Math.max(0, ...batch.rows.filter(row => row.status === '已發送').map(row => {
    const record = records['pickupMessage:' + row.number];
    return record?.status === 'sent' && !record.reconciled && Number.isFinite(record.time) ? record.time : 0;
  }));
  byId('batch-status').textContent += lastSent
    ? ' 本批最後成功發送 ' + taipeiBatchTime.format(lastSent) + '。'
    : recovered ? ' 補登項目顯示原嘗試時間。' : ' 本批尚無確認成功的發送時間。';
  byId('batch-rows').replaceChildren(...newestOrdersFirst(batch.rows, 'number').map(order => {
    const row = document.createElement('li');
    const record = records['pickupMessage:' + order.number];
    row.textContent = order.number + ' · ' + (record?.reconciled ? '已發送（聊聊核對）' : order.status);
    if (Number.isFinite(record?.time) && record.status === 'sent') {
      row.textContent += (record.reconciled ? ' · 原嘗試時間 ' : ' · 發送時間 ') + taipeiBatchTime.format(record.time);
    } else if (Number.isFinite(record?.time) && record.status === 'pending') {
      row.textContent += ' · 嘗試發送 ' + taipeiBatchTime.format(record.time);
      if (run?.reasons?.[order.number]) row.textContent += ' · ' + run.reasons[order.number];
    } else if (Number.isFinite(order.processedAt)) {
      row.textContent += ' · 處理時間 ' + taipeiBatchTime.format(order.processedAt);
    }
    return row;
  }));
}

async function saveLimit() {
  if (!inputLimit.validity.valid ||
      (inputLimit.value && !Number.isSafeInteger(inputLimit.valueAsNumber))) {
    byId('status').textContent = '掃描筆數上限請填正整數，或留空掃描全部。';
    return false;
  }
  await chrome.storage.local.set({scanLimit: inputLimit.value ? inputLimit.valueAsNumber : null});
  return true;
}
inputLimit.onchange = () => { void saveLimit(); };
byId('all').onclick = async () => {
  if (await saveLimit()) await chrome.runtime.sendMessage({action: 'scan'});
};
byId('pause').onclick = async () => {
  byId('pause').disabled = true;
  try {
    const next = !isPaused;
    await chrome.storage.local.set({scanPaused: next});
    isPaused = next;
    show(currentResults);
    showBatch();
  } finally {
    byId('pause').disabled = false;
  }
};
byId('sample').onclick = () => {
  const sample = byId('url').value.trim();
  if (sample) chrome.runtime.sendMessage({action: 'scan', sample});
  else byId('status').textContent = '請輸入訂單詳情網址。';
};
function jobStatus(paused, results, batch, reminder, reconcile) {
  if (paused) return ['attention', '已暫停'];
  if (results?.running) return ['running', results.single ? '正在檢查單筆訂單' : '正在掃描訂單'];
  if (batch?.running) return ['running', '正在發送到貨通知'];
  if (reconcile?.running) return ['running', '正在核對聊聊紀錄'];
  if (reminder?.running) return ['running', reminder.checkOnly ? '正在核對取件期限' : '正在處理到期提醒'];
  if (results?.autoSendQueued) return ['running', '掃描完成，準備發送'];
  const latest = [
    [results, '掃描完成', '掃描有訂單需核對'],
    [batch, '批次處理完成', '批次發送需要查看'],
    [reminder, '到期核對完成', '到期核對需要查看'],
    [reconcile, '聊聊核對完成', '核對完成，仍有待確認']
  ].filter(([run]) => run).sort(([a], [b]) => {
    const time = run => typeof run.finished === 'number' ? run.finished : Date.parse(run.finished) || 0;
    return time(b) - time(a);
  })[0];
  if (!latest) return ['idle', '目前沒有工作'];
  const [run, done, attention] = latest;
  if (run.interrupted) return ['attention', '工作已中斷'];
  const failures = Array.isArray(run.failures) ? run.failures.length : run.failures;
  if (run.error || failures || (run === reconcile && run.confirmed < (run.pendingTotal ?? run.total))) return ['attention', attention];
  return ['done', done];
}

function jobProgress(results, batch, reminder, reconcile, refresh) {
  if (results?.running) return {done: results.orders?.length ?? results.scanned ?? 0, total: results.total};
  if (batch?.running) return {done: batch.rows?.length ?? (batch.sent ?? 0) + (batch.skipped ?? 0),
    total: batch.total, note: '已確認送出 ' + (batch.sent ?? 0) + ' 則'};
  if (reconcile?.running) return {done: reconcile.checked ?? 0, total: reconcile.total,
    note: '已補登 ' + (reconcile.confirmed ?? 0) + ' 筆'};
  if (reminder?.running) return {done: reminder.processed ?? reminder.checked ?? 0, total: reminder.total,
    note: reminder.checkOnly ? '只核對期限' : '已確認送出 ' + (reminder.sent ?? 0) + ' 則'};
  if (results?.autoSendQueued) return {note: '正在準備發送名單'};
  if (refresh?.running) return {note: refresh.stage ?? '正在準備更新'};
  return null;
}

function showJobProgress(results, batch, reminder, reconcile, refresh) {
  const progress = jobProgress(results, batch, reminder, reconcile, refresh);
  byId('job-progress').hidden = !progress;
  if (!progress) return;
  const {done, total, note} = progress;
  const known = Number.isSafeInteger(total) && total >= 0;
  byId('progress-count').textContent = done === undefined ? '' : done + ' / ' + (known ? total : '—') + ' 筆';
  byId('progress-detail').textContent = [
    note, known ? '剩 ' + Math.max(0, total - done) + ' 筆' : (done !== undefined ? '正在取得總數' : '')
  ].filter(Boolean).join(' · ');
  const bar = byId('progress-bar');
  if (known && total > 0) {
    bar.max = total;
    bar.value = Math.min(done, total);
  } else {
    bar.removeAttribute('value');
  }
}

const reminderIssuesButton = byId('show-reminder-issues');
reminderIssuesButton.onclick = () => {
  const issues = byId('reminder-issues');
  issues.closest('details').open = true;
  issues.focus({preventScroll: true});
  issues.scrollIntoView({block: 'start'});
};

function show(results) {
  let [state, label] = jobStatus(isPaused, results, currentBatch, currentReminder, currentReconcile);
  if (!isPaused && currentRefresh?.running && state !== 'running') {
    [state, label] = ['running', '正在更新資料'];
  } else if (!isPaused && state !== 'running' && currentRefresh?.error && currentRefresh.finished >=
      Math.max(Date.parse(results?.finished) || 0, Date.parse(currentReminder?.finished) || 0, currentBatch?.finished || 0)) {
    [state, label] = ['attention', '更新需要查看'];
  }
  const showReminderIssues = label === '到期核對需要查看';
  reminderIssuesButton.hidden = !showReminderIssues;
  if (showReminderIssues) {
    const count = new Set((currentReminder?.failures ?? []).map(issue => issue.number)).size;
    label = count ? count + ' 筆到期提醒處理失敗' : '到期核對出錯';
  }
  const status = byId('job-state');
  status.dataset.state = state;
  if (status.textContent !== label) status.textContent = label;
  showJobProgress(results, currentBatch, currentReminder, currentReconcile, currentRefresh);
  const busy = Boolean(isPaused || currentRefresh?.running || results?.running || results?.autoSendQueued ||
    currentBatch?.running || currentReminder?.running || currentReconcile?.running);
  byId('all').disabled = byId('sample').disabled = busy;
  byId('refresh').disabled = busy || refreshRequested;
  byId('refresh').textContent = currentRefresh?.running || refreshRequested ? '更新中…' : '立即更新';
  byId('refresh-status').textContent = currentRefresh?.running ? '正在更新，符合條件的通知會依設定發送。' :
    currentRefresh?.error || (autoSend.checked
      ? '依設定發送首封到貨通知，及剩 2 天、剩 1 天、截止當天提醒。'
      : '首封自動發送已關閉。到期提醒依各自的通知設定發送。');
  byId('pause').textContent = isPaused ? '全部繼續' : '全部暫停';
  byId('pause').setAttribute('aria-pressed', String(isPaused));
  byId('pause-status').textContent = isPaused ? '掃描和批次發送已暫停。' : '';
  if (!results) return;
  byId('status').textContent = (results.running ? (isPaused ? '已暫停。' : '掃描中。') :
    results.interrupted ? '掃描已中斷，可重新掃描。' : '掃描結束。') +
    '已讀取 ' + results.scanned + ' 筆（直接查貨態 ' + (results.direct ?? 0) + ' 筆），' +
    results.failures + ' 筆需重新核對。' +
    (results.completedSkipped ? '已取件紀錄直接跳過 ' + results.completedSkipped + ' 筆。' : '') +
    (results.deliveredSkipped ? '已送達直接跳過 ' + results.deliveredSkipped + ' 筆。' : '') +
    (results.deliveredChecked ? '清單顯示已送達、再確認 ' + results.deliveredChecked + ' 筆。' : '') +
    (results.batchListed ? '背景取得 ' + results.batchListed + ' 筆訂單編號、' +
      (results.cardsRead ?? 0) + ' 張可比對的訂單卡片。' : '') +
    (results.limit ? '上限 ' + results.limit + ' 筆。' : '') +
    (results.listFallbackReason ? '改用頁面清單：' + results.listFallbackReason + '。' : '') +
    (results.detailFallback != null ? '改查訂單詳情 ' + results.detailFallback + ' 筆。' : '') +
    (results.trackingFallbackReason ? results.trackingFallbackReason + '。' : '') +
    (results.error || '') +
    (results.error && autoSend.checked ? (results.candidates?.length
      ? '已確認到店的 ' + results.candidates.length + ' 筆仍照常發送，其餘下一輪補掃。' : '這次沒有可發送的訂單。') : '');
  showStuck(results);
  const orders = results.orders ?? results.candidates;
  byId('empty-orders').hidden = orders.length > 0;
  byId('candidates').replaceChildren(...newestOrdersFirst(orders, 'orderNumber').map(order => {
    const row = document.createElement('li');
    const link = document.createElement('a');
    link.href = order.url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = order.orderNumber || '查看訂單';
    const status = order.status === '需重新核對' || !order.ready
      ? order.status || '未確認到店待取'
      : order.ready + '/' + order.packages + ' 件確認到店待取';
    const badge = document.createElement('span');
    badge.className = 'order-status';
    if (order.status === '需重新核對' || order.status === '查詢失敗') badge.classList.add('error');
    else if (order.ready) badge.classList.add('ready');
    badge.textContent = status;
    row.append(link, badge);
    return row;
  }));
}
let checkingReminders = false;
byId('check-reminders').onclick = async () => {
  checkingReminders = true;
  showReminders();
  const status = byId('reminder-action-status');
  status.textContent = '立即核對只更新統計，不發送訊息。';
  try {
    const response = await chrome.runtime.sendMessage({action: 'checkReminders'});
    if (!response?.ok) throw new Error(response?.error || '請等目前工作結束，並確認擴充未暫停。');
  } catch (error) {
    status.textContent = error.message;
  } finally {
    checkingReminders = false;
    showReminders();
  }
};
function showReminders() {
  byId('check-reminders').disabled = Boolean(checkingReminders || isPaused || currentRefresh?.running || currentResults?.running ||
    currentBatch?.running || currentReconcile?.running || currentReminder?.running);
  const run = currentReminder;
  showDeadlineCards(run?.deadlineRows);
  if (!run) return;
  byId('reminder-count').textContent = Number.isSafeInteger(run.pending)
    ? run.pending + (run.running ? ' 件（核對中）' : ' 件') : '待下次核對';
  const finished = new Date(run.finished ?? NaN);
  byId('reminder-updated').textContent = Number.isFinite(finished.getTime())
    ? new Intl.DateTimeFormat('zh-TW', {timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(finished)
    : (run.running ? '核對中' : '—');
  const label = run.running ? (isPaused ? '到期提醒已暫停。' : '正在核對取件狀態。') :
    run.interrupted ? '上次到期檢查中斷。' : '上次到期檢查完成。';
  byId('reminder-status').textContent = label + '已查 ' + run.checked + ' 筆訂單，追蹤中 ' +
    run.tracked + ' 件。' + (run.checkOnly ? '此次只核對。' : '已發 ' + run.sent + ' 則。') +
    (run.reusedPickedUp ? '沿用本輪已取件結果 ' + run.reusedPickedUp + ' 筆。' : '') +
    (run.unknownDeadline ? run.unknownDeadline + ' 件期限待核對。' : '') +
    (run.failures.length ? run.failures.length + ' 筆未能完成核對或發送。' : '') + (run.error || '');
  const sentRows = run.sentRows ?? [];
  byId('reminder-sent-details').hidden = !sentRows.length;
  byId('reminder-sent-rows').replaceChildren(...sentRows.map(({number, source}) => {
    const row = document.createElement('li');
    row.textContent = number + ' · ' + source;
    return row;
  }));
  const failures = byId('reminder-failures');
  failures.hidden = !run.failures.length;
  failures.replaceChildren(...run.failures.map(({number, error}) => {
    const row = document.createElement('li');
    row.textContent = number + ' · ' +
      (error.startsWith('發送結果待確認') ? '待確認' : '未送出') + ' · ' + error;
    return row;
  }));
}

function showDeadlineCards(rows) {
  const deadlines = byId('reminder-deadlines');
  const expanded = new Set([...deadlines.querySelectorAll('details[open]')].map(item => item.dataset.days));
  const cards = [[2, '剩 2 天'], [1, '剩 1 天'], [0, '今天截止'], [null, '期限待核對']].map(([days, title]) => {
    const entries = (rows ?? []).filter(row => row.days === days);
    const details = document.createElement('details');
    details.dataset.days = String(days);
    details.open = expanded.has(details.dataset.days);
    const summary = document.createElement('summary');
    const count = document.createElement('strong');
    count.textContent = rows ? entries.length : '—';
    summary.append(title, count);
    const list = document.createElement('ul');
    for (const row of entries) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.textContent = row.number;
      if (/^https:\/\/seller\.shopee\.tw\/portal\/sale\/order\/\d+\/?(?:#\/?)?$/.test(row.url)) {
        link.href = row.url;
        link.target = '_blank';
        link.rel = 'noopener';
      }
      item.append(link, ' · ' + row.tracking +
        (row.date ? ' · ' + (row.estimated ? '預估截止 ' : '截止 ') + row.date : '') +
        (row.missingDate ? ' · 缺到店日' : '') + (row.missingCarrier ? ' · 缺物流方式' : ''));
      list.append(item);
    }
    details.append(summary, list);
    if (!entries.length) {
      const note = document.createElement('p');
      note.className = 'status';
      note.textContent = rows ? '目前沒有這類包裹。' : '核對期限後顯示明細。';
      details.append(note);
    }
    return details;
  });
  deadlines.replaceChildren(byId('pickup-tile'), ...cards);
}
chrome.storage.local.get(['results', 'scanLimit', 'scanPaused', 'batch', 'reminderRun', 'autoSendAfterScan', 'pickupOverview', 'pickupReconcile', 'pickupRefresh', 'autoReconcilePickup']).then(({results, scanLimit, scanPaused, batch, reminderRun, autoSendAfterScan, pickupOverview: savedOverview, pickupReconcile, pickupRefresh, autoReconcilePickup}) => {
  inputLimit.value = scanLimit ?? '';
  autoSend.checked = autoSendAfterScan !== false;
  autoReconcile.checked = autoReconcilePickup !== false;
  autoReconcile.disabled = false;
  currentResults = results;
  isPaused = Boolean(scanPaused);
  currentBatch = batch;
  currentReminder = reminderRun;
  currentReconcile = pickupReconcile;
  currentRefresh = pickupRefresh;
  pickupOverview = savedOverview;
  show(currentResults);
  showPickupOverview();
  showBatch();
  showReminders();
  showSendTotals();
  void showNextSchedule();
  byId('pause').disabled = false;
});
chrome.storage.onChanged.addListener(changes => {
  if (changes.autoReconcilePickup) autoReconcile.checked = changes.autoReconcilePickup.newValue !== false;
  if (changes.pickupRefresh) currentRefresh = changes.pickupRefresh.newValue;
  if (changes.pickupReconcile) currentReconcile = changes.pickupReconcile.newValue;
  if (changes.pickupOverview) pickupOverview = changes.pickupOverview.newValue;
  if (changes.scanLimit) inputLimit.value = changes.scanLimit.newValue ?? '';
  if (changes.autoSendAfterScan) autoSend.checked = changes.autoSendAfterScan.newValue !== false;
  if (changes.results) currentResults = changes.results.newValue;
  if (changes.scanPaused) isPaused = Boolean(changes.scanPaused.newValue);
  if (changes.batch) currentBatch = changes.batch.newValue;
  if (changes.reminderRun) currentReminder = changes.reminderRun.newValue;
  if (changes.results || changes.pickupOverview) showPickupOverview();
  if (changes.scanPaused || Object.keys(changes).some(key =>
    /^(pickupMessage|pickupReminder|pickupScheduleResult):/.test(key)) || changes.pickupReconcile) void showSendTotals();
  if (changes.results || changes.scanPaused || changes.batch || changes.reminderRun || changes.pickupReconcile ||
      changes.pickupRefresh || changes.autoSendAfterScan) {
    show(currentResults);
    showBatch();
    showReminders();
    void showNextSchedule();
  }
});
void chrome.runtime.sendMessage({action: 'recoverStatus'}).catch(() => {});
