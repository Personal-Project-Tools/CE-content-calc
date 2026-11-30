/**
 * Lightweight ISOLATED-world content script.
 * Bridges detected Seller ID payloads from injected.js (MAIN world) to the background service worker.
 */
(function () {
  'use strict';

  if (window.__TTK_CONTENT_SCRIPT_LOADED__) {
    return;
  }
  window.__TTK_CONTENT_SCRIPT_LOADED__ = true;

  const host = window.location.hostname.toLowerCase();
  if (
    !host.includes('seller') &&
    !host.includes('tiktokglobalshop') &&
    !host.includes('id.tokopedia.com')
  ) {
    return;
  }

  window.addEventListener('TIKTOK_SELLER_CAPTURED', (event) => {
    const payload = event?.detail;
    if (!payload || !payload.shops) return;

    try {
      chrome.runtime.sendMessage(
        {
          action: 'SAVE_SELLER_DATA',
          payload
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // Extension context may be invalidated during reload
    }
  });
})();
