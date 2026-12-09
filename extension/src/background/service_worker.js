importScripts('export_engine.js');

const BG_VERSION = '3.3.1';
const NATIVE_HOST_NAME = 'com.ce_content_calc.host';

const TIKTOK_DOMAIN_KEYWORDS = [
  'tiktok',
  'tokopedia',
  'oecstatic',
  'byted',
  'byteintl',
  'ibyte',
  'ttwstatic',
  'compass'
];
const TIKTOK_FILENAME_PATTERNS = ['live analysis', 'video performance'];

let cachedSellerPayload = null;
let cachedPeriodConfig = null;
let cachedSheetClientMap = null;
let cachedSheetMapUpdatedAt = 0;
let cachedGoogleAccessToken = null;
let cachedGoogleTokenExpiresAt = 0;
let inflightSheetMapPromise = null;
let hydratePromise = null;

const SHEET_CACHE_TTL_MS = 10 * 60 * 1000;
const GOOGLE_SHEETS_READONLY_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const utf8Encoder = new TextEncoder();

function bytesToBase64Url(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function encodeUtf8Base64Url(text) {
  return bytesToBase64Url(utf8Encoder.encode(text));
}

function stripYamlScalar(rawVal) {
  const withoutComment = String(rawVal || '').split('#')[0].trim();
  if (
    (withoutComment.startsWith('"') && withoutComment.endsWith('"')) ||
    (withoutComment.startsWith("'") && withoutComment.endsWith("'"))
  ) {
    return withoutComment.slice(1, -1).trim();
  }
  return withoutComment;
}

function normalizeA1RangeJs(rawRange) {
  const cleaned = stripYamlScalar(rawRange);
  const shorthand = cleaned.match(/column\[\s*([A-Za-z]+)\s*\]\s*-\s*row\[\s*(\d+)\s*\]/i);
  if (shorthand) {
    const col = shorthand[1].toUpperCase();
    return `${col}${shorthand[2]}:${col}`;
  }
  return cleaned;
}

function parseSheetYamlText(yamlText) {
  const kv = {};
  for (const line of String(yamlText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const val = stripYamlScalar(trimmed.slice(colonIdx + 1));
    if (val !== '') {
      kv[key] = val;
    }
  }

  const spreadsheetId = kv.spreadsheet_id || kv.root_spreadsheet || '';
  const worksheet = kv.worksheet || kv.tab_sheet || 'seller_scope';
  const sellerFullMatchRange = normalizeA1RangeJs(kv.seller_full_match || 'AV4:AV');
  const sellerUsedIdRange = normalizeA1RangeJs(kv.seller_used_id || kv.seller_id_range || 'AW4:AW');
  const activeStatusRange = kv.active_status
    ? normalizeA1RangeJs(kv.active_status)
    : '';
  const credentialsFile = (kv.credentials_file || 'config/service.json')
    .replace(/\\+/g, '/')
    .replace(/^\.?\/+/, '')
    .replace(/^extension\/+/i, '');
  const platform = (kv.platform || kv.platform_filter || 'TTK').toUpperCase();
  const activeOnly = kv.active_only
    ? ['true', '1', 'yes'].includes(kv.active_only.toLowerCase())
    : Boolean(activeStatusRange);

  if (!spreadsheetId || spreadsheetId.startsWith('<')) {
    throw new Error('Missing valid spreadsheet_id in config/sheet.yaml');
  }

  return {
    credentialsFile,
    spreadsheetId,
    worksheet,
    sellerFullMatchRange,
    sellerUsedIdRange,
    activeStatusRange,
    platform,
    activeOnly
  };
}

async function importServiceAccountPrivateKey(pem) {
  const b64 = String(pem || '').replace(
    /-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s+/g,
    ''
  );
  const bin = atob(b64);
  const der = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return crypto.subtle.importKey(
    'pkcs8',
    der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

async function getGoogleSheetsAccessToken(serviceAccount) {
  const nowMs = Date.now();
  if (cachedGoogleAccessToken && nowMs < cachedGoogleTokenExpiresAt - 60_000) {
    return cachedGoogleAccessToken;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const tokenUri = serviceAccount.token_uri || GOOGLE_TOKEN_URI;
  const headerB64 = encodeUtf8Base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimsB64 = encodeUtf8Base64Url(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: GOOGLE_SHEETS_READONLY_SCOPE,
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600
    })
  );

  const signingInput = `${headerB64}.${claimsB64}`;
  const cryptoKey = await importServiceAccountPrivateKey(serviceAccount.private_key);
  const sigBuffer = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    utf8Encoder.encode(signingInput)
  );
  const jwt = `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuffer))}`;

  const tokenRes = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    }),
    signal: AbortSignal.timeout(10_000)
  });

  if (!tokenRes.ok) {
    throw new Error(`OAuth token HTTP ${tokenRes.status}`);
  }

  const tokenData = await tokenRes.json();
  cachedGoogleAccessToken = tokenData.access_token;
  cachedGoogleTokenExpiresAt = nowMs + (Number(tokenData.expires_in) || 3600) * 1000;
  return cachedGoogleAccessToken;
}

async function fetchSheetClientMappingFromGoogle() {
  const sheetYamlUrl = chrome.runtime.getURL('config/sheet.yaml');
  const yamlRes = await fetch(sheetYamlUrl, { cache: 'no-store' });
  if (!yamlRes.ok) {
    throw new Error('Could not read extension/config/sheet.yaml (run scripts/setup.bat)');
  }
  const cfg = parseSheetYamlText(await yamlRes.text());

  const credsRelPath = cfg.credentialsFile.startsWith('config/')
    ? cfg.credentialsFile
    : `config/${cfg.credentialsFile}`;
  const credsRes = await fetch(chrome.runtime.getURL(credsRelPath), { cache: 'no-store' });
  if (!credsRes.ok) {
    throw new Error(`Could not read ${credsRelPath}`);
  }
  const serviceAccount = await credsRes.json();
  const accessToken = await getGoogleSheetsAccessToken(serviceAccount);

  const safeSheet = cfg.worksheet.replace(/'/g, "''");
  const batchUrl = new URL(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(cfg.spreadsheetId)}/values:batchGet`
  );
  batchUrl.searchParams.append('ranges', `'${safeSheet}'!${cfg.sellerFullMatchRange}`);
  batchUrl.searchParams.append('ranges', `'${safeSheet}'!${cfg.sellerUsedIdRange}`);
  if (cfg.activeStatusRange) {
    batchUrl.searchParams.append('ranges', `'${safeSheet}'!${cfg.activeStatusRange}`);
  }

  const sheetRes = await fetch(batchUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(12_000)
  });
  if (!sheetRes.ok) {
    throw new Error(`Google Sheets HTTP ${sheetRes.status}`);
  }

  const sheetJson = await sheetRes.json();
  const valueRanges = sheetJson.valueRanges || [];
  const fullRows = valueRanges[0]?.values || [];
  const idRows = valueRanges[1]?.values || [];
  const statusRows = valueRanges[2]?.values || [];

  const totalRows = Math.max(fullRows.length, idRows.length, statusRows.length);
  const platformToken = cfg.platform ? `.${cfg.platform}.` : '';
  const buckets = new Map();

  for (let i = 0; i < totalRows; i++) {
    const fullVal = String(fullRows[i]?.[0] || '').trim();
    const idVal = String(idRows[i]?.[0] || '').trim();
    if (!fullVal && !idVal) continue;

    if (cfg.activeStatusRange && cfg.activeOnly) {
      const statusVal = String(statusRows[i]?.[0] || '').trim().toUpperCase();
      if (statusVal !== 'TRUE') continue;
    }

    const candidateUpper = `${idVal} ${fullVal}`.toUpperCase();
    if (platformToken && !candidateUpper.includes(platformToken)) continue;
    if (idVal.toUpperCase().endsWith('.TBD') || fullVal.toUpperCase().endsWith('.TBD')) continue;

    const clientName = fullVal.includes(' - ')
      ? fullVal.split(' - ', 1)[0].trim()
      : '';
    if (!clientName) continue;

    const codeKey = (idVal || fullVal.split(' - ').pop() || '').trim().toUpperCase();
    if (!codeKey) continue;

    const candidateKeys = new Set([codeKey]);
    const codeMatch = `${idVal} ${fullVal}`.toUpperCase().match(/([A-Z]{2}\.[A-Z]{3}\.\d+)/);
    if (codeMatch) {
      candidateKeys.add(codeMatch[1]);
    }

    for (const key of candidateKeys) {
      let list = buckets.get(key);
      if (!list) {
        list = [];
        buckets.set(key, list);
      }
      if (!list.includes(clientName)) {
        list.push(clientName);
      }
    }
  }

  const clientMap = {};
  for (const [codeKey, clients] of buckets.entries()) {
    clientMap[codeKey] = clients.join(', ');
  }

  cachedSheetClientMap = clientMap;
  cachedSheetMapUpdatedAt = Date.now();
  chrome.storage.local.set({
    ttk_sheet_client_cache: {
      map: clientMap,
      updatedAt: cachedSheetMapUpdatedAt
    }
  });
  return clientMap;
}

async function getSheetClientMap(forceRefresh = false) {
  await hydrateCaches();
  const isFresh =
    cachedSheetClientMap && Date.now() - cachedSheetMapUpdatedAt < SHEET_CACHE_TTL_MS;
  if (!forceRefresh && isFresh) {
    return cachedSheetClientMap;
  }
  if (!inflightSheetMapPromise) {
    inflightSheetMapPromise = fetchSheetClientMappingFromGoogle().finally(() => {
      inflightSheetMapPromise = null;
    });
  }
  return inflightSheetMapPromise;
}

async function resolveClientForSellerId(sellerId, forceRefresh = false) {
  const key = String(sellerId || '').trim().toUpperCase();
  if (!key) {
    return { ok: true, client: 'Unmapped', unmapped: true };
  }
  try {
    const clientMap = await getSheetClientMap(forceRefresh);
    const matchedClient = clientMap?.[key];
    if (matchedClient) {
      return { ok: true, client: matchedClient, unmapped: false };
    }
    return { ok: true, client: 'Unmapped', unmapped: true };
  } catch (err) {
    console.warn('[TikTok Extension] Client lookup failed:', err?.message || err);
    return { ok: false, client: 'Unmapped', unmapped: true, error: err?.message || String(err) };
  }
}

function hydrateCaches() {
  if (hydratePromise) return hydratePromise;
  hydratePromise = new Promise((resolve) => {
    chrome.storage.local.get(
      ['ttk_seller_payload', 'ttk_period_config', 'ttk_sheet_client_cache', 'ttk_export_job'],
      (res) => {
        if (res.ttk_seller_payload) cachedSellerPayload = res.ttk_seller_payload;
        if (res.ttk_period_config) cachedPeriodConfig = res.ttk_period_config;
        if (res.ttk_sheet_client_cache?.map) {
          cachedSheetClientMap = res.ttk_sheet_client_cache.map;
          cachedSheetMapUpdatedAt = res.ttk_sheet_client_cache.updatedAt || 0;
        }
        // Clear stale running flag if service worker restarted mid-job
        if (res.ttk_export_job?.running && !self.TTKExportEngine.getJobState()?.running) {
          const stale = { ...res.ttk_export_job, running: false };
          chrome.storage.local.set({ ttk_export_job: stale });
        }
        resolve();
      }
    );
  });
  return hydratePromise;
}

hydrateCaches();

chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace !== 'local') return;
  if (changes.ttk_seller_payload) {
    cachedSellerPayload = changes.ttk_seller_payload.newValue || null;
  }
  if (changes.ttk_period_config) {
    cachedPeriodConfig = changes.ttk_period_config.newValue || null;
  }
});

chrome.runtime.onInstalled.addListener(() => {
  console.log(`[TikTok Extension] Extension installed/reloaded (v${BG_VERSION}).`);
  chrome.storage.local.remove([
    'ttk_workflow_running',
    'ttk_workflow_log',
    'ttk_expected_download',
    'ttk_record_mode',
    'ttk_api_records'
  ]);
  hydrateCaches();
});

function sanitizeFilenamePart(value, fallback = 'UNKNOWN') {
  const cleaned = String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  return cleaned || fallback;
}

function getTodayLocalDateStr() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function isTikTokManualDownload(downloadItem) {
  const filenameLower = (downloadItem.filename || '').toLowerCase();
  if (TIKTOK_FILENAME_PATTERNS.some((pat) => filenameLower.includes(pat))) {
    return true;
  }
  const haystack = [
    downloadItem.url || '',
    downloadItem.finalUrl || '',
    downloadItem.referrer || ''
  ]
    .join(' ')
    .toLowerCase();
  return TIKTOK_DOMAIN_KEYWORDS.some((kw) => haystack.includes(kw));
}

// Deterministic routing for API-engine downloads + fallback routing for manual TikTok exports
if (chrome.downloads && chrome.downloads.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
    // 1) Managed API-engine download -> exact target filename
    const managedFilename = self.TTKExportEngine.getManagedDownloadFilename(downloadItem);
    if (managedFilename) {
      suggest({ filename: managedFilename, conflictAction: 'overwrite' });
      return;
    }

    const itemUrl = String(downloadItem.url || '');
    if (itemUrl.startsWith('blob:chrome-extension') || itemUrl.startsWith('data:')) {
      suggest();
      return;
    }

    // 2) Fallback: manual download from TikTok Seller Center
    if (!isTikTokManualDownload(downloadItem)) {
      suggest();
      return;
    }

    const rawBasename = (downloadItem.filename || '').split(/[\\/]/).pop() || '';
    const dotIdx = rawBasename.lastIndexOf('.');
    const ext = dotIdx > 0 ? rawBasename.slice(dotIdx) : '.xlsx';
    const rawStem = dotIdx > 0 ? rawBasename.slice(0, dotIdx) : rawBasename;

    const activeShop = cachedSellerPayload?.active_shop || cachedSellerPayload?.shops?.[0];
    const sellerId = sanitizeFilenamePart(activeShop?.formatted_seller_id, 'UNKNOWN_SELLER');
    const isMonthMode = cachedPeriodConfig?.mode === 'month';
    const modeFolder = isMonthMode ? 'Monthly' : 'Daily';
    const rawPeriod = cachedPeriodConfig
      ? isMonthMode
        ? cachedPeriodConfig.month
        : cachedPeriodConfig.date
      : '';
    const periodLabel = sanitizeFilenamePart(rawPeriod, getTodayLocalDateStr());
    const reportPrefix = sanitizeFilenamePart(rawStem, 'report');

    suggest({
      filename: `CE-Reports/${modeFolder}/${periodLabel}/${sellerId}/${reportPrefix}${ext}`,
      conflictAction: 'overwrite'
    });
  });
}

if (chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    self.TTKExportEngine.handleDownloadChanged(delta);
  });
}

let inflightCalcPromise = null;

function runNativeCalculateAndCleanup({
  deleteRaw = true,
  contentTypes = null,
  targetSellers = null,
  targetPeriods = null,
  stagingSubdir = null,
  stagingDir = null,
  expectedFileCount = 0
} = {}) {
  if (inflightCalcPromise) {
    return inflightCalcPromise;
  }

  const runningState = {
    status: 'running',
    message: 'Calculating metrics, updating Excel & cleaning raw files...',
    updatedAt: Date.now()
  };
  chrome.storage.local.set({ ttk_calc_state: runningState });

  inflightCalcPromise = new Promise((resolve) => {
    if (!chrome.runtime?.sendNativeMessage) {
      const errState = {
        status: 'error',
        needsSetup: true,
        error: 'Native Messaging API unavailable. Please reload the extension.',
        updatedAt: Date.now()
      };
      chrome.storage.local.set({ ttk_calc_state: errState });
      resolve(errState);
      return;
    }

    const nativePayload = {
      action: 'CALCULATE_AND_CLEANUP',
      deleteRaw: Boolean(deleteRaw)
    };
    if (Array.isArray(contentTypes) && contentTypes.length > 0) {
      nativePayload.contentTypes = contentTypes;
    }
    if (Array.isArray(targetSellers) && targetSellers.length > 0) {
      nativePayload.targetSellers = targetSellers;
    }
    if (Array.isArray(targetPeriods) && targetPeriods.length > 0) {
      nativePayload.targetPeriods = targetPeriods;
    }
    if (stagingSubdir) {
      nativePayload.stagingSubdir = String(stagingSubdir);
    }
    if (stagingDir) {
      nativePayload.stagingDir = String(stagingDir);
    }
    if (Number(expectedFileCount) > 0) {
      nativePayload.expectedFileCount = Number(expectedFileCount);
    }

    chrome.runtime.sendNativeMessage(
      NATIVE_HOST_NAME,
      nativePayload,
      (res) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr || !res) {
          const msg = lastErr?.message || 'Native host did not respond.';
          const needsSetup =
            /not found|specified native messaging host|forbidden/i.test(msg);
          const errState = {
            status: 'error',
            needsSetup,
            error: needsSetup
              ? 'Native host not registered. Run scripts/setup.bat once to enable auto-calculate & cleanup.'
              : msg,
            updatedAt: Date.now()
          };
          chrome.storage.local.set({ ttk_calc_state: errState });
          resolve(errState);
          return;
        }

        if (res.locked) {
          const lockedState = {
            status: 'locked',
            newResults: res.new_results || {},
            outputFile: res.output_file || '',
            error: res.error || 'Please close tiktok_content_metrics.xlsx and try again.',
            updatedAt: Date.now()
          };
          chrome.storage.local.set({ ttk_calc_state: lockedState });
          resolve(lockedState);
          return;
        }

        if (!res.ok) {
          const errState = {
            status: 'error',
            needsSetup: false,
            error: res.error || 'Calculation failed.',
            updatedAt: Date.now()
          };
          chrome.storage.local.set({ ttk_calc_state: errState });
          resolve(errState);
          return;
        }

        const doneState = {
          status: 'done',
          empty: Boolean(res.empty),
          newResults: res.new_results || {},
          totalSheets: res.total_sheets || 0,
          outputFile: res.output_file || '',
          deletedFiles: res.deleted_files || 0,
          freedBytes: res.freed_bytes || 0,
          message: res.message || '',
          updatedAt: Date.now()
        };
        chrome.storage.local.set({ ttk_calc_state: doneState });
        resolve(doneState);
      }
    );
  }).finally(() => {
    inflightCalcPromise = null;
  });

  return inflightCalcPromise;
}

self.TTKRunAutoCalculate = runNativeCalculateAndCleanup;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'SAVE_SELLER_DATA') {
    const payload = message.payload;
    if (!payload || !payload.shops) {
      sendResponse({ success: false });
      return;
    }

    const activeShop = payload.active_shop || payload.shops[0];
    if (cachedSheetClientMap) {
      for (const shop of payload.shops) {
        const matched = cachedSheetClientMap[String(shop.formatted_seller_id || '').toUpperCase()];
        if (matched) shop.resolved_client = matched;
      }
      if (activeShop?.formatted_seller_id) {
        const matched = cachedSheetClientMap[activeShop.formatted_seller_id.toUpperCase()];
        if (matched) activeShop.resolved_client = matched;
      }
    }

    cachedSellerPayload = payload;
    chrome.storage.local.set(
      {
        ttk_seller_payload: payload,
        ttk_last_updated: Date.now()
      },
      () => {
        const badgeText = activeShop?.country || `${payload.shops.length}`;
        chrome.action.setBadgeText({ text: badgeText });
        chrome.action.setBadgeBackgroundColor({ color: '#fe2c55' });
        sendResponse({ success: true, saved: payload.shops.length });
      }
    );
    return true;
  }

  if (message.action === 'RESOLVE_SELLER_CLIENT') {
    resolveClientForSellerId(message.sellerId, Boolean(message.forceRefresh)).then((res) => {
      sendResponse(res);
    });
    return true;
  }

  if (message.action === 'GET_SHEET_CLIENT_MAP') {
    getSheetClientMap(Boolean(message.forceRefresh))
      .then((map) => sendResponse({ ok: true, map: map || {} }))
      .catch((err) => sendResponse({ ok: false, map: {}, error: err?.message || String(err) }));
    return true;
  }

  if (message.action === 'FORCE_REFRESH_TAB_SELLER') {
    const tabId = message.tabId;
    const forceNetwork = Boolean(message.forceNetwork);
    if (!tabId || !chrome.scripting) {
      sendResponse({ ok: false, error: 'No active Seller Center tab' });
      return false;
    }

    (async () => {
      try {
        // Ensure content.js & injected.js are loaded on tabs opened before extension reload
        await chrome.scripting
          .executeScript({ target: { tabId }, files: ['src/content/content.js'] })
          .catch(() => {});
        await chrome.scripting
          .executeScript({ target: { tabId }, world: 'MAIN', files: ['src/content/injected.js'] })
          .catch(() => {});

        const results = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          args: [forceNetwork],
          func: async (shouldForceNetwork) => {
            const endpoint = '/api/v1/seller/workbench/get_all_sellers';
            const detectRegion = (rawUrl) => {
              try {
                const u = new URL(rawUrl || window.location.href);
                const p = (
                  u.searchParams.get('shop_region') ||
                  u.searchParams.get('region') ||
                  ''
                )
                  .trim()
                  .toUpperCase();
                if (p) return p;
                const m = u.hostname.toLowerCase().match(/^seller-([a-z]{2})\./);
                if (m) return m[1].toUpperCase();
                if (u.hostname.toLowerCase().includes('tokopedia.com')) return 'ID';
              } catch {
                // ignore
              }
              return '';
            };

            const detectSellerId = (rawUrl, data) => {
              try {
                const u = new URL(rawUrl || window.location.href);
                const s =
                  u.searchParams.get('seller_id') ||
                  u.searchParams.get('oec_seller_id') ||
                  u.searchParams.get('shop_id') ||
                  '';
                if (s.trim()) return s.trim();
              } catch {
                // ignore
              }
              return String(
                data?.data?.active_seller_id ||
                  data?.data?.current_seller_id ||
                  data?.data?.seller_id ||
                  data?.active_seller_id ||
                  ''
              ).trim();
            };

            const buildPayload = (data, reqUrl) => {
              const sellersData = data?.data?.sellers_data || data?.sellers_data;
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

              let activeShop = parsedShops[0];
              if (parsedShops.length > 1) {
                const targetId = detectSellerId(window.location.href, data);
                const targetRegion = detectRegion(window.location.href);
                activeShop =
                  (targetId &&
                    parsedShops.find(
                      (s) =>
                        String(s.seller) === targetId ||
                        String(s.global_seller_id) === targetId ||
                        String(s.unified_seller_id) === targetId
                    )) ||
                  (targetRegion &&
                    parsedShops.find(
                      (s) =>
                        s.country === targetRegion &&
                        (s.raw_seller_info?.is_current ||
                          s.raw_seller_info?.active ||
                          s.raw_seller_info?.selected)
                    )) ||
                  (targetRegion && parsedShops.find((s) => s.country === targetRegion)) ||
                  parsedShops.find(
                    (s) =>
                      s.raw_seller_info?.is_current ||
                      s.raw_seller_info?.active ||
                      s.raw_seller_info?.selected
                  ) ||
                  parsedShops[0];
              }

              return {
                shops: parsedShops,
                active_shop: activeShop,
                raw_data: data,
                endpoint_url: reqUrl,
                timestamp: Date.now()
              };
            };

            let payload = null;
            if (!shouldForceNetwork && window.__TIKTOK_SELLER_CAPTURED_DATA__?.raw_data) {
              payload = buildPayload(
                window.__TIKTOK_SELLER_CAPTURED_DATA__.raw_data,
                window.__TIKTOK_SELLER_CAPTURED_DATA__.endpoint_url
              );
            }

            if (!payload) {
              try {
                const region = detectRegion(window.location.href);
                const reqUrl = `${window.location.origin}${endpoint}?locale=en&language=en&aid=4068&app_name=i18n_ecom_shop&device_platform=web`;
                const headers = { 'Content-Type': 'application/json' };
                if (region) headers['X-Tt-Oec-Region'] = region;
                const res = await window.fetch(reqUrl, {
                  method: 'POST',
                  credentials: 'include',
                  cache: 'no-store',
                  headers,
                  body: '{}'
                });
                if (res.ok) {
                  const json = await res.json();
                  payload = buildPayload(json, reqUrl);
                }
              } catch {
                // fallback to cached window payload if available
              }
            }

            if (!payload && window.__TIKTOK_SELLER_CAPTURED_DATA__?.raw_data) {
              payload = buildPayload(
                window.__TIKTOK_SELLER_CAPTURED_DATA__.raw_data,
                window.__TIKTOK_SELLER_CAPTURED_DATA__.endpoint_url
              );
            }

            if (payload) {
              window.__TIKTOK_SELLER_CAPTURED_DATA__ = payload;
              window.dispatchEvent(
                new CustomEvent('TIKTOK_SELLER_CAPTURED', { detail: payload })
              );
            }
            return payload;
          }
        });

        const payload = results?.[0]?.result || null;
        if (!payload || !payload.shops || payload.shops.length === 0) {
          sendResponse({ ok: false, error: 'Could not detect Seller ID on current tab' });
          return;
        }

        const activeShop = payload.active_shop || payload.shops[0];
        if (cachedSheetClientMap) {
          for (const shop of payload.shops) {
            const matched = cachedSheetClientMap[String(shop.formatted_seller_id || '').toUpperCase()];
            if (matched) shop.resolved_client = matched;
          }
          if (activeShop?.formatted_seller_id) {
            const matched = cachedSheetClientMap[activeShop.formatted_seller_id.toUpperCase()];
            if (matched) activeShop.resolved_client = matched;
          }
        }

        cachedSellerPayload = payload;
        chrome.storage.local.set(
          {
            ttk_seller_payload: payload,
            ttk_last_updated: Date.now()
          },
          () => {
            const badgeText = activeShop?.country || `${payload.shops.length}`;
            chrome.action.setBadgeText({ text: badgeText });
            chrome.action.setBadgeBackgroundColor({ color: '#fe2c55' });
            sendResponse({ ok: true, payload });
          }
        );
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message.action === 'CHECK_BACKGROUND_READY') {
    sendResponse({
      ok: true,
      version: BG_VERSION,
      hasDownloadsOnDetermining: Boolean(chrome.downloads && chrome.downloads.onDeterminingFilename)
    });
    return false;
  }

  if (message.action === 'START_API_EXPORT') {
    self.TTKExportEngine.startBatchExport({
      tabId: message.tabId || null,
      shops: message.shops || [],
      periodConfig: message.periodConfig || cachedPeriodConfig,
      scope: message.scope || 'all'
    }).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'RETRY_FAILED_EXPORT') {
    self.TTKExportEngine.retryFailedExport({
      tabId: message.tabId || null
    }).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'STOP_API_EXPORT') {
    sendResponse(self.TTKExportEngine.stopExport());
    return false;
  }

  if (message.action === 'GET_EXPORT_JOB') {
    const live = self.TTKExportEngine.getJobState();
    const queue = self.TTKExportEngine.getQueueSummary();
    if (live) {
      sendResponse({ ok: true, job: live, queue });
      return false;
    }
    chrome.storage.local.get(['ttk_export_job', 'ttk_export_queue'], (res) => {
      sendResponse({
        ok: true,
        job: res.ttk_export_job || null,
        queue: res.ttk_export_queue || []
      });
    });
    return true;
  }

  if (message.action === 'RUN_CALCULATE_AND_CLEANUP') {
    runNativeCalculateAndCleanup({
      deleteRaw: message.deleteRaw !== false
    }).then((state) => sendResponse({ ok: state.status === 'done', state }));
    return true;
  }

  if (message.action === 'CLEAR_SELLER_DATA') {
    cachedSellerPayload = null;
    self.TTKExportEngine.clearJobState();
    chrome.storage.local.remove(
      ['ttk_seller_payload', 'ttk_last_updated', 'ttk_export_job', 'ttk_calc_state'],
      () => {
        chrome.action.setBadgeText({ text: '' });
        sendResponse({ success: true });
      }
    );
    return true;
  }
});
