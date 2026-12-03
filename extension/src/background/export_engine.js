/**
 * API-Based Export Engine for TikTok Shop Seller Center (v3.0.0)
 * Executes signed insights API calls inside an open Seller Center tab's MAIN world,
 * polls export tasks with exponential backoff, and downloads files directly to
 * Downloads/CE-Reports/{Daily|Monthly}/{period}/{formatted_seller_id}/{prefix}.xlsx.
 */

(function (globalScope) {
  'use strict';

  const MAX_CONCURRENCY = 2;
  const POLL_MAX_WAIT_MS = 10 * 60 * 1000; // 10 minutes for heavy sellers (30k-50k+ rows)
  const POLL_DELAYS_MS = [2000, 3000, 5000, 8000, 10000];
  const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes for large xlsx download

  const REGION_TIMEZONE_OFFSETS = {
    PH: 28800,
    SG: 28800,
    MY: 28800,
    TW: 28800,
    HK: 28800,
    CN: 28800,
    VN: 25200,
    TH: 25200,
    ID: 25200,
    JP: 32400,
    KR: 32400,
    GB: 0,
    UK: 0,
    IE: 0,
    DE: 3600,
    FR: 3600,
    IT: 3600,
    ES: 3600,
    US: -28800,
    MX: -21600,
    BR: -10800
  };

  const LIVE_LIST_STATS_TYPES = [
    12, 20, 61, 86, 32, 81, 2, 3, 4, 5, 6, 10, 12, 13, 14, 7, 8, 120
  ];

  const LIVE_EXPORT_STATS_TYPES = [
    2, 4, 3, 12, 14, 20, 30, 31, 36, 37, 34, 35, 21, 61, 87, 86, 80, 84, 83, 85, 82, 32, 33, 81
  ];

  // Lighter column subset (core table metrics incl. GMV, Views, Product Impressions)
  // used automatically as fallback when TikTok backend times out (status 3) on heavy Monthly LIVE exports.
  const LIVE_EXPORT_LITE_STATS_TYPES = [2, 3, 4, 12, 14, 20, 32, 61, 81, 86];

  const VIDEO_STATS_TYPES = [2, 6, 3, 5, 8, 100, 80, 63, 65, 203, 20, 60, 61, 420];

  const REPORT_DEFS = {
    live_linked: {
      key: 'live_linked',
      shortLabel: 'LIVE Linked',
      prefix: '1_LIVE_Linked',
      group: 'live',
      featureType: 4,
      maxPageSize: 10000,
      subModule: 3
    },
    live_affiliate: {
      key: 'live_affiliate',
      shortLabel: 'LIVE Affiliate',
      prefix: '2_LIVE_Affiliate',
      group: 'live',
      featureType: 5,
      maxPageSize: 20000,
      subModule: 3
    },
    video_linked: {
      key: 'video_linked',
      shortLabel: 'Video Linked',
      prefix: '3_Video_Linked',
      group: 'video',
      subModule: 39
    },
    video_affiliate: {
      key: 'video_affiliate',
      shortLabel: 'Video Affiliate',
      prefix: '4_Video_Affiliate',
      group: 'video',
      subModule: 39
    }
  };

  const SCOPE_REPORT_KEYS = {
    all: ['live_linked', 'video_linked', 'live_affiliate', 'video_affiliate'],
    live: ['live_linked', 'live_affiliate'],
    video: ['video_linked', 'video_affiliate']
  };
  const MAX_STATUS3_RETRIES = 2;
  const SAME_GROUP_COOLDOWN_MS = 1000;

  // Track API-initiated downloads so onDeterminingFilename routes them deterministically
  const pendingDownloadFilenameByUrl = new Map();
  const managedDownloadFilenameById = new Map();
  const downloadWaiters = new Map();

  let currentJob = null;
  let jobQueue = [];
  let queueRunning = false;
  let activeAbortController = null;
  let persistTimer = null;

  function sleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Export stopped by user'));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('Export stopped by user'));
      };
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function sanitizePart(value, fallback = 'UNKNOWN') {
    const cleaned = String(value || '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/[. ]+$/g, '')
      .trim();
    return cleaned || fallback;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatYMD(year, month1Based, day) {
    return `${year}-${pad2(month1Based)}-${pad2(day)}`;
  }

  function addDaysYMD(ymd, days) {
    const [y, m, d] = String(ymd).split('-').map(Number);
    const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + days));
    return formatYMD(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }

  function getTodayInTimezone(tzOffsetSeconds) {
    const localMs = Date.now() + tzOffsetSeconds * 1000;
    const dt = new Date(localMs);
    return formatYMD(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }

  function getTimezoneOffsetForRegion(region) {
    const key = String(region || '').trim().toUpperCase();
    if (Object.prototype.hasOwnProperty.call(REGION_TIMEZONE_OFFSETS, key)) {
      return REGION_TIMEZONE_OFFSETS[key];
    }
    return -new Date().getTimezoneOffset() * 60;
  }

  function computeTimeDescriptor(periodConfig, region, group) {
    const tzOffset = getTimezoneOffsetForRegion(region);
    const isMonth = periodConfig?.mode === 'month';
    let start;
    let end;
    let scenario;

    if (isMonth) {
      const rawMonth = String(periodConfig.month || '');
      const [yStr, mStr] = rawMonth.split('-');
      const year = Number(yStr) || new Date().getFullYear();
      const month = Number(mStr) || new Date().getMonth() + 1;
      start = formatYMD(year, month, 1);
      const nextYear = month === 12 ? year + 1 : year;
      const nextMonth = month === 12 ? 1 : month + 1;
      const firstOfNextMonth = formatYMD(nextYear, nextMonth, 1);
      const todayLocal = getTodayInTimezone(tzOffset);
      end = firstOfNextMonth <= todayLocal ? firstOfNextMonth : todayLocal;
      if (end <= start) {
        end = addDaysYMD(start, 1);
      }
      scenario = 10;
    } else {
      const rawDate = String(periodConfig?.date || '');
      start = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : getTodayInTimezone(tzOffset);
      end = addDaysYMD(start, 1);
      scenario = group === 'live' ? 7 : 1;
    }

    return {
      start,
      end,
      timezone_offset: tzOffset,
      scenario,
      granularity: group === 'live' ? 'ALL' : 'all',
      with_previous_period: false
    };
  }

  function buildCommonQuery(sellerId) {
    const params = new URLSearchParams({
      locale: 'en',
      language: 'en',
      oec_seller_id: String(sellerId),
      seller_id: String(sellerId),
      aid: '4068',
      app_name: 'i18n_ecom_shop',
      device_platform: 'web',
      use_content_type_definition: '1'
    });
    return params.toString();
  }

  function isSupportedSellerTabUrl(rawUrl) {
    if (!rawUrl) return false;
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      return (
        (host.includes('seller') && (host.includes('tiktok.com') || host.includes('tokopedia.com'))) ||
        host.includes('tiktokglobalshop.com') ||
        host.includes('id.tokopedia.com')
      );
    } catch {
      return false;
    }
  }

  async function resolveSellerTab(preferredTabId, preferredOrigin = null) {
    if (preferredTabId) {
      try {
        const tab = await chrome.tabs.get(preferredTabId);
        if (tab?.id && isSupportedSellerTabUrl(tab.url)) {
          return { tabId: tab.id, origin: new URL(tab.url).origin };
        }
      } catch {
        // fallback to querying open Seller Center tabs
      }
    }

    const tabs = await chrome.tabs.query({
      url: [
        'https://*.tiktok.com/*',
        'https://*.tiktokglobalshop.com/*',
        'https://*.tokopedia.com/*'
      ]
    });
    const validTabs = tabs.filter((t) => t.id && isSupportedSellerTabUrl(t.url));
    const matched =
      (preferredOrigin &&
        validTabs.find((t) => {
          try {
            return new URL(t.url).origin === preferredOrigin;
          } catch {
            return false;
          }
        })) ||
      validTabs[0];
    if (!matched) {
      throw new Error('No open TikTok Seller Center tab found. Please open Seller Center first.');
    }
    return { tabId: matched.id, origin: new URL(matched.url).origin };
  }

  /**
   * Executes a signed POST request inside the Seller Center tab's MAIN world
   * so TikTok's unisec SDK automatically attaches msToken, X-Bogus, X-Gnarly & cookies.
   */
  async function apiPostInTab(tabId, pathWithQuery, region, bodyObj) {
    const execResults = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [pathWithQuery, String(region || '').toUpperCase(), bodyObj],
      func: async (path, reg, body) => {
        try {
          const headers = { 'Content-Type': 'application/json' };
          if (reg) headers['X-Tt-Oec-Region'] = reg;
          const res = await window.fetch(`${window.location.origin}${path}`, {
            method: 'POST',
            credentials: 'include',
            headers,
            body: JSON.stringify(body)
          });
          const text = await res.text();
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON response
          }
          return {
            ok: res.ok,
            status: res.status,
            json,
            text: json ? undefined : text.slice(0, 240),
            origin: window.location.origin
          };
        } catch (err) {
          return {
            ok: false,
            status: 0,
            error: err?.message || String(err),
            origin: window.location.origin
          };
        }
      }
    });

    const result = execResults?.[0]?.result;
    if (!result) {
      throw new Error('Failed to execute API request in Seller Center tab');
    }
    if (result.error) {
      throw new Error(result.error);
    }
    if (!result.ok) {
      if (result.status === 401 || result.status === 403) {
        throw new Error(`Session expired (HTTP ${result.status}). Please re-login Seller Center.`);
      }
      throw new Error(result.json?.message || `HTTP ${result.status}`);
    }
    if (!result.json || typeof result.json !== 'object') {
      throw new Error('Unexpected non-JSON API response');
    }
    if (result.json.code !== 0) {
      throw new Error(result.json.message || `API error code ${result.json.code}`);
    }
    return { data: result.json.data || {}, json: result.json, origin: result.origin };
  }

  function extractTotalFromSegments(data) {
    const seg = data?.segments?.[0];
    const total = seg?.list_control?.next_pagination?.total;
    if (typeof total === 'number' && Number.isFinite(total)) {
      return total;
    }
    const stats = seg?.timed_lists?.[0]?.stats;
    if (Array.isArray(stats)) {
      return stats.length;
    }
    return 0;
  }

  async function pollExportTask(tabId, sellerId, region, subModule, taskId, onTick, signal) {
    const startedAt = Date.now();
    const query = buildCommonQuery(sellerId);
    const path = `/api/v1/insights/seller/shop/export/task/list?${query}`;
    let attempt = 0;

    while (true) {
      if (signal?.aborted) {
        throw new Error('Export stopped by user');
      }

      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs > POLL_MAX_WAIT_MS) {
        throw new Error('Export task timed out after 10 minutes');
      }

      const delayMs = POLL_DELAYS_MS[Math.min(attempt, POLL_DELAYS_MS.length - 1)];
      await sleep(delayMs, signal);
      attempt += 1;

      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      if (onTick) onTick(elapsedSec);

      const { json, data } = await apiPostInTab(tabId, path, region, { sub_modules: [subModule] });
      const tasks = Array.isArray(json?.export_tasks)
        ? json.export_tasks
        : Array.isArray(data?.export_tasks)
          ? data.export_tasks
          : [];
      const matched = tasks.find((t) => String(t?.task_id) === String(taskId));

      if (!matched) {
        // Task may not appear on the very first poll; keep waiting
        continue;
      }

      if (matched.status === 2) {
        return matched;
      }
      if (matched.status === 3 || matched.status === 4) {
        const err = new Error(`TikTok export failed (status ${matched.status})`);
        err.retryableTikTokStatus = matched.status === 3;
        throw err;
      }
    }
  }

  function waitForDownloadComplete(downloadId, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Export stopped by user'));
        return;
      }

      const timeoutId = setTimeout(() => {
        cleanup();
        reject(new Error('File download timed out'));
      }, DOWNLOAD_TIMEOUT_MS);

      const onAbort = () => {
        cleanup();
        reject(new Error('Export stopped by user'));
      };

      const cleanup = () => {
        clearTimeout(timeoutId);
        downloadWaiters.delete(downloadId);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      downloadWaiters.set(downloadId, {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (err) => {
          cleanup();
          reject(err);
        }
      });

      // Handle case where download already completed before listener attached
      chrome.downloads.search({ id: downloadId }, (items) => {
        if (chrome.runtime.lastError || !items || !items.length) return;
        const item = items[0];
        if (item.state === 'complete') {
          downloadWaiters.get(downloadId)?.resolve();
        } else if (item.state === 'interrupted') {
          downloadWaiters.get(downloadId)?.reject(new Error(item.error || 'Download interrupted'));
        }
      });
    });
  }

  async function downloadExportFile(origin, taskId, sellerId, targetFilename, signal) {
    const fileUrl =
      `${origin}/api/v1/insights/seller/shop/export/file/${encodeURIComponent(taskId)}` +
      `?aid=4068&language=en&oec_seller_id=${encodeURIComponent(sellerId)}&use_content_type_definition=1`;

    pendingDownloadFilenameByUrl.set(fileUrl, targetFilename);

    let downloadId;
    try {
      downloadId = await new Promise((resolve, reject) => {
        chrome.downloads.download(
          {
            url: fileUrl,
            filename: targetFilename,
            conflictAction: 'overwrite',
            saveAs: false
          },
          (id) => {
            if (chrome.runtime.lastError || typeof id !== 'number') {
              reject(new Error(chrome.runtime.lastError?.message || 'chrome.downloads.download failed'));
              return;
            }
            resolve(id);
          }
        );
      });
      managedDownloadFilenameById.set(downloadId, targetFilename);
      await waitForDownloadComplete(downloadId, signal);
      const actualPath = await new Promise((resolve) => {
        chrome.downloads.search({ id: downloadId }, (items) => {
          resolve(items?.[0]?.filename || '');
        });
      });
      return actualPath;
    } finally {
      pendingDownloadFilenameByUrl.delete(fileUrl);
      if (typeof downloadId === 'number') {
        setTimeout(() => managedDownloadFilenameById.delete(downloadId), 15000);
      }
    }
  }

  function buildTargetFilename(periodConfig, formattedSellerId, reportDef, jobId = null) {
    const isMonth = periodConfig?.mode === 'month';
    const modeFolder = isMonth ? 'Monthly' : 'Daily';
    const rawPeriod = isMonth ? periodConfig?.month : periodConfig?.date;
    const periodLabel = sanitizePart(rawPeriod, getTodayInTimezone(-new Date().getTimezoneOffset() * 60));
    const safeSeller = sanitizePart(formattedSellerId, 'UNKNOWN_SELLER');
    const jobSegment = jobId ? `${sanitizePart(jobId, 'job')}/` : '';
    return `CE-Reports/${jobSegment}${modeFolder}/${periodLabel}/${safeSeller}/${reportDef.prefix}.xlsx`;
  }

  function buildQueueSummary() {
    return jobQueue.map((j) => ({
      id: j.id,
      label: j.label,
      scope: j.scope,
      totalTasks: j.tasks.length,
      createdAt: j.createdAt
    }));
  }

  function persistJobState(immediate = false) {
    const payload = {
      ttk_export_queue: buildQueueSummary()
    };
    if (currentJob) {
      payload.ttk_export_job = currentJob;
    }
    if (immediate) {
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      chrome.storage.local.set(payload);
      return;
    }
    if (!persistTimer) {
      persistTimer = setTimeout(() => {
        persistTimer = null;
        const deferred = { ttk_export_queue: buildQueueSummary() };
        if (currentJob) deferred.ttk_export_job = currentJob;
        chrome.storage.local.set(deferred);
      }, 150);
    }
  }

  function updateTask(task, patch, immediate = false) {
    Object.assign(task, patch, { updatedAt: Date.now() });
    recomputeJobSummary();
    persistJobState(immediate);
  }

  function recomputeJobSummary() {
    if (!currentJob) return;
    const summary = {
      total: currentJob.tasks.length,
      queued: 0,
      running: 0,
      done: 0,
      empty: 0,
      failed: 0,
      cancelled: 0
    };
    for (const t of currentJob.tasks) {
      if (t.status === 'queued') summary.queued += 1;
      else if (t.status === 'done') summary.done += 1;
      else if (t.status === 'empty') summary.empty += 1;
      else if (t.status === 'failed') summary.failed += 1;
      else if (t.status === 'cancelled') summary.cancelled += 1;
      else summary.running += 1;
    }
    currentJob.summary = summary;
  }

  async function runSingleReportTask(
    tabId,
    fallbackOrigin,
    periodConfig,
    task,
    signal,
    { useLiteLiveColumns = false } = {}
  ) {
    const reportDef = REPORT_DEFS[task.reportKey];
    if (!reportDef) {
      throw new Error(`Unknown report key: ${task.reportKey}`);
    }

    const effectivePeriod = task.periodConfig || periodConfig;
    const sellerId = task.sellerId;
    const region = task.region;
    const query = buildCommonQuery(sellerId);
    const timeDescriptor = computeTimeDescriptor(effectivePeriod, region, reportDef.group);
    let activeOrigin = fallbackOrigin;

    if (signal?.aborted) throw new Error('Export stopped by user');

    updateTask(task, { status: 'checking', message: 'Checking data...', startedAt: Date.now() });

    let totalRows = 0;
    let taskId = null;

    if (reportDef.group === 'live') {
      // 1) Pre-check row count
      const listRes = await apiPostInTab(
        tabId,
        `/api/v4/insights/seller/live/list?${query}`,
        region,
        {
          request: {
            params: [
              {
                list_control: {
                  pagination: { size: 1, page: 0 },
                  rules: [{ direction: 2, field: 'LIVE_LIST_START_TIMESTAMP' }]
                },
                filter: {
                  creator_id: [],
                  feature_type: reportDef.featureType
                },
                time_selector: { period: 10, granularity: 1 },
                time_descriptor: timeDescriptor,
                stats_types: LIVE_LIST_STATS_TYPES
              }
            ]
          }
        }
      );
      activeOrigin = listRes.origin || activeOrigin;
      totalRows = extractTotalFromSegments(listRes.data);

      if (totalRows <= 0) {
        updateTask(task, {
          status: 'empty',
          totalRows: 0,
          message: 'No data (0)',
          finishedAt: Date.now()
        });
        return;
      }

      if (signal?.aborted) throw new Error('Export stopped by user');

      // 2) Create export task (single call)
      updateTask(task, {
        status: 'exporting',
        totalRows,
        message: `Creating export (${totalRows.toLocaleString()})...`
      });

      const exportSize = Math.min(totalRows, reportDef.maxPageSize || 20000);
      const exportStats = useLiteLiveColumns
        ? LIVE_EXPORT_LITE_STATS_TYPES
        : LIVE_EXPORT_STATS_TYPES;

      const exportRes = await apiPostInTab(
        tabId,
        `/api/v4/insights/seller/live/list/export?${query}`,
        region,
        {
          request: {
            params: [
              {
                filter: {
                  creator_id: [],
                  feature_type: reportDef.featureType
                },
                list_control: {
                  pagination: { size: exportSize, page: 0 },
                  rules: [{ direction: 2, field: 'LIVE_LIST_START_TIMESTAMP' }]
                },
                time_selector: { period: 10, granularity: 1 },
                time_descriptor: timeDescriptor,
                stats_types: exportStats
              }
            ]
          }
        }
      );
      activeOrigin = exportRes.origin || activeOrigin;
      taskId = exportRes.data?.file;
    } else {
      // Video reports
      let filter;
      if (reportDef.key === 'video_linked') {
        const creatorRes = await apiPostInTab(
          tabId,
          `/api/v2/insights/seller/shop/video/analytics/creator/list?${query}`,
          region,
          {
            request: {
              params: [
                {
                  time_descriptor: timeDescriptor,
                  stats_types: [1],
                  filter: { creator_types: [1, 2] },
                  list_control: { pagination: { page: 0, size: 50 } }
                }
              ]
            }
          }
        );
        activeOrigin = creatorRes.origin || activeOrigin;
        const stats = creatorRes.data?.segments?.[0]?.timed_lists?.[0]?.stats || [];
        const creatorIds = stats.map((s) => s?.creator?.id).filter(Boolean);

        if (creatorIds.length === 0) {
          updateTask(task, {
            status: 'empty',
            totalRows: 0,
            message: 'No linked creators',
            finishedAt: Date.now()
          });
          return;
        }

        filter = {
          creator_ids: creatorIds,
          author_type: [1, 2],
          only_boost_video: false,
          get_only_accessible_videos: true,
          enable_violation_diagnosis: false
        };
      } else {
        filter = { author_type: [3] };
      }

      if (signal?.aborted) throw new Error('Export stopped by user');

      // 1) Pre-check video count
      const videoListRes = await apiPostInTab(
        tabId,
        `/api/v2/insights/seller/shop/video/analytics/video/list?${query}`,
        region,
        {
          request: {
            params: [
              {
                list_control: {
                  rules: [{ direction: 2, field: 'SHOP_VIDEO_ANALYTICS_VIDEO_LIST_REVENUE' }],
                  pagination: { size: 1, page: 0 }
                },
                time_descriptor: timeDescriptor,
                filter,
                stats_types: VIDEO_STATS_TYPES
              }
            ]
          }
        }
      );
      activeOrigin = videoListRes.origin || activeOrigin;
      totalRows = extractTotalFromSegments(videoListRes.data);

      if (totalRows <= 0) {
        updateTask(task, {
          status: 'empty',
          totalRows: 0,
          message: 'No data (0)',
          finishedAt: Date.now()
        });
        return;
      }

      if (signal?.aborted) throw new Error('Export stopped by user');

      // 2) Create video export task (single call with exact total size)
      updateTask(task, {
        status: 'exporting',
        totalRows,
        message: `Creating export (${totalRows.toLocaleString()})...`
      });

      const exportRes = await apiPostInTab(
        tabId,
        `/api/v2/insights/seller/shop/video/analytics/video/list/export?${query}`,
        region,
        {
          request: {
            params: [
              {
                list_control: {
                  rules: [{ direction: 2, field: 'SHOP_VIDEO_ANALYTICS_VIDEO_LIST_REVENUE' }],
                  pagination: { size: totalRows, page: 0 }
                },
                time_descriptor: timeDescriptor,
                filter,
                stats_types: VIDEO_STATS_TYPES
              }
            ]
          }
        }
      );
      activeOrigin = exportRes.origin || activeOrigin;
      taskId = exportRes.data?.file;
    }

    if (!taskId) {
      throw new Error('Export API did not return a task ID');
    }

    // 3) Poll until ready (status === 2)
    updateTask(task, {
      status: 'polling',
      taskId,
      message: `Generating (${totalRows.toLocaleString()})...`
    });

    await pollExportTask(
      tabId,
      sellerId,
      region,
      reportDef.subModule,
      taskId,
      (elapsedSec) => {
        updateTask(task, {
          elapsedSec,
          message: `Generating ${elapsedSec}s (${totalRows.toLocaleString()})`
        });
      },
      signal
    );

    if (signal?.aborted) throw new Error('Export stopped by user');

    // 4) Direct download to CE-Reports/<jobId>/...
    const targetFilename = buildTargetFilename(
      effectivePeriod,
      task.formattedSellerId,
      reportDef,
      task.jobId || currentJob?.id || null
    );
    updateTask(task, {
      status: 'downloading',
      message: 'Downloading...'
    });

    const actualFilePath = await downloadExportFile(
      activeOrigin,
      taskId,
      sellerId,
      targetFilename,
      signal
    );

    updateTask(task, {
      status: 'done',
      filename: targetFilename,
      actualFilePath: actualFilePath || '',
      message: `Done (${totalRows.toLocaleString()})`,
      finishedAt: Date.now()
    });
  }

  async function executeTaskQueue(tabId, origin, periodConfig, tasksToRun) {
    const controller = new AbortController();
    activeAbortController = controller;
    const signal = controller.signal;

    // Group-serialized scheduler: never run 2 LIVE exports or 2 Video exports at the same second
    // (runs up to 1 LIVE + 1 Video concurrently across distinct TikTok backend services).
    const pendingTasks = [...tasksToRun];
    const activeGroups = new Set();

    async function runWithStatus3Retry(task) {
      for (let attempt = 0; attempt <= MAX_STATUS3_RETRIES; attempt++) {
        try {
          // On retry for LIVE (after TikTok status 3 timeout/overload), switch to lite columns
          const useLiteLiveColumns = attempt >= 1 && REPORT_DEFS[task.reportKey]?.group === 'live';
          await runSingleReportTask(tabId, origin, periodConfig, task, signal, {
            useLiteLiveColumns
          });
          return;
        } catch (err) {
          if (signal.aborted || !err?.retryableTikTokStatus || attempt >= MAX_STATUS3_RETRIES) {
            throw err;
          }
          const nextNum = attempt + 1;
          const isLive = REPORT_DEFS[task.reportKey]?.group === 'live';
          updateTask(task, {
            status: 'exporting',
            message: isLive
              ? `Server timeout (s3), lite retry ${nextNum}/${MAX_STATUS3_RETRIES}...`
              : `Server timeout (s3), retry ${nextNum}/${MAX_STATUS3_RETRIES}...`
          });
          await sleep(4000, signal);
        }
      }
    }

    async function worker() {
      while (!signal.aborted) {
        const nextIdx = pendingTasks.findIndex((t) => {
          const grp = REPORT_DEFS[t.reportKey]?.group || 'other';
          return !activeGroups.has(grp);
        });

        if (nextIdx === -1) {
          if (pendingTasks.length === 0) break;
          // Another worker is currently running the same group (e.g., LIVE-only batch); wait briefly
          await sleep(300, signal).catch(() => {});
          continue;
        }

        const [task] = pendingTasks.splice(nextIdx, 1);
        const grp = REPORT_DEFS[task.reportKey]?.group || 'other';
        activeGroups.add(grp);

        try {
          await runWithStatus3Retry(task);
        } catch (err) {
          if (signal.aborted) {
            updateTask(task, {
              status: 'cancelled',
              message: 'Stopped',
              finishedAt: Date.now()
            });
          } else {
            updateTask(task, {
              status: 'failed',
              error: err?.message || String(err),
              message: err?.message || 'Failed',
              finishedAt: Date.now()
            });
          }
        } finally {
          if (!signal.aborted && pendingTasks.some((t) => (REPORT_DEFS[t.reportKey]?.group || 'other') === grp)) {
            await sleep(SAME_GROUP_COOLDOWN_MS, signal).catch(() => {});
          }
          activeGroups.delete(grp);
        }
      }
    }

    const workerCount = Math.min(MAX_CONCURRENCY, Math.max(1, tasksToRun.length));
    const workers = [];
    for (let i = 0; i < workerCount; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    if (signal.aborted) {
      for (const t of tasksToRun) {
        if (t.status === 'queued') {
          updateTask(t, { status: 'cancelled', message: 'Stopped', finishedAt: Date.now() });
        }
      }
    }

    if (activeAbortController === controller) {
      activeAbortController = null;
    }

    let shouldAutoCalculate = false;
    if (currentJob) {
      currentJob.running = false;
      currentJob.finishedAt = Date.now();
      recomputeJobSummary();
      persistJobState(true);
      const completedCount = (currentJob.summary?.done || 0) + (currentJob.summary?.empty || 0);
      shouldAutoCalculate = !signal.aborted && completedCount > 0;
    }

    if (shouldAutoCalculate && typeof globalScope.TTKRunAutoCalculate === 'function') {
      // Scope popup display & workbook update strictly to what actually ran & succeeded in this action
      const failedGroups = new Set();
      const finishedGroups = new Set();
      const doneGroups = new Set();
      const targetSellersSet = new Set();
      const targetPeriodsSet = new Set();

      for (const t of tasksToRun) {
        const grp = REPORT_DEFS[t.reportKey]?.group;
        if (!grp) continue;
        if (t.status === 'done' || t.status === 'empty') {
          finishedGroups.add(grp);
          if (t.status === 'done') doneGroups.add(grp);
          if (t.formattedSellerId) targetSellersSet.add(t.formattedSellerId);
          if (t.periodLabel) targetPeriodsSet.add(t.periodLabel);
        } else if (t.status === 'failed' || t.status === 'cancelled') {
          failedGroups.add(grp);
        }
      }

      const cleanGroups = [...finishedGroups].filter((g) => !failedGroups.has(g));
      const finalTypes = cleanGroups.length > 0 ? cleanGroups : [...doneGroups];

      if (finalTypes.length > 0) {
        // Resolve the actual per-job staging directory from Chrome's real downloaded file path
        // (works even if Chrome's Downloads folder is on D:\, OneDrive, or a custom profile path).
        const jobId = currentJob?.id || '';
        let resolvedStagingDir = null;
        let expectedFileCount = 0;
        for (const t of tasksToRun) {
          const grp = REPORT_DEFS[t.reportKey]?.group;
          if (t.status === 'done' && finalTypes.includes(grp)) {
            expectedFileCount += 1;
            if (!resolvedStagingDir && t.actualFilePath && jobId) {
              const norm = String(t.actualFilePath).replace(/\\/g, '/');
              const marker = `/${jobId}/`;
              const idx = norm.indexOf(marker);
              if (idx >= 0) {
                resolvedStagingDir = norm.slice(0, idx + marker.length - 1);
              }
            }
          }
        }

        await sleep(450);
        try {
          await globalScope.TTKRunAutoCalculate({
            deleteRaw: true,
            contentTypes: finalTypes,
            targetSellers: [...targetSellersSet],
            targetPeriods: [...targetPeriodsSet],
            stagingSubdir: jobId || null,
            stagingDir: resolvedStagingDir,
            expectedFileCount
          });
        } catch {
          // Error state is already persisted by TTKRunAutoCalculate
        }
      }
    }
  }

  const MAX_MULTI_DAY_SPAN = 31;

  function expandPeriodConfigs(periodConfig) {
    if (periodConfig?.mode === 'month') {
      const m = String(periodConfig.month || '').trim();
      return [{ mode: 'month', month: m, periodLabel: m }];
    }

    const startDate = String(periodConfig?.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      throw new Error('Please choose a valid Target Date.');
    }

    const isMulti = Boolean(periodConfig?.multiDay);
    const endDate = isMulti && periodConfig?.endDate
      ? String(periodConfig.endDate).trim()
      : startDate;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      throw new Error('Please choose a valid End Date.');
    }
    if (endDate < startDate) {
      throw new Error('End Date must be on or after Start Date.');
    }

    const periods = [];
    let cur = startDate;
    while (cur <= endDate) {
      if (periods.length >= MAX_MULTI_DAY_SPAN) {
        throw new Error(`Date range cannot exceed ${MAX_MULTI_DAY_SPAN} days.`);
      }
      periods.push({ mode: 'day', date: cur, periodLabel: cur });
      cur = addDaysYMD(cur, 1);
    }
    return periods;
  }

  async function processJobQueue() {
    if (queueRunning) return;
    queueRunning = true;
    try {
      while (jobQueue.length > 0) {
        const nextJob = jobQueue.shift();
        if (!nextJob) continue;

        currentJob = nextJob;
        currentJob.running = true;
        currentJob.startedAt = Date.now();
        recomputeJobSummary();
        chrome.storage.local.remove(['ttk_calc_state']);
        persistJobState(true);

        let resolved;
        try {
          resolved = await resolveSellerTab(nextJob.tabId, nextJob.origin);
        } catch (err) {
          for (const t of nextJob.tasks) {
            t.status = 'failed';
            t.error = err?.message || String(err);
            t.message = t.error;
            t.finishedAt = Date.now();
          }
          currentJob.running = false;
          currentJob.finishedAt = Date.now();
          recomputeJobSummary();
          persistJobState(true);
          continue;
        }

        await executeTaskQueue(
          resolved.tabId,
          resolved.origin,
          nextJob.periodConfig,
          nextJob.tasks
        );
      }
    } finally {
      queueRunning = false;
      persistJobState(true);
    }
  }

  async function startBatchExport({ tabId, shops, periodConfig, scope = 'all' }) {
    if (!Array.isArray(shops) || shops.length === 0) {
      return { ok: false, error: 'Please select at least one shop to export.' };
    }

    let expandedPeriods;
    try {
      expandedPeriods = expandPeriodConfigs(periodConfig);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }

    let resolved;
    try {
      resolved = await resolveSellerTab(tabId);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }

    const normalizedScope = SCOPE_REPORT_KEYS[scope] ? scope : 'all';
    const reportKeys = SCOPE_REPORT_KEYS[normalizedScope];
    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const tasks = [];

    for (const shop of shops) {
      const sellerId = String(shop.seller || shop.global_seller_id || '').trim();
      const region = String(shop.country || '').trim().toUpperCase();
      const formattedSellerId = shop.formatted_seller_id || `${region}.TTK.${sellerId}`;
      if (!sellerId) continue;

      for (const singlePeriod of expandedPeriods) {
        for (const reportKey of reportKeys) {
          const def = REPORT_DEFS[reportKey];
          tasks.push({
            id: `${formattedSellerId}::${singlePeriod.periodLabel}::${reportKey}`,
            jobId,
            sellerId,
            formattedSellerId,
            sellerName: shop.seller_name || formattedSellerId,
            clientName: shop.client_name || shop.resolved_client || '',
            region,
            periodLabel: singlePeriod.periodLabel,
            periodConfig: singlePeriod,
            reportKey,
            reportLabel: def.shortLabel,
            status: 'queued',
            message: 'Queued',
            totalRows: null,
            elapsedSec: 0,
            error: null,
            startedAt: null,
            finishedAt: null
          });
        }
      }
    }

    if (tasks.length === 0) {
      return { ok: false, error: 'No valid shop tasks created.' };
    }

    const firstShop = shops[0];
    const shopLabel =
      shops.length > 1
        ? `${shops.length} shops`
        : firstShop.client_name || firstShop.resolved_client || firstShop.formatted_seller_id;
    const periodLabel =
      expandedPeriods.length > 1
        ? `${expandedPeriods[0].periodLabel}..${expandedPeriods[expandedPeriods.length - 1].periodLabel}`
        : expandedPeriods[0].periodLabel;

    const job = {
      id: jobId,
      label: `${shopLabel} · ${periodLabel}`,
      tabId: resolved.tabId,
      origin: resolved.origin,
      running: false,
      scope: normalizedScope,
      periodConfig,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      tasks,
      summary: {
        total: tasks.length,
        queued: tasks.length,
        running: 0,
        done: 0,
        empty: 0,
        failed: 0,
        cancelled: 0
      }
    };

    const willQueue = queueRunning || Boolean(currentJob?.running);
    jobQueue.push(job);
    persistJobState(true);

    if (!queueRunning) {
      processJobQueue();
    }

    return {
      ok: true,
      jobId: job.id,
      totalTasks: tasks.length,
      queued: willQueue,
      queueLength: jobQueue.length
    };
  }

  async function retryFailedExport({ tabId }) {
    if (currentJob?.running) {
      return { ok: false, error: 'An export batch is already running.' };
    }

    if (!currentJob) {
      const stored = await chrome.storage.local.get(['ttk_export_job']);
      if (stored?.ttk_export_job) {
        currentJob = stored.ttk_export_job;
      }
    }

    if (!currentJob || !Array.isArray(currentJob.tasks)) {
      return { ok: false, error: 'No previous export job found to retry.' };
    }

    const failedTasks = currentJob.tasks.filter(
      (t) => t.status === 'failed' || t.status === 'cancelled'
    );
    if (failedTasks.length === 0) {
      return { ok: false, error: 'No failed tasks to retry.' };
    }

    let resolved;
    try {
      resolved = await resolveSellerTab(tabId);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }

    for (const t of failedTasks) {
      t.status = 'queued';
      t.message = 'Queued (retry)';
      t.error = null;
      t.elapsedSec = 0;
      t.startedAt = null;
      t.finishedAt = null;
    }

    currentJob.running = true;
    currentJob.finishedAt = null;
    recomputeJobSummary();
    persistJobState(true);

    executeTaskQueue(resolved.tabId, resolved.origin, currentJob.periodConfig, failedTasks);

    return { ok: true, retrying: failedTasks.length };
  }

  function stopExport() {
    jobQueue = [];
    if (activeAbortController) {
      activeAbortController.abort();
    }
    if (currentJob) {
      currentJob.running = false;
      currentJob.finishedAt = Date.now();
      for (const t of currentJob.tasks) {
        if (t.status === 'queued') {
          t.status = 'cancelled';
          t.message = 'Stopped';
        }
      }
      recomputeJobSummary();
      persistJobState(true);
    } else {
      chrome.storage.local.set({ ttk_export_queue: [] });
    }
    return { ok: true };
  }

  function getManagedDownloadFilename(downloadItem) {
    if (!downloadItem) return null;
    if (typeof downloadItem.id === 'number' && managedDownloadFilenameById.has(downloadItem.id)) {
      return managedDownloadFilenameById.get(downloadItem.id);
    }
    if (downloadItem.url && pendingDownloadFilenameByUrl.has(downloadItem.url)) {
      return pendingDownloadFilenameByUrl.get(downloadItem.url);
    }
    return null;
  }

  function handleDownloadChanged(delta) {
    if (!delta || typeof delta.id !== 'number') return;
    const waiter = downloadWaiters.get(delta.id);
    if (!waiter) return;
    if (delta.state?.current === 'complete') {
      waiter.resolve();
    } else if (delta.state?.current === 'interrupted') {
      waiter.reject(new Error(delta.error?.current || 'Download interrupted'));
    }
  }

  function getJobState() {
    return currentJob;
  }

  function clearJobState() {
    jobQueue = [];
    if (activeAbortController) {
      activeAbortController.abort();
    }
    currentJob = null;
    chrome.storage.local.remove(['ttk_export_job', 'ttk_export_queue']);
  }

  function getQueueSummary() {
    return buildQueueSummary();
  }

  globalScope.TTKExportEngine = {
    startBatchExport,
    retryFailedExport,
    stopExport,
    getJobState,
    getQueueSummary,
    clearJobState,
    getManagedDownloadFilename,
    handleDownloadChanged
  };
})(self);
