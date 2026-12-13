const notificationTypes = {
  arrival: '到店通知',
  reminder2: '到期前 2 天提醒',
  reminder1: '到期前 1 天提醒',
  reminder0: '截止當天提醒'
};
const notificationCarriers = ['蝦皮店到店', '7-ELEVEN', '全家'];
const notificationKey = 'pickupNotificationSettings';
const notificationFields = ['訂單編號', '取件門市', '取件截止日'];

function renderNotification(template, values) {
  return template.replace(/【(訂單編號|取件門市|取件截止日)】/g, (_, field) => values[field]);
}

function defaultNotificationTemplate(type, carrier) {
  const days = carrier === '蝦皮店到店' ? 5 : 7;
  const footer = '\n\n（此為自動通知，若已取件請忽略。有任何問題歡迎用聊聊聯繫我們。）';
  if (type === 'arrival') {
    return '《' + carrier + (days === 5 ? '' : ' ') + '到貨通知 📦》\n您好，您的訂單【訂單編號】' +
      (days === 5 ? '\n' : '') + '已抵達' + (days === 5 ? '' : carrier) + '【取件門市】，可以取貨囉！\n請於包裹到店後 ' +
      days + ' 天內取件，實際截止日以蝦皮到貨通知顯示為準。謝謝您的訂購 😊' + footer;
  }
  const title = type === 'reminder0' ? '今天是取件最後一天 ⏰' : type === 'reminder1' ? '取件期限將至 ⏰' : '包裹取件提醒 📦';
  const detail = type === 'reminder0'
    ? '仍有包裹在【取件門市】待取，今天是取件期限最後一天。若您還沒領取，請記得今天取貨，以免包裹被退回唷！'
    : type === 'reminder1'
    ? '仍有包裹在【取件門市】待取。取件期限快到了，若您還沒領取，記得在期限內取貨，以免包裹被退回唷！'
    : '仍有包裹在【取件門市】等您領取。距取件期限約剩 2 天，方便時記得取貨唷！';
  return '《' + title + '》\n您好，您的訂單【訂單編號】' + detail +
    '\n實際截止日請以蝦皮到貨通知為準，謝謝您 😊\n\n（此為自動提醒，若已取件請忽略。）';
}

// Accept only known notice types, carriers and text templates from imported settings.
function cleanNotificationSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const enabled = {};
  const templates = {};
  for (const type of Object.keys(notificationTypes)) {
    if (typeof value.enabled?.[type] === 'boolean') enabled[type] = value.enabled[type];
    for (const carrier of notificationCarriers) {
      const text = value.templates?.[type]?.[carrier];
      if (typeof text === 'string' && text.trim() && text.length <= 1000) (templates[type] ??= {})[carrier] = text;
    }
  }
  return {enabled, templates};
}
