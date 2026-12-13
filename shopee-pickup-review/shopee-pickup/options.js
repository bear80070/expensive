const element = id => document.getElementById(id);
const form = element('form');
const input = element('template');
const status = element('status');
const save = element('save');
let settings = {enabled: {}, templates: {}};
let type = 'arrival';
let carrier = notificationCarriers[0];

function updatePreview() {
  const values = {
    訂單編號: '【261124ABC12345】',
    取件門市: '【' + (carrier === '蝦皮店到店' ? '範例智取店' : '範例門市') + '】',
    取件截止日: '2026/12/02'
  };
  element('message').textContent = renderNotification(input.value, values);
}

function showEditor() {
  element('editor-title').textContent = notificationTypes[type] + '文案';
  document.querySelectorAll('button[data-type]').forEach(button =>
    button.setAttribute('aria-pressed', String(button.dataset.type === type)));
  document.querySelectorAll('button[data-carrier]').forEach(button =>
    button.setAttribute('aria-pressed', String(button.dataset.carrier === carrier)));
  input.value = settings.templates[type]?.[carrier] ?? defaultNotificationTemplate(type, carrier);
  updatePreview();
}

function changed() {
  status.textContent = '有尚未儲存的變更。';
  save.disabled = false;
}

function editTemplate() {
  const templates = settings.templates[type] ??= {};
  const value = input.value.trim();
  if (value && value !== defaultNotificationTemplate(type, carrier)) templates[carrier] = value;
  else delete templates[carrier];
  updatePreview();
  changed();
}

function button(text, click) {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = text;
  control.onclick = click;
  return control;
}

async function load() {
  const saved = (await chrome.storage.local.get(notificationKey))[notificationKey];
  if (saved) settings = {enabled: saved.enabled ?? {}, templates: saved.templates ?? {}};
  for (const [id, label] of Object.entries(notificationTypes)) {
    const row = document.createElement('div');
    row.className = 'type';
    const select = button(label, () => { type = id; showEditor(); });
    select.dataset.type = id;
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', label);
    toggle.checked = settings.enabled[id] !== false;
    toggle.onchange = () => { settings.enabled[id] = toggle.checked; changed(); };
    row.append(select, toggle);
    element('types').append(row);
  }
  for (const name of notificationCarriers) {
    const select = button(name, () => { carrier = name; showEditor(); });
    select.dataset.carrier = name;
    element('carriers').append(select);
  }
  for (const field of notificationFields) {
    element('fields').append(button(field, () => {
      const token = '【' + field + '】';
      const start = input.selectionStart;
      const end = input.selectionEnd;
      if (input.value.length - (end - start) + token.length > input.maxLength) return;
      input.setRangeText(token, start, end, 'end');
      input.focus();
      editTemplate();
    }));
  }
  input.oninput = editTemplate;
  element('reset').onclick = () => {
    input.value = defaultNotificationTemplate(type, carrier);
    editTemplate();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!input.value.trim()) showEditor();
    form.inert = true;
    try {
      await chrome.storage.local.set({[notificationKey]: settings});
      save.disabled = true;
      status.textContent = '設定已儲存。';
    } catch {
      status.textContent = '儲存失敗，請再試一次。';
    } finally {
      form.inert = false;
    }
  };
  showEditor();
}

const legacyCommand = "chrome.storage.local.get('pickupNotificationSettings').then(x => copy(JSON.stringify(x.pickupNotificationSettings ?? {})))";
element('legacy-command').textContent = legacyCommand;
element('copy-command').onclick = async () => {
  try {
    await navigator.clipboard.writeText(legacyCommand);
    element('legacy-status').textContent = '已複製，請到舊版的 Console 貼上。';
  } catch {
    element('legacy-status').textContent = '無法自動複製，請手動選取上面那行。';
  }
};
element('legacy-paste').onclick = async () => {
  const result = element('legacy-status');
  let imported;
  try {
    imported = cleanNotificationSettings(JSON.parse(element('legacy-text').value.trim()));
  } catch {
    imported = null;
  }
  if (!imported) {
    result.textContent = '內容看不懂。請確認貼上的是舊版 Console 複製出來的那一串。';
    return;
  }
  const count = Object.values(imported.templates).reduce((total, item) => total + Object.keys(item).length, 0);
  if (!confirm('要用舊版的設定取代目前的通知設定嗎？（自訂文案 ' + count + ' 則）')) return;
  // Keep switches the old version did not have (such as the deadline-day reminder) as they are.
  settings = {enabled: {...settings.enabled, ...imported.enabled}, templates: imported.templates};
  await chrome.storage.local.set({[notificationKey]: settings});
  element('legacy-text').value = '';
  result.textContent = '已匯入舊版設定（自訂文案 ' + count + ' 則）。重新整理頁面即可看到。';
};

void load().catch(() => { status.textContent = '無法載入通知設定，請重新整理。'; });
