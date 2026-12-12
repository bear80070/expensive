(async () => {
  const st = document.getElementById('st');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.url?.startsWith('https://seller.shopee.tw/')) {
    st.className = 'st ok';
    st.textContent = '✅ 已偵測到蝦皮賣家中心';
  } else {
    st.className = 'st no';
    st.textContent = '⚠️ 目前不在蝦皮賣家中心，請先開啟 seller.shopee.tw';
  }
  const { orders = {} } = await chrome.storage.local.get('orders');
  document.getElementById('info').textContent = `目前已存 ${Object.keys(orders).length} 筆訂單`;
  document.getElementById('open').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
})();
