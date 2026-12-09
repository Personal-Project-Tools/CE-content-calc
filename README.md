# TikTok Shop Content Metrics Toolkit (`CE-content-calc`)

An automated Chrome Extension + Python workflow for collecting TikTok Shop **LIVE** and **Video** reports, calculating core metrics (`revenue`, `product_impression`, `impression`), displaying ready-to-copy results directly in the Extension popup, updating the consolidated multi-sheet Excel report (`data/reports/tiktok_content_metrics.xlsx`), and automatically deleting temporary raw files to save disk space.

---

## End-to-End Workflow Overview

```text
[1. One-Time Setup]
  Install Python deps -> Configure Google Sheets -> Load Extension -> Run scripts\setup.bat
          │
          ▼
[2. Export from TikTok Seller Center]
  Open Seller Center tab(s) -> Pick Daily / Multi-day / Monthly -> Click Export (or + Queue across tabs)
          │
          ▼
[3. Automated Processing (Hands-Free)]
  Download temp .xlsx -> Calculate LIVE & Video metrics -> Map Seller ID via Google Sheets
          │
          ├──► Show 6-column DataFrame table in Popup -> Click "Copy" to paste directly into any Sheet
          ├──► Merge/Upsert into data/reports/tiktok_content_metrics.xlsx (one sheet per Date/Month)
          └──► Automatically delete temporary raw files to keep disk usage minimal
```

---

## Part 1: One-Time Setup (Windows)

### Step 1 — Prerequisites
- **Windows 10 / 11**
- **Google Chrome** or **Microsoft Edge**
- **Python 3.11+** installed on your machine
- A **Google Service Account JSON key** with read access to your Seller Mapping Google Sheet

### Step 2 — Install Python Environment
Open PowerShell in the project root folder (`CE-content-calc`) and run:
```powershell
python -m venv .venv
.\.venv\Scripts\pip.exe install -r requirements.txt
```

### Step 3 — Configure Google Sheets Seller Mapping
1. Copy `config/sheet.example.yaml` to `config/sheet.yaml`.
2. Fill in your spreadsheet details inside `config/sheet.yaml`:
   - `credentials_file`: path to your Service Account key (e.g., `config/service_account.json`)
   - `spreadsheet_id`: your Google Sheet ID
   - `worksheet`: target tab name (e.g., `seller_scope`)
   - `ranges`: column ranges for `seller_full_match`, `seller_used_id`, and `active_status`
   - `filters`: `platform: TTK` and `active_only: true`
3. Place your Google Service Account JSON file inside the `config/` folder matching `credentials_file`.

> Both `config/sheet.yaml` and `config/*service*.json` are ignored by Git and stay local on your machine.

### Step 4 — Load the Extension in Chrome / Edge
1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn ON **Developer mode** (top-right corner).
3. Click **Load unpacked** and select the `extension/` folder inside this repository.
4. *(Optional — Multi-Browser / Multi-Profile)* Repeat Steps 1–3 on every Chrome or Edge profile you use to manage different Seller Center accounts.

### Step 5 — Run the One-Time Setup Script
Run `scripts\setup.bat` once in PowerShell (no Administrator privileges required):
```powershell
.\scripts\setup.bat
```
What this script does automatically:
- Links `extension/config` to `config/` so the Extension can read your Google Sheets mapping and display **Client** names.
- Scans all Chrome & Edge profiles on your computer, detects every unpacked Extension ID, and registers the local Native Messaging Host so the Extension can automatically run calculations, update Excel, and clean up temporary raw files.
- Removes any legacy `Downloads\CE-Reports` junction if upgrading from an older version.

> After running `setup.bat`, click **Reload (🔄)** on the Extension card in `chrome://extensions`.

---

## Part 2: Daily & Monthly Operating Workflow

### 1. Open TikTok Seller Center & Check Seller Info
1. Log in to your **TikTok Shop Seller Center** (or Tokopedia Seller Center for ID) in Chrome/Edge.
2. Click the **TikTok Content Calc** icon in the browser toolbar.
3. Verify the detected **Client** name and **Seller ID** (`REGION.TTK.SELLER_ID`).
   - If you just switched shops on the page, click **Refresh** at the bottom of the popup — no need to reload the webpage.
   - If your account has multiple shops in the same session, a **Shops** checklist appears. Use **Active** (all shops with `active_status = TRUE` in Google Sheets), **Current**, or **All** to select which shops to export.

### 2. Choose Task Mode & Period
- **Single Day (Daily)** *(Default)*:
  - Automatically defaults to **D-1 (yesterday)** every time you open the popup.
  - To export a different single day, pick the date directly.
- **Multi-Day Range (Daily only)**:
  - Check **Multi-day** next to the Target Date label to reveal **From → To** date pickers (up to 31 consecutive days).
  - Each day in the range is automatically queued and exported as its own separate **Single Day** report.
- **Month (Monthly)**:
  - Switch to the **Month (Monthly)** tab. Defaults to **M-1 (previous month)**.

### 3. Start Export (Single Tab, Multi-Tab Queue, or Multi-Browser)
Choose one of the export actions:
- **▶ Export All 4 Reports**: Exports `LIVE Linked`, `LIVE Affiliate`, `Video Linked`, and `Video Affiliate`.
- **Export LIVE**: Exports only LIVE reports (`LIVE Linked` + `LIVE Affiliate`).
- **Export Video**: Exports only Video reports (`Video Linked` + `Video Affiliate`).

**Working across multiple tabs (same browser profile):**
- While a batch is running, the buttons change to **`+ Queue All 4 Reports` / `+ Queue LIVE` / `+ Queue Video`**.
- You can immediately switch to other Seller Center tabs and click **`+ Queue`** on each tab. All queued batches appear under **Queued Batches (+N waiting)** and run sequentially in order without interrupting each other.

**Working across multiple Chrome/Edge profiles simultaneously:**
- You can run exports in multiple browser windows/profiles at the exact same time.
- Each batch downloads into its own isolated temporary folder and uses an OS-level lock when writing to `data/reports/tiktok_content_metrics.xlsx`, so browsers never overwrite or delete each other's files.

### 4. View, Copy & Use Calculated Results
As soon as an export batch finishes, the Extension automatically calculates metrics, updates the Excel report, and deletes the temporary raw files:
- **Popup DataFrame Table (`4. Calculated Metrics`)**:
  - Displays **only** the results of your latest export action (`Seller ID`, `Date`, `Content Type`, `revenue`, `product_impression`, `impression`).
  - Click **📋 Copy** to copy the rows in spreadsheet format, then press `Ctrl + V` directly into any Google Sheet or Excel file.
- **Consolidated Excel Workbook (`data/reports/tiktok_content_metrics.xlsx`)**:
  - Organized with **one worksheet per Date (`YYYY-MM-DD`) or Month (`YYYY-MM`)**.
  - Contains 7 columns: `Clients`, `Seller ID`, `Date`, `Content Type`, `revenue`, `product_impression`, `impression`.
  - **Smart Merge / Upsert**: Existing dates, other sellers, and untouched content types are always preserved. For example, running **Export LIVE** only updates `TikTok Content Live` and never overwrites an existing `TikTok Content Video` row with `0`.

---

## Part 3: Important Notes & Troubleshooting

1. **Keep `tiktok_content_metrics.xlsx` closed while exporting:**
   - If the workbook is open in Microsoft Excel when a batch finishes, Windows locks the file.
   - The Extension will still display your calculated metrics in the popup, show a warning banner, and **keep the temporary raw files safely untouched**.
   - Simply close Excel and click **↻ Calc & Clean** in the popup to save into Excel and clean up the temporary files.

2. **Keep at least one Seller Center tab open per account while running:**
   - The Extension runs API calls through your active Seller Center session. Do not close the Seller Center tab until its queued batch finishes.
   - If a session expires (`401 / 403`), log back into Seller Center and click **↻ Retry Failed**.

3. **Adding a new Chrome/Edge profile later:**
   - Whenever you load the unpacked extension into a new browser profile, re-run `.\scripts\setup.bat` once so that profile's Extension ID is authorized for Native Messaging.

4. **Heavy shops & TikTok server timeouts:**
   - Heavy reports (e.g., 30,000+ videos or large Monthly LIVE Affiliate reports) may take 1–3 minutes for TikTok to generate — the Extension polls automatically for up to 10 minutes.
   - If TikTok returns a backend timeout (`status 3`) on a heavy LIVE export, the Extension automatically retries with a lighter column set while keeping all required metrics (`GMV`, `Product Impressions`, `Views`).

5. **Privacy & Security:**
   - Never share or commit `config/sheet.yaml`, `config/service_account.json`, `config/native_host_manifest.json`, or `data/reports/tiktok_content_metrics.xlsx`. All of these are excluded by `.gitignore`.

---

## Optional: Manual CLI & Verification

If you ever need to manually process pending files in `~/Downloads/CE-Reports` from the terminal:
```powershell
.\.venv\Scripts\python.exe -m ce_content_calc
```

To run the unit test suite:
```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```
