/**
 * Lightweight MAIN-world script to passively detect Seller IDs from
 * /api/v1/seller/workbench/get_all_sellers responses on TikTok & Tokopedia Seller Center.
 */
(function () {
  'use strict';

  if (window.__TTK_INJECTED_V3__) {
    return;
  }
  window.__TTK_INJECTED_V3__ = true;

  const host = window.location.hostname.toLowerCase();
  if (
    !host.includes('seller') &&
    !host.includes('tiktokglobalshop') &&
    !host.includes('id.tokopedia.com')
  ) {
    return;
  }

  const TARGET_ENDPOINT = '/api/v1/seller/workbench/get_all_sellers';

  function detectActiveRegionFromLocation(rawUrl) {
    try {
      const u = new URL(rawUrl || window.location.href);
      const paramRegion = (
        u.searchParams.get('shop_region') ||
        u.searchParams.get('region') ||
        ''
      )
        .trim()
        .toUpperCase();
      if (paramRegion) return paramRegion;
      const hostMatch = u.hostname.toLowerCase().match(/^seller-([a-z]{2})\./);
      if (hostMatch) return hostMatch[1].toUpperCase();
      if (u.hostname.toLowerCase().includes('tokopedia.com')) return 'ID';
    } catch {
      // ignore
    }
    return '';
  }

  function detectActiveSellerIdFromLocation(rawUrl, data) {
    try {
      const u = new URL(rawUrl || window.location.href);
      const paramSeller =
        u.searchParams.get('seller_id') ||
        u.searchParams.get('oec_seller_id') ||
        u.searchParams.get('shop_id') ||
        '';
      if (paramSeller.trim()) return paramSeller.trim();
    } catch {
      // ignore
    }
    const apiActive =
      data?.data?.active_seller_id ||
      data?.data?.current_seller_id ||
      data?.data?.seller_id ||
      data?.active_seller_id ||
      '';
    return String(apiActive || '').trim();
  }

  function selectActiveShop(parsedShops, data) {
    if (!parsedShops || parsedShops.length === 0) return null;
    if (parsedShops.length === 1) return parsedShops[0];

    const targetSellerId = detectActiveSellerIdFromLocation(window.location.href, data);
    if (targetSellerId) {
      const byId = parsedShops.find(
        (s) =>
          String(s.seller) === targetSellerId ||
          String(s.global_seller_id) === targetSellerId ||
          String(s.unified_seller_id) === targetSellerId
      );
      if (byId) return byId;
    }

    const targetRegion = detectActiveRegionFromLocation(window.location.href);
    if (targetRegion) {
      const byRegionAndFlag = parsedShops.find(
        (s) =>
          s.country === targetRegion &&
          (s.raw_seller_info?.is_current ||
            s.raw_seller_info?.active ||
            s.raw_seller_info?.selected)
      );
      if (byRegionAndFlag) return byRegionAndFlag;

      const byRegion = parsedShops.find((s) => s.country === targetRegion);
      if (byRegion) return byRegion;
    }

    const byFlag = parsedShops.find(
      (s) =>
        s.raw_seller_info?.is_current ||
        s.raw_seller_info?.active ||
        s.raw_seller_info?.selected
    );
    return byFlag || parsedShops[0];
  }

  function parseSellerData(data, requestUrl) {
    if (!data || typeof data !== 'object') return null;
    const sellersData = data.data?.sellers_data || data.sellers_data;
    if (!sellersData || typeof sellersData !== 'object') return null;

    const parsedShops = [];
    for (const [sellerKey, sellerInfo] of Object.entries(sellersData)) {
      if (!sellerInfo || typeof sellerInfo !== 'object') continue;
      const globalSeller = sellerInfo.global_seller || {};
      const country = (globalSeller.base_region || 'UNKNOWN').toUpperCase();
      const formattedSellerId = `${country}.TTK.${sellerKey}`;

      parsedShops.push({
        formatted_seller_id: formattedSellerId,
        seller: sellerKey,
        country,
        seller_name: globalSeller.seller_name || 'Unnamed Shop',
        global_seller_id: globalSeller.global_seller_id || sellerKey,
        unified_seller_id: globalSeller.unified_seller_id || '',
        operation_mode: sellerInfo.operation_mode || '',
        status: globalSeller.status ?? null,
        seller_type: globalSeller.seller_type ?? null,
        raw_seller_info: sellerInfo
      });
    }

    if (parsedShops.length === 0) return null;

    return {
      shops: parsedShops,
      active_shop: selectActiveShop(parsedShops, data),
      raw_data: data,
      endpoint_url: requestUrl,
      timestamp: Date.now()
    };
  }

  function dispatchSellerData(payload) {
    if (!payload) return;
    window.__TIKTOK_SELLER_CAPTURED_DATA__ = payload;
    window.dispatchEvent(new CustomEvent('TIKTOK_SELLER_CAPTURED', { detail: payload }));
  }

  // Intercept window.fetch (passively inspect get_all_sellers only)
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = async function (...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const reqUrl =
          typeof args[0] === 'string'
            ? args[0]
            : args[0] instanceof Request
              ? args[0].url
              : '';
        if (reqUrl && reqUrl.includes(TARGET_ENDPOINT)) {
          response
            .clone()
            .json()
            .then((jsonData) => {
              const payload = parseSellerData(jsonData, reqUrl);
              if (payload) dispatchSellerData(payload);
            })
            .catch(() => {});
        }
      } catch {
        // never interfere with page fetch
      }
      return response;
    };
  }

  // Intercept XMLHttpRequest (passively inspect get_all_sellers only)
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__ttk_url = typeof url === 'string' ? url : '';
    return originalOpen.apply(this, [method, url, ...rest]);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    if (this.__ttk_url && this.__ttk_url.includes(TARGET_ENDPOINT)) {
      this.addEventListener('load', function () {
        try {
          if (this.responseText) {
            const jsonData = JSON.parse(this.responseText);
            const payload = parseSellerData(jsonData, this.__ttk_url);
            if (payload) dispatchSellerData(payload);
          }
        } catch {
          // ignore
        }
      });
    }
    return originalSend.apply(this, args);
  };
})();
