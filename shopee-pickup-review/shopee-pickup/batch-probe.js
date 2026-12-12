(() => {
  const routes = new Set(['/api/v3/order/search_order_list_index', '/api/v3/order/get_order_list_card_list']);
  const samples = new Map();
  const orderStates = new Map();
  const key = Symbol.for('shopee-pickup.batch-probe');
  Object.defineProperty(window, key, {value: orderNumber => ({
    samples: [...samples.values()],
    matched: orderStates.get(orderNumber) ?? null
  })});

  function route(input) {
    try {
      const url = new URL(input?.url ?? input, location.href);
      if (url.origin === location.origin && routes.has(url.pathname)) return url.pathname;
    } catch {}
    return null;
  }

  function record(path, method, status, body) {
    const fields = new Set();
    const labels = new Set();
    let remaining = 5000;
    function visit(value, prefix, depth) {
      if (--remaining < 0 || depth > 9) return;
      if (Array.isArray(value)) {
        for (const item of value.slice(0, 40)) visit(item, prefix + '[]', depth + 1);
      } else if (value && typeof value === 'object') {
        for (const [name, child] of Object.entries(value)) {
          if (!/^[a-z][a-z0-9_]{0,47}$/i.test(name)) continue;
          const field = prefix ? prefix + '.' + name : name;
          if (fields.size < 120 && /status|logistic|shipping|pickup|deadline|tracking/i.test(name)) fields.add(field);
          visit(child, field, depth + 1);
        }
      } else if (typeof value === 'string') {
        for (const label of ['包裹已配達買家取件門市', '買家取件成功', '待取件', '運送中', '已送達']) {
          if (value.includes(label)) labels.add(label);
        }
      }
    }
    visit(body, '', 0);
    const statusCounts = new Map();
    const code = value => /^-?\d{1,9}$/.test(String(value)) ? String(value) : null;
    for (const entry of body?.data?.card_list ?? []) {
      const card = entry?.order_card;
      if (!card) continue;
      const states = {
        logistics_status: [code(card.order_ext_info?.logistics_status)],
        fulfilment_status: (card.package_ext_info_list ?? []).map(pkg => code(pkg?.fulfilment_status)),
        order_status: [code(card.status_info?.status)]
      };
      for (const [name, values] of Object.entries(states)) {
        states[name] = values.filter(value => value !== null);
        for (const value of states[name]) {
          const label = name + ' ' + value;
          statusCounts.set(label, (statusCounts.get(label) ?? 0) + 1);
        }
      }
      const trackingList = card.fulfilment_info?.tracking_number_list;
      const trackingNumbers = Array.isArray(trackingList) ? trackingList.flatMap(item =>
        typeof item === 'string' ? [item] : [item?.tracking_number, item?.tracking_no]
      ) : [];
      for (const number of [card.order_sn, card.order_id, entry.order_sn, entry.order_id, ...trackingNumbers]) {
        const normalized = String(number ?? '').trim().toUpperCase();
        if (/^[A-Z0-9-]{8,32}$/.test(normalized)) orderStates.set(normalized, states);
      }
    }
    while (orderStates.size > 500) orderStates.delete(orderStates.keys().next().value);
    samples.set(path, {path, method, status, fields: [...fields], labels: [...labels], statusCounts: [...statusCounts]});
  }

  const originalFetch = window.fetch;
  window.fetch = function (input, options) {
    const response = originalFetch.apply(this, arguments);
    const path = route(input);
    if (path) {
      const method = options?.method ?? input?.method ?? 'GET';
      void response.then(result => result.clone().json().then(body => record(path, method, result.status, body))).catch(() => {});
    }
    return response;
  };

  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  const requests = new WeakMap();
  XMLHttpRequest.prototype.open = function (method, url) {
    const result = open.apply(this, arguments);
    const path = route(url);
    if (path) requests.set(this, {path, method});
    else requests.delete(this);
    return result;
  };
  XMLHttpRequest.prototype.send = function () {
    const request = requests.get(this);
    if (request) this.addEventListener('loadend', () => {
      try {
        const body = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
        record(request.path, request.method, this.status, body);
      } catch {}
    }, {once: true});
    return send.apply(this, arguments);
  };
})();
