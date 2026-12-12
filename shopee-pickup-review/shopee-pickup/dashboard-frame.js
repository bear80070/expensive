if (window.parent !== window) {
  document.documentElement.classList.add('dashboard-panel');
  document.getElementById('today-schedules').closest('details').open = false;
  new ResizeObserver(() => {
    window.parent.postMessage({type: 'shopee-panel-size', height: document.body.offsetHeight},
      'chrome-extension://feaokkalckaminpiekbfcmfijbppicfn');
  }).observe(document.body);
}
