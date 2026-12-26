/** Makes the page believe it runs inside the iPhone app and counts calls of the store's rating window. */
async function insideTheApp(page, storage = {}) {
  await page.addInitScript((values) => {
    window.__reviewAsked = 0;
    window.webkit = { messageHandlers: { bridge: { postMessage() {} } } };
    window.Capacitor = {
      PluginHeaders: [{ name: 'InAppReview', methods: [{ name: 'requestReview', rtype: 'promise' }] }],
      nativePromise: async (plugin) => { if (plugin === 'InAppReview') window.__reviewAsked += 1; return {}; },
    };
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    for (const [k, v] of Object.entries(values)) localStorage.setItem(k, v);
  }, storage);
}
const asked = (page) => page.evaluate(() => window.__reviewAsked);
const PAUSE = 7500; // longer than the app waits before showing the window

module.exports = { insideTheApp, asked, PAUSE };
