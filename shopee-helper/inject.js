// 跑在蝦皮頁面本身（MAIN world）：攔截賣家中心自己發出的 API 回應，
// 不另外打任何請求，只「旁聽」你正在看的頁面拿到的資料。
(() => {
  if (window.__shHelperHooked) return;
  window.__shHelperHooked = true;

  const send = (url, text) => {
    if (!text || text.length < 20 || text[0] !== '{' && text[0] !== '[') return;
    if (!/order|buyer|package|shipment|logistic/i.test(url + text.slice(0, 4000))) return;
    window.postMessage({ __shHelper: true, url, body: text }, location.origin);
  };

  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      if (url.includes('/api/')) res.clone().text().then((t) => send(url, t)).catch(() => {});
    } catch (_) {}
    return res;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__shUrl = String(url);
    return origOpen.call(this, method, url, ...rest);
  };
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', () => {
      try {
        if (!this.__shUrl.includes('/api/')) return;
        if (this.responseType === '' || this.responseType === 'text') send(this.__shUrl, this.responseText);
        else if (this.responseType === 'json') send(this.__shUrl, JSON.stringify(this.response));
      } catch (_) {}
    });
    return origSend.apply(this, args);
  };
})();
