/**
 * Popup Script for TikTok Shop Calculator & Seller ID Extension (v3.0.0)
 * Supports multi-shop batch selection, direct API export engine, live progress,
 * stop control, and retry failed reports.
 */

// --- Accessible Copy Button ---
const timers = new WeakMap();
let lastReportMessage = '';

function legacyCopy(text) {
  const field = Object.assign(document.createElement('textarea'), { value: text });
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } finally {
    field.remove();
  }
}

async function copy(button, target) {
  if (!target) return;
  const text = target.matches('input, textarea') ? target.value : target.innerText.trim();
  if (!text) return;

  try {
    await navigator.clipboard.writeText(text);
    report(button, true);
  } catch {
    report(button, legacyCopy(text));
  }
}

function report(button, ok) {
  const tip = button.nextElementSibling;
  if (!tip) return;

  clearTimeout(timers.get(button));
  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');

  let message = ok ? 'Copied!' : 'Copy failed';
  if (message === lastReportMessage) message += '\u00A0';
  lastReportMessage = message;

  tip.textContent = '';
  void button.offsetWidth;

  button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
  requestAnimationFrame(() => {
    tip.textContent = message;
  });

  timers.set(
    button,
    setTimeout(() => {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      tip.textContent = '';
    }, 2000)
  );
}

document.addEventListener(
  'command',
  (event) => {
    if (event.command && event.command.startsWith('--copy')) {
      copy(event.source, event.target);
    }
  },
  true
);

if (!('CommandEvent' in window)) {
  document.addEventListener('click', (event) => {
    const button = event.target.closest('button[command^="--copy"]');
    if (!button) return;
    const target = document.getElementById(button.getAttribute('commandfor'));
    if (target) copy(button, target);
  });
}

// --- Extension Popup State & Logic ---

document.addEventListener('DOMContentLoaded', () => {
  const EXPECTED_BG_VERSION = '3.3.1';

  const statusBadge = document.getElementById('connection-status');
  const statusText = document.getElementById('status-text');
  const emptyState = document.getElementById('empty-state');
  const sellerSection = document.getElementById('seller-section');

  const shopClient = document.getElementById('shop-client');
  const formattedSellerId = document.getElementById('formatted-seller-id');
  const regionParamBadge = document.getElementById('region-param-badge');

  const multiShopPanel = document.getElementById('multi-shop-panel');
  const shopSelectionCount = document.getElementById('shop-selection-count');
  const shopListEl = document.getElementById('shop-list');
  const btnSelectActive = document.getElementById('btn-select-active');
  const btnSelectCurrent = document.getElementById('btn-select-current');
  const btnSelectAll = document.getElementById('btn-select-all');

  const modeBtnDay = document.getElementById('mode-btn-day');
  const modeBtnMonth = document.getElementById('mode-btn-month');
  const fieldDayWrapper = document.getElementById('field-day-wrapper');
  const fieldMonthWrapper = document.getElementById('field-month-wrapper');
  const dayRangeLabel = document.getElementById('day-range-label');
  const toggleMultiDay = document.getElementById('toggle-multi-day');
  const dateInputsRow = document.getElementById('date-inputs-row');
  const labelFromDate = document.getElementById('label-from-date');
  const fieldEndDateWrapper = document.getElementById('field-end-date-wrapper');
  const inputSingleDate = document.getElementById('input-single-date');
  const inputEndDate = document.getElementById('input-end-date');
  const inputTargetMonth = document.getElementById('input-target-month');

  const btnExportAll = document.getElementById('btn-export-all');
  const btnExportLive = document.getElementById('btn-export-live');
  const btnExportVideo = document.getElementById('btn-export-video');
  const jobControlRow = document.getElementById('job-control-row');
  const btnStopExport = document.getElementById('btn-stop-export');
  const btnRetryFailed = document.getElementById('btn-retry-failed');
  const workflowLogBox = document.getElementById('workflow-log-box');

  const progressCard = document.getElementById('progress-card');
  const progressSummary = document.getElementById('progress-summary');
  const progressBarFill = document.getElementById('progress-bar-fill');
  const progressList = document.getElementById('progress-list');
  const queueListBox = document.getElementById('queue-list-box');

  const btnCalcNow = document.getElementById('btn-calc-now');
  const btnCopyRows = document.getElementById('btn-copy-rows');
  const calcStatusBanner = document.getElementById('calc-status-banner');
  const calcResultsList = document.getElementById('calc-results-list');
  const calcMetaNote = document.getElementById('calc-meta-note');

  let latestCalcRows = [];

  const btnRefresh = document.getElementById('btn-refresh');
  const btnClear = document.getElementById('btn-clear');
  const btnOpenSeller = document.getElementById('btn-open-seller');

  let currentPayload = null;
  let sheetClientMap = {};
  let selectedShopIds = new Set();
  let currentPeriodMode = 'day';
  let currentJob = null;
  let currentQueue = [];

  function renderLog(text, type = 'info') {
    if (!workflowLogBox) return;
    if (!text) {
      workflowLogBox.classList.add('hidden');
      workflowLogBox.classList.remove('log-error', 'log-success');
      return;
    }
    workflowLogBox.classList.remove('hidden');
    workflowLogBox.classList.toggle('log-error', type === 'error');
    workflowLogBox.classList.toggle('log-success', type === 'success');
    workflowLogBox.textContent = text;
  }

  function getDefaultYesterdayStr() {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function getDefaultPreviousMonthStr() {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  function getDayRangeInfo() {
    const isMulti = currentPeriodMode === 'day' && Boolean(toggleMultiDay?.checked);
    const startStr = inputSingleDate?.value || getDefaultYesterdayStr();
    const endStr = isMulti ? inputEndDate?.value || startStr : startStr;

    if (!isMulti) {
      return { isMulti: false, days: 1, valid: true, startStr, endStr: startStr };
    }
    if (endStr < startStr) {
      return { isMulti: true, days: 0, valid: false, error: 'End date must be >= Start date', startStr, endStr };
    }
    const [sy, sm, sd] = startStr.split('-').map(Number);
    const [ey, em, ed] = endStr.split('-').map(Number);
    const diffDays =
      Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86400000) + 1;
    if (diffDays > 31) {
      return { isMulti: true, days: diffDays, valid: false, error: 'Max 31 days per batch', startStr, endStr };
    }
    return { isMulti: true, days: diffDays, valid: true, startStr, endStr };
  }

  function applyMultiDayUI() {
    const isMulti = Boolean(toggleMultiDay?.checked);
    dateInputsRow?.classList.toggle('is-multi', isMulti);
    labelFromDate?.classList.toggle('hidden', !isMulti);
    fieldEndDateWrapper?.classList.toggle('hidden', !isMulti);

    if (isMulti && inputEndDate && inputSingleDate && !inputEndDate.value) {
      inputEndDate.value = inputSingleDate.value || getDefaultYesterdayStr();
    }

    const info = getDayRangeInfo();
    if (dayRangeLabel) {
      dayRangeLabel.classList.toggle('is-warning', !info.valid);
      if (!isMulti) {
        const isD1 = info.startStr === getDefaultYesterdayStr();
        dayRangeLabel.textContent = isD1 ? 'Target Date (D-1)' : 'Target Date (Daily)';
      } else if (!info.valid) {
        dayRangeLabel.textContent = info.error;
      } else {
        dayRangeLabel.textContent = `Target Range (${info.days} single-day ${info.days > 1 ? 'jobs' : 'job'})`;
      }
    }
    updateExportButtonLabels();
  }

  function getPeriodConfigFromInputs() {
    const isMulti = currentPeriodMode === 'day' && Boolean(toggleMultiDay?.checked);
    const startDate = inputSingleDate?.value || getDefaultYesterdayStr();
    return {
      mode: currentPeriodMode,
      date: startDate,
      multiDay: isMulti,
      endDate: isMulti ? inputEndDate?.value || startDate : startDate,
      month: inputTargetMonth?.value || getDefaultPreviousMonthStr()
    };
  }

  function applyModeUI(mode) {
    currentPeriodMode = mode === 'month' ? 'month' : 'day';
    const isDay = currentPeriodMode === 'day';
    modeBtnDay?.classList.toggle('active', isDay);
    modeBtnDay?.setAttribute('aria-selected', String(isDay));
    modeBtnMonth?.classList.toggle('active', !isDay);
    modeBtnMonth?.setAttribute('aria-selected', String(!isDay));
    fieldDayWrapper?.classList.toggle('hidden', !isDay);
    fieldMonthWrapper?.classList.toggle('hidden', isDay);
    updateExportButtonLabels();
  }

  function savePeriodConfig() {
    chrome.storage.local.set({ ttk_period_config: getPeriodConfigFromInputs() });
  }

  function loadStoredPeriodConfig() {
    const defDate = getDefaultYesterdayStr(); // Always default to D-1 on popup open
    const defMonth = getDefaultPreviousMonthStr(); // Always default to M-1 on popup open
    if (inputSingleDate) inputSingleDate.value = defDate;
    if (inputEndDate) inputEndDate.value = defDate;
    if (toggleMultiDay) toggleMultiDay.checked = false;
    if (inputTargetMonth) inputTargetMonth.value = defMonth;
    applyMultiDayUI();

    chrome.storage.local.get(['ttk_period_config'], (res) => {
      const mode = res.ttk_period_config?.mode === 'month' ? 'month' : 'day';
      applyModeUI(mode);
      chrome.storage.local.set({
        ttk_period_config: { mode, date: defDate, multiDay: false, endDate: defDate, month: defMonth }
      });
    });
  }

  function isSupportedSellerUrl(rawUrl) {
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

  function setClientDisplay(label, isUnmapped = false) {
    if (!shopClient) return;
    shopClient.textContent = label || 'Unmapped';
    shopClient.classList.toggle('is-unmapped', Boolean(isUnmapped));
  }

  function getSelectedShops() {
    if (!currentPayload?.shops?.length) return [];
    if (currentPayload.shops.length === 1) {
      return [currentPayload.shops[0]];
    }
    const chosen = currentPayload.shops.filter((s) => selectedShopIds.has(s.formatted_seller_id));
    if (chosen.length > 0) return chosen;
    return [currentPayload.active_shop || currentPayload.shops[0]];
  }

  function updateExportButtonLabels() {
    const isRunning = Boolean(currentJob?.running);
    const shopCount = getSelectedShops().length;
    const rangeInfo = getDayRangeInfo();
    const dayCount = currentPeriodMode === 'day' ? rangeInfo.days : 1;
    const isInvalidRange = currentPeriodMode === 'day' && !rangeInfo.valid;

    const parts = [];
    if (shopCount > 1) parts.push(`${shopCount} shops`);
    if (dayCount > 1) parts.push(`${dayCount} days`);
    const suffix = parts.length > 0 ? ` (${parts.join(' × ')})` : '';

    // Never block exporting from another tab while a job is running — allow stacking onto the FIFO queue!
    if (btnExportAll) {
      btnExportAll.disabled = isInvalidRange;
      btnExportAll.textContent = isRunning
        ? `+ Queue All 4 Reports${suffix}`
        : `▶ Export All 4 Reports${suffix}`;
    }
    if (btnExportLive) {
      btnExportLive.disabled = isInvalidRange;
      btnExportLive.textContent = isRunning ? `+ Queue LIVE${suffix}` : `Export LIVE${suffix}`;
    }
    if (btnExportVideo) {
      btnExportVideo.disabled = isInvalidRange;
      btnExportVideo.textContent = isRunning ? `+ Queue Video${suffix}` : `Export Video${suffix}`;
    }
  }

  function renderQueueBox(queue) {
    currentQueue = Array.isArray(queue) ? queue : [];
    if (!queueListBox) return;
    if (currentQueue.length === 0) {
      queueListBox.classList.add('hidden');
      queueListBox.textContent = '';
      return;
    }
    queueListBox.classList.remove('hidden');
    queueListBox.textContent = '';

    const title = document.createElement('div');
    title.className = 'queue-list-title';
    title.textContent = `Queued Batches (+${currentQueue.length} waiting)`;
    queueListBox.append(title);

    currentQueue.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'queue-list-item';
      row.textContent = `#${idx + 1} ${item.label || item.id} (${item.totalTasks || 0} tasks)`;
      queueListBox.append(row);
    });
  }

  function renderMultiShopList() {
    const shops = currentPayload?.shops || [];
    if (shops.length <= 1) {
      multiShopPanel?.classList.add('hidden');
      updateExportButtonLabels();
      return;
    }

    multiShopPanel?.classList.remove('hidden');
    if (shopSelectionCount) {
      shopSelectionCount.textContent = `Shops (${selectedShopIds.size}/${shops.length} selected)`;
    }

    if (!shopListEl) return;
    shopListEl.textContent = '';

    for (const shop of shops) {
      const fid = shop.formatted_seller_id;
      const mappedClient = sheetClientMap[String(fid || '').toUpperCase()] || shop.resolved_client || '';
      const isMapped = Boolean(mappedClient && mappedClient !== 'Unmapped');

      const label = document.createElement('label');
      label.className = 'shop-item';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selectedShopIds.has(fid);
      cb.addEventListener('change', () => {
        if (cb.checked) selectedShopIds.add(fid);
        else selectedShopIds.delete(fid);
        if (shopSelectionCount) {
          shopSelectionCount.textContent = `Shops (${selectedShopIds.size}/${shops.length} selected)`;
        }
        updateExportButtonLabels();
      });

      const info = document.createElement('div');
      info.className = 'shop-item-info';

      const nameEl = document.createElement('span');
      nameEl.className = 'shop-item-name';
      nameEl.textContent = isMapped ? mappedClient : shop.seller_name || fid;

      const idEl = document.createElement('span');
      idEl.className = 'shop-item-id';
      idEl.textContent = fid;

      info.append(nameEl, idEl);
      label.append(cb, info);

      if (isMapped) {
        const badge = document.createElement('span');
        badge.className = 'badge-active';
        badge.textContent = 'Active';
        label.append(badge);
      }

      shopListEl.append(label);
    }

    updateExportButtonLabels();
  }

  function renderJobProgress(job) {
    currentJob = job || null;
    updateExportButtonLabels();

    if (!job || !Array.isArray(job.tasks) || job.tasks.length === 0) {
      progressCard?.classList.add('hidden');
      jobControlRow?.classList.add('hidden');
      btnStopExport?.classList.add('hidden');
      btnRetryFailed?.classList.add('hidden');
      return;
    }

    const s = job.summary || {
      total: job.tasks.length,
      done: 0,
      empty: 0,
      failed: 0,
      cancelled: 0,
      running: 0,
      queued: 0
    };
    const finishedCount = s.done + s.empty + s.failed + s.cancelled;
    const pct = s.total > 0 ? Math.round((finishedCount / s.total) * 100) : 0;

    // Control buttons (Stop / Retry Failed)
    const retryableCount = s.failed + s.cancelled;
    const showStop = Boolean(job.running);
    const showRetry = !job.running && retryableCount > 0;

    btnStopExport?.classList.toggle('hidden', !showStop);
    btnRetryFailed?.classList.toggle('hidden', !showRetry);
    if (btnRetryFailed && showRetry) {
      btnRetryFailed.textContent = `↻ Retry Failed (${retryableCount})`;
    }
    jobControlRow?.classList.toggle('hidden', !showStop && !showRetry);

    // Progress card
    progressCard?.classList.remove('hidden');
    if (progressBarFill) {
      progressBarFill.style.width = `${pct}%`;
    }
    if (progressSummary) {
      const parts = [`${s.done} done`];
      if (s.empty > 0) parts.push(`${s.empty} empty`);
      if (s.failed > 0) parts.push(`${s.failed} failed`);
      if (job.running) parts.unshift(`${finishedCount}/${s.total}`);
      progressSummary.textContent = parts.join(' · ');
    }

    if (!progressList) return;
    progressList.textContent = '';

    // Group tasks by formattedSellerId + periodLabel (supports multi-day jobs clearly)
    const groups = new Map();
    const distinctPeriods = new Set(job.tasks.map((t) => t.periodLabel).filter(Boolean));
    const showPeriodInHeader = distinctPeriods.size > 1;

    for (const task of job.tasks) {
      const groupKey = `${task.formattedSellerId}::${task.periodLabel || ''}`;
      let arr = groups.get(groupKey);
      if (!arr) {
        arr = [];
        groups.set(groupKey, arr);
      }
      arr.push(task);
    }

    for (const tasks of groups.values()) {
      const groupEl = document.createElement('div');
      groupEl.className = 'progress-shop-group';

      const first = tasks[0];
      const fid = first.formattedSellerId;
      const mappedClient =
        sheetClientMap[String(fid || '').toUpperCase()] || first.clientName || first.sellerName;

      const header = document.createElement('div');
      header.className = 'progress-shop-title';
      const titleLeft = document.createElement('span');
      titleLeft.textContent =
        showPeriodInHeader && first.periodLabel
          ? `${mappedClient || fid} · ${first.periodLabel}`
          : mappedClient || fid;
      const titleRight = document.createElement('span');
      titleRight.className = 'progress-shop-id';
      titleRight.textContent = fid;
      header.append(titleLeft, titleRight);
      groupEl.append(header);

      for (const task of tasks) {
        const row = document.createElement('div');
        row.className = 'progress-task-row';

        const lbl = document.createElement('span');
        lbl.className = 'progress-task-label';
        lbl.textContent = task.reportLabel || task.reportKey;

        const pill = document.createElement('span');
        let pillClass = 'pill-queued';
        if (task.status === 'done') pillClass = 'pill-done';
        else if (task.status === 'empty') pillClass = 'pill-empty';
        else if (task.status === 'failed' || task.status === 'cancelled') pillClass = 'pill-failed';
        else if (task.status !== 'queued') pillClass = 'pill-active';

        pill.className = `task-pill ${pillClass}`;
        pill.textContent = task.message || task.status;
        if (task.error) pill.title = task.error;

        row.append(lbl, pill);
        groupEl.append(row);
      }

      progressList.append(groupEl);
    }
  }

  function fetchSheetClientMap(forceRefresh = false) {
    chrome.runtime.sendMessage(
      { action: 'GET_SHEET_CLIENT_MAP', forceRefresh },
      (res) => {
        void chrome.runtime.lastError;
        if (res?.ok && res.map) {
          sheetClientMap = res.map;
          if (currentPayload) {
            const activeShop = currentPayload.active_shop || currentPayload.shops[0];
            const matched = sheetClientMap[String(activeShop?.formatted_seller_id || '').toUpperCase()];
            setClientDisplay(matched || 'Unmapped', !matched);
            renderMultiShopList();
            if (currentJob) renderJobProgress(currentJob);
          }
        }
      }
    );
  }

  function renderShopData(payload, forceRefreshClient = false) {
    currentPayload = payload;
    const activeShop = payload.active_shop || payload.shops[0];
    emptyState.classList.add('hidden');
    sellerSection.classList.remove('hidden');

    const country = activeShop.country || '--';
    formattedSellerId.textContent = activeShop.formatted_seller_id;
    if (regionParamBadge) {
      regionParamBadge.textContent = `?shop_region=${country}`;
    }

    // Default selection: current active shop (preserve user selections if still valid)
    const validIds = new Set(payload.shops.map((s) => s.formatted_seller_id));
    selectedShopIds = new Set([...selectedShopIds].filter((id) => validIds.has(id)));
    if (selectedShopIds.size === 0 && activeShop.formatted_seller_id) {
      selectedShopIds.add(activeShop.formatted_seller_id);
    }

    const cachedClient =
      sheetClientMap[String(activeShop.formatted_seller_id || '').toUpperCase()] ||
      activeShop.resolved_client;
    if (!forceRefreshClient && cachedClient) {
      setClientDisplay(cachedClient, cachedClient === 'Unmapped');
    } else {
      setClientDisplay('Loading...', false);
    }

    renderMultiShopList();
    fetchSheetClientMap(forceRefreshClient);
  }

  function showEmptyState() {
    currentPayload = null;
    sellerSection.classList.add('hidden');
    emptyState.classList.remove('hidden');
  }

  function loadStoredData(forceRefreshClient = false) {
    chrome.storage.local.get(['ttk_seller_payload'], (result) => {
      const payload = result.ttk_seller_payload;
      if (payload && payload.shops && payload.shops.length > 0) {
        renderShopData(payload, forceRefreshClient);
      } else {
        showEmptyState();
      }
    });
  }

  function loadJobState() {
    chrome.runtime.sendMessage({ action: 'GET_EXPORT_JOB' }, (res) => {
      void chrome.runtime.lastError;
      if (res?.ok) {
        renderJobProgress(res.job);
        renderQueueBox(res.queue || []);
      }
    });
  }

  function requestLiveTabSellerRefresh(tabId, forceNetwork = false, onDone = null) {
    if (!tabId) {
      loadStoredData(forceNetwork);
      if (onDone) onDone();
      return;
    }
    chrome.runtime.sendMessage(
      { action: 'FORCE_REFRESH_TAB_SELLER', tabId, forceNetwork },
      (res) => {
        void chrome.runtime.lastError;
        if (res?.ok && res.payload) {
          renderShopData(res.payload, forceNetwork);
        } else {
          loadStoredData(forceNetwork);
        }
        if (onDone) onDone();
      }
    );
  }

  function startApiExport(scope) {
    const shops = getSelectedShops();
    if (shops.length === 0) {
      renderLog('Please select at least one shop to export.', 'error');
      return;
    }

    savePeriodConfig();
    const periodConfig = getPeriodConfigFromInputs();
    renderLog('');

    const enrichedShops = shops.map((s) => ({
      ...s,
      client_name: sheetClientMap[String(s.formatted_seller_id || '').toUpperCase()] || s.resolved_client || ''
    }));

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const activeTab = tabs[0];
      chrome.runtime.sendMessage(
        {
          action: 'START_API_EXPORT',
          tabId: activeTab?.id || null,
          shops: enrichedShops,
          periodConfig,
          scope
        },
        (res) => {
          const lastErr = chrome.runtime.lastError;
          if (lastErr || !res || !res.ok) {
            renderLog(lastErr?.message || res?.error || 'Failed to start export.', 'error');
          } else if (res.queued) {
            renderLog(`✓ Added to queue (#${res.queueLength} waiting).`, 'success');
          }
        }
      );
    });
  }

  // Event listeners
  modeBtnDay?.addEventListener('click', () => {
    applyModeUI('day');
    savePeriodConfig();
  });
  modeBtnMonth?.addEventListener('click', () => {
    applyModeUI('month');
    savePeriodConfig();
  });
  inputSingleDate?.addEventListener('change', () => {
    if (toggleMultiDay?.checked && inputEndDate && inputEndDate.value < inputSingleDate.value) {
      inputEndDate.value = inputSingleDate.value;
    }
    applyMultiDayUI();
    savePeriodConfig();
  });
  inputEndDate?.addEventListener('change', () => {
    applyMultiDayUI();
    savePeriodConfig();
  });
  toggleMultiDay?.addEventListener('change', () => {
    if (toggleMultiDay.checked && inputEndDate && inputSingleDate) {
      inputEndDate.value = inputSingleDate.value || getDefaultYesterdayStr();
    }
    applyMultiDayUI();
    savePeriodConfig();
  });
  inputTargetMonth?.addEventListener('change', savePeriodConfig);

  btnSelectActive?.addEventListener('click', () => {
    const shops = currentPayload?.shops || [];
    const activeIds = shops
      .filter((s) => Boolean(sheetClientMap[String(s.formatted_seller_id || '').toUpperCase()]))
      .map((s) => s.formatted_seller_id);
    if (activeIds.length > 0) {
      selectedShopIds = new Set(activeIds);
    } else if (currentPayload?.active_shop?.formatted_seller_id) {
      selectedShopIds = new Set([currentPayload.active_shop.formatted_seller_id]);
    }
    renderMultiShopList();
  });

  btnSelectCurrent?.addEventListener('click', () => {
    const cur = currentPayload?.active_shop?.formatted_seller_id;
    if (cur) selectedShopIds = new Set([cur]);
    renderMultiShopList();
  });

  btnSelectAll?.addEventListener('click', () => {
    selectedShopIds = new Set((currentPayload?.shops || []).map((s) => s.formatted_seller_id));
    renderMultiShopList();
  });

  btnExportAll?.addEventListener('click', () => startApiExport('all'));
  btnExportLive?.addEventListener('click', () => startApiExport('live'));
  btnExportVideo?.addEventListener('click', () => startApiExport('video'));

  btnStopExport?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'STOP_API_EXPORT' }, () => {
      void chrome.runtime.lastError;
    });
  });

  btnRetryFailed?.addEventListener('click', () => {
    renderLog('');
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      chrome.runtime.sendMessage(
        { action: 'RETRY_FAILED_EXPORT', tabId: tabs[0]?.id || null },
        (res) => {
          const lastErr = chrome.runtime.lastError;
          if (lastErr || !res || !res.ok) {
            renderLog(lastErr?.message || res?.error || 'Retry failed.', 'error');
          }
        }
      );
    });
  });

  btnRefresh?.addEventListener('click', () => {
    btnRefresh.disabled = true;
    if (shopClient && !sellerSection.classList.contains('hidden')) {
      setClientDisplay('Refreshing...', false);
    }
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const activeTab = tabs[0];
      if (isSupportedSellerUrl(activeTab?.url) && activeTab?.id) {
        statusBadge.className = 'status-badge status-connected';
        statusText.textContent = 'Seller Center Tab';
        requestLiveTabSellerRefresh(activeTab.id, true, () => {
          btnRefresh.disabled = false;
        });
      } else {
        loadStoredData(true);
        btnRefresh.disabled = false;
      }
    });
  });

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatRevenue(val) {
    const n = Number(val) || 0;
    return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatInt(val) {
    return (Math.round(Number(val) || 0)).toLocaleString();
  }

  const CALC_COLUMNS = [
    'Seller ID',
    'Date',
    'Content Type',
    'revenue',
    'product_impression',
    'impression'
  ];

  function sanitizeTsvCell(val) {
    return String(val ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  }

  function buildCalcTsv(rows) {
    const lines = [];
    for (const r of rows) {
      lines.push(
        [
          sanitizeTsvCell(r.seller_id),
          sanitizeTsvCell(r.date),
          sanitizeTsvCell(r.content_type),
          (Number(r.revenue) || 0).toFixed(2),
          String(Math.round(Number(r.product_impression) || 0)),
          String(Math.round(Number(r.impression) || 0))
        ].join('\t')
      );
    }
    return lines.join('\n');
  }

  async function copyCalcTsv(button) {
    if (!latestCalcRows.length) return;
    const tsv = buildCalcTsv(latestCalcRows);
    let ok = false;
    try {
      await navigator.clipboard.writeText(tsv);
      ok = true;
    } catch {
      ok = legacyCopy(tsv);
    }
    if (!button) return;
    const origText = button.dataset.origText || button.textContent;
    button.dataset.origText = origText;
    button.textContent = ok ? '✓ Copied!' : 'Copy failed';
    button.classList.toggle('is-copied', ok);
    clearTimeout(timers.get(button));
    timers.set(
      button,
      setTimeout(() => {
        button.textContent = origText;
        button.classList.remove('is-copied');
      }, 1800)
    );
  }

  function renderCalcState(state) {
    if (!calcStatusBanner || !calcResultsList || !calcMetaNote) return;

    if (!state) {
      latestCalcRows = [];
      calcStatusBanner.classList.add('hidden');
      calcResultsList.classList.add('hidden');
      calcMetaNote.classList.add('hidden');
      btnCopyRows?.classList.add('hidden');
      if (btnCalcNow) btnCalcNow.disabled = false;
      return;
    }

    const isRunning = state.status === 'running';
    if (btnCalcNow) btnCalcNow.disabled = isRunning;

    // Status banner
    calcStatusBanner.classList.remove('hidden', 'is-done', 'is-warning', 'is-error');
    if (isRunning) {
      calcStatusBanner.textContent = `⏳ ${state.message || 'Calculating & updating Excel...'}`;
    } else if (state.status === 'done') {
      calcStatusBanner.classList.add('is-done');
      if (state.empty) {
        calcStatusBanner.textContent = `ℹ️ ${state.message || 'No raw files pending calculation.'}`;
      } else {
        const cleanedInfo =
          state.deletedFiles > 0
            ? ` · Cleaned ${state.deletedFiles} raw (${formatBytes(state.freedBytes)})`
            : '';
        calcStatusBanner.textContent = `✓ Saved to Excel${cleanedInfo}`;
      }
    } else if (state.status === 'locked') {
      calcStatusBanner.classList.add('is-warning');
      calcStatusBanner.textContent = `⚠️ ${state.error}`;
    } else {
      calcStatusBanner.classList.add('is-error');
      calcStatusBanner.textContent = `❌ ${state.error || 'Calculation error'}`;
    }

    // Flatten rows in exact Excel column order (sorted by date)
    const resultsMap = state.newResults || {};
    const dates = Object.keys(resultsMap).sort();
    const flatRows = [];
    for (const dateStr of dates) {
      for (const r of resultsMap[dateStr] || []) {
        flatRows.push(r);
      }
    }
    latestCalcRows = flatRows;

    const hasRows = flatRows.length > 0;
    btnCopyRows?.classList.toggle('hidden', !hasRows);

    if (!hasRows) {
      calcResultsList.classList.add('hidden');
      calcResultsList.textContent = '';
    } else {
      calcResultsList.classList.remove('hidden');
      calcResultsList.textContent = '';

      const table = document.createElement('table');
      table.className = 'calc-df-table';

      const thead = document.createElement('thead');
      const hdrRow = document.createElement('tr');
      CALC_COLUMNS.forEach((col, idx) => {
        const th = document.createElement('th');
        th.textContent = col;
        if (idx >= 3) th.className = 'num';
        hdrRow.append(th);
      });
      thead.append(hdrRow);
      table.append(thead);

      const tbody = document.createElement('tbody');
      for (const r of flatRows) {
        const tr = document.createElement('tr');
        const cells = [
          { val: r.seller_id || '', cls: 'mono' },
          { val: r.date || '', cls: 'mono' },
          { val: r.content_type || '', cls: '' },
          { val: formatRevenue(r.revenue), cls: 'num' },
          { val: formatInt(r.product_impression), cls: 'num' },
          { val: formatInt(r.impression), cls: 'num' }
        ];
        for (const c of cells) {
          const td = document.createElement('td');
          td.textContent = c.val;
          if (c.cls) td.className = c.cls;
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      calcResultsList.append(table);
    }

    if (state.status === 'done' && !state.empty && state.outputFile) {
      calcMetaNote.classList.remove('hidden');
      calcMetaNote.textContent = `Excel: tiktok_content_metrics.xlsx (${state.totalSheets || 1} sheet${(state.totalSheets || 1) > 1 ? 's' : ''}) · ${flatRows.length} row${flatRows.length > 1 ? 's' : ''}`;
      calcMetaNote.title = state.outputFile;
    } else {
      calcMetaNote.classList.add('hidden');
    }
  }

  function loadCalcState() {
    chrome.storage.local.get(['ttk_calc_state'], (res) => {
      renderCalcState(res.ttk_calc_state || null);
    });
  }

  btnCopyRows?.addEventListener('click', () => copyCalcTsv(btnCopyRows));

  btnCalcNow?.addEventListener('click', () => {
    btnCalcNow.disabled = true;
    chrome.runtime.sendMessage({ action: 'RUN_CALCULATE_AND_CLEANUP', deleteRaw: true }, () => {
      void chrome.runtime.lastError;
    });
  });

  btnClear?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'CLEAR_SELLER_DATA' }, () => {
      void chrome.runtime.lastError;
      renderJobProgress(null);
      renderCalcState(null);
      renderLog('');
      showEmptyState();
    });
  });

  btnOpenSeller?.addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://seller.tiktok.com' });
  });

  // Verify background worker version
  chrome.runtime.sendMessage({ action: 'CHECK_BACKGROUND_READY' }, (res) => {
    if (chrome.runtime.lastError || !res || !res.ok) {
      renderLog('⚠️ Please click Reload (🔄) on chrome://extensions.', 'error');
      return;
    }
    if (res.version !== EXPECTED_BG_VERSION) {
      if (localStorage.getItem('ttk_bg_reload_v') !== EXPECTED_BG_VERSION) {
        localStorage.setItem('ttk_bg_reload_v', EXPECTED_BG_VERSION);
        chrome.runtime.reload();
        return;
      }
      renderLog('⚠️ Background worker outdated. Please Reload on chrome://extensions.', 'error');
    }
  });

  // Initial load
  loadStoredPeriodConfig();
  loadJobState();
  loadCalcState();

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const activeTab = tabs[0];
    if (isSupportedSellerUrl(activeTab?.url) && activeTab?.id) {
      statusBadge.className = 'status-badge status-connected';
      statusText.textContent = 'Seller Center Tab';
      loadStoredData(false);
      requestLiveTabSellerRefresh(activeTab.id, false);
    } else {
      statusBadge.className = 'status-badge status-inactive';
      statusText.textContent = 'Not on TikTok';
      loadStoredData(false);
    }
  });

  // Real-time updates from background engine
  chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace !== 'local') return;
    if (changes.ttk_seller_payload) {
      loadStoredData(false);
    }
    if (changes.ttk_export_job) {
      renderJobProgress(changes.ttk_export_job.newValue || null);
    }
    if (changes.ttk_export_queue) {
      renderQueueBox(changes.ttk_export_queue.newValue || []);
    }
    if (changes.ttk_calc_state) {
      renderCalcState(changes.ttk_calc_state.newValue || null);
    }
  });
});
