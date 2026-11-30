/* 網頁版啟動：註冊 service worker；第一次載入時重新整理一次以取得跨來源隔離 */
(() => {
  if (!/^https?:$/.test(location.protocol) || !('serviceWorker' in navigator)) return; // 桌面版（app://）不需要
  const KEY = 'lumen.coi-reload';
  navigator.serviceWorker.register('sw.js').then((reg) => {
    if (window.crossOriginIsolated) { sessionStorage.removeItem(KEY); return; }
    if (sessionStorage.getItem(KEY)) return; // 已重試過（瀏覽器不支援時不無限重整）
    const reload = () => { sessionStorage.setItem(KEY, '1'); location.reload(); };
    if (navigator.serviceWorker.controller) reload();
    else navigator.serviceWorker.addEventListener('controllerchange', reload, { once: true });
    void reg;
  }).catch((e) => console.warn('service worker 註冊失敗', e));
})();
