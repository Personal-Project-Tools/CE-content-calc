# TikTok Shop Content Metrics Toolkit (`CE-content-calc`)

An end-to-end Chrome Extension + Python toolkit for collecting TikTok Shop **LIVE** and **Video** performance reports via direct Seller Center APIs, automatically calculating metrics (`revenue`, `product_impression`, `impression`), displaying results directly in the Extension popup, updating the consolidated multi-sheet Excel report (`data/reports/tiktok_content_metrics.xlsx`), and automatically deleting temporary raw files to save disk space.

---

## Key Features

- **Direct API Export (v3.2):** Exports all 4 reports (`LIVE Linked`, `LIVE Affiliate`, `Video Linked`, `Video Affiliate`) directly via Seller Center APIs without opening extra tabs or clicking UI elements.
- **Smart Default & Multi-Day Range:**
  - Always defaults to **D-1** (yesterday) in **Daily** mode and **M-1** (previous month) in **Monthly** mode.
  - Supports **Multi-day** selection (up to 31 consecutive days), automatically expanding into separate single-day jobs.
  - Supports **Multi-shop** batch selection with quick filtering for active shops mapped in Google Sheets (`active_status = TRUE`).
- **One-Click Automated Pipeline:**
  1. Downloads temporary raw `.xlsx` reports into `Downloads/CE-Reports/`.
  2. Automatically calculates LIVE & Video metrics using Google Sheets client mapping (`config/sheet.yaml`).
  3. Displays live results directly inside the Extension popup.
  4. Merges/upserts results into `data/reports/tiktok_content_metrics.xlsx` (preserving all existing date sheets and other sellers).
  5. Deletes temporary raw files automatically once the Excel report is safely saved.

---

## Project Structure

```text
CE-content-calc/
├── config/
│   ├── sheet.example.yaml              # Template for Google Sheets mapping config
│   ├── sheet.yaml                      # Your local config (gitignored)
│   └── service_account.json            # Google Service Account key (gitignored)
├── data/
│   └── reports/
│       └── tiktok_content_metrics.xlsx # Consolidated multi-sheet output workbook (gitignored)
├── extension/                          # Chrome Extension (Manifest V3)
│   ├── manifest.json
│   ├── assets/icons/
│   └── src/
│       ├── background/
│       │   ├── export_engine.js        # Direct API export queue & polling engine
│       │   └── service_worker.js       # Sheets client lookup, download routing & Native Host bridge
│       ├── content/
│       │   ├── injected.js             # Passive Seller ID detection
│       │   └── content.js              # Message bridge to background
│       └── popup/
│           ├── popup.html
│           ├── popup.css
│           └── popup.js
├── scripts/
│   ├── setup.bat                       # One-time Windows setup (config link + Native Host registration)
│   ├── native_host.bat                 # Windows launcher for Chrome Native Messaging
│   └── native_host.py                  # Native Messaging entrypoint
├── src/ce_content_calc/                # Core Python calculation & workbook package
├── tests/                              # Unit tests
├── pyproject.toml
└── requirements.txt
```

---

## One-Time Setup (Windows)

### 1. Install Python Dependencies
```powershell
python -m venv .venv
.\.venv\Scripts\pip.exe install -r requirements.txt
```

### 2. Configure Google Sheets Mapping
1. Copy `config/sheet.example.yaml` to `config/sheet.yaml` and fill in your `spreadsheet_id`, `worksheet`, column ranges, and `credentials_file` path.
2. Place your Google Service Account JSON key inside `config/` (for example, `config/service_account.json`).

### 3. Load the Chrome Extension
1. Open `chrome://extensions` in Chrome and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder inside this repository.

### 4. Run One-Time Setup Script
Run `scripts/setup.bat` once (no Administrator privileges required):
```powershell
.\scripts\setup.bat
```
This script:
- Links `extension/config` to `config/` so the Extension can display client names.
- Auto-detects your unpacked Chrome Extension ID and registers the Native Messaging Host so the Extension can automatically calculate metrics, update `data/reports/tiktok_content_metrics.xlsx`, and delete temporary raw files.

---

## Daily Usage

1. Open any logged-in **TikTok Shop Seller Center** tab.
2. Click the **TikTok Content Calc** Extension icon:
   - Verify the detected **Client** and **Seller ID** (click **Refresh** if you switched shops).
   - **Target Date** is automatically set to **D-1**. Toggle **Multi-day** to export a consecutive date range as separate single-day jobs, or switch to **Month (Monthly)** for monthly reports.
   - If your account has multiple shops, select the shops you want (or click **Active** to select all active shops from Google Sheets).
3. Click **Export All 4 Reports** (or **Export LIVE** / **Export Video**).
4. Watch live progress in **Export Progress**. Once finished, the Extension automatically:
   - Displays the calculated **LIVE & Video** metrics (`GMV`, `Prod Imp`, `Imp`) in **Calculated Metrics**.
   - Merges the results into `data/reports/tiktok_content_metrics.xlsx`.
   - Deletes temporary raw `.xlsx` files to free disk space.

> **Tip:** If `tiktok_content_metrics.xlsx` is currently open in Excel, the Extension will keep the temporary raw files safe and display a warning. Simply close Excel and click **↻ Calc & Clean** in the popup.

---

## Optional Manual CLI & Tests

To manually calculate and clean any pending temporary raw files from the terminal:
```powershell
.\.venv\Scripts\python.exe -m ce_content_calc
```

To run unit tests:
```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```
