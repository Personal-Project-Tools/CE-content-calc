"""Tests for workbook round-trip reading, merging, and automated calculate-and-cleanup pipeline."""

from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

_SRC_DIR = Path(__file__).resolve().parents[1] / "src"
if str(_SRC_DIR) not in sys.path:
    sys.path.insert(0, str(_SRC_DIR))

import zipfile
from xml.sax.saxutils import escape as xml_escape

from ce_content_calc.calculator import merge_results_by_date
from ce_content_calc.native_host import run_calculate_and_cleanup
from ce_content_calc.xlsx_io import read_results_xlsx, write_results_xlsx


def _write_inline_xlsx(path: Path, rows: list[list[str]]) -> None:
    """Write a minimal single-sheet .xlsx fixture with inlineStr cells."""
    path.parent.mkdir(parents=True, exist_ok=True)
    xml_rows = []
    for r_idx, row in enumerate(rows, start=1):
        cells = []
        for c_idx, val in enumerate(row):
            col = chr(65 + c_idx)
            cells.append(f'<c r="{col}{r_idx}" t="inlineStr"><is><t>{xml_escape(str(val))}</t></is></c>')
        xml_rows.append(f'<row r="{r_idx}">{"".join(cells)}</row>')
    sheet_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<sheetData>{"".join(xml_rows)}</sheetData></worksheet>'
    )
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("xl/worksheets/sheet1.xml", sheet_xml)


class NativePipelineTests(unittest.TestCase):
    def test_read_results_xlsx_and_merge_preserves_old_dates_and_upserts(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = Path(tmpdir) / "tiktok_content_metrics.xlsx"
            existing = {
                "2026-11-28": [
                    {
                        "client": "client_alpha",
                        "seller_id": "client_alpha - PH.TTK.100",
                        "date": "2026-11-28",
                        "content_type": "TikTok Content Live",
                        "revenue": 100.25,
                        "product_impression": 500,
                        "impression": 250,
                    }
                ],
                "2026-11-29": [
                    {
                        "client": "client_alpha",
                        "seller_id": "client_alpha - PH.TTK.100",
                        "date": "2026-11-29",
                        "content_type": "TikTok Content Live",
                        "revenue": 10.0,
                        "product_impression": 20,
                        "impression": 30,
                    }
                ],
            }
            write_results_xlsx(out_path, existing)

            loaded = read_results_xlsx(out_path)
            self.assertEqual(sorted(loaded.keys()), ["2026-11-28", "2026-11-29"])
            self.assertEqual(loaded["2026-11-28"][0]["revenue"], 100.25)

            incoming = {
                "2026-11-29": [
                    {
                        "client": "client_alpha",
                        "seller_id": "client_alpha - PH.TTK.100",
                        "date": "2026-11-29",
                        "content_type": "TikTok Content Live",
                        "revenue": 999.5,
                        "product_impression": 2000,
                        "impression": 3000,
                    },
                    {
                        "client": "client_beta",
                        "seller_id": "client_beta - MY.TTK.200",
                        "date": "2026-11-29",
                        "content_type": "TikTok Content Video",
                        "revenue": 50.0,
                        "product_impression": 100,
                        "impression": 400,
                    },
                ]
            }
            merged = merge_results_by_date(loaded, incoming)
            self.assertEqual(sorted(merged.keys()), ["2026-11-28", "2026-11-29"])
            # Old date preserved
            self.assertEqual(merged["2026-11-28"][0]["revenue"], 100.25)
            # Same seller/date/content_type upserted, new seller appended
            self.assertEqual(len(merged["2026-11-29"]), 2)
            self.assertEqual(merged["2026-11-29"][0]["revenue"], 999.5)
            self.assertEqual(merged["2026-11-29"][1]["client"], "client_beta")

    def test_run_calculate_and_cleanup_merges_and_deletes_raw_safely(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            raw_dir = root / "raw_file"
            daily_dir = raw_dir / "Daily"
            monthly_dir = raw_dir / "Monthly"
            seller_dir = daily_dir / "2026-11-29" / "PH.TTK.100"
            monthly_dir.mkdir(parents=True)
            out_path = root / "reports" / "tiktok_content_metrics.xlsx"

            # Pre-existing Excel with yesterday's sheet
            write_results_xlsx(
                out_path,
                {
                    "2026-11-28": [
                        {
                            "client": "client_alpha",
                            "seller_id": "client_alpha - PH.TTK.100",
                            "date": "2026-11-28",
                            "content_type": "TikTok Content Live",
                            "revenue": 55.0,
                            "product_impression": 100,
                            "impression": 200,
                        }
                    ]
                },
            )

            # Raw LIVE report for 2026-11-29
            _write_inline_xlsx(
                seller_dir / "1_LIVE_Linked.xlsx",
                [
                    ["Creator", "ID", "Title", "LIVE-attributed GMV (₱)", "Views", "Product Impressions"],
                    ["ShopA", "1", "Stream 1", "1234.50", "5000", "900"],
                ],
            )

            fake_mapping = {"PH.TTK.100": [("client_alpha", "client_alpha - PH.TTK.100")]}
            with patch(
                "ce_content_calc.native_host.load_seller_mapping_from_sheet",
                return_value=fake_mapping,
            ):
                res = run_calculate_and_cleanup(
                    reports_dir=raw_dir,
                    output_path=out_path,
                    delete_raw=True,
                )

            self.assertTrue(res["ok"])
            self.assertEqual(res["deleted_files"], 1)
            self.assertEqual(res["total_sheets"], 2)
            # Raw file and empty subdirectories removed, while staging root stays intact
            self.assertFalse((seller_dir / "1_LIVE_Linked.xlsx").exists())
            self.assertFalse((daily_dir / "2026-11-29").exists())
            self.assertTrue(raw_dir.exists())

            # Merged workbook contains both 2026-11-28 and 2026-11-29
            final_wb = read_results_xlsx(out_path)
            self.assertEqual(sorted(final_wb.keys()), ["2026-11-28", "2026-11-29"])
            live_row = next(
                r for r in final_wb["2026-11-29"] if r["content_type"] == "TikTok Content Live"
            )
            self.assertEqual(live_row["revenue"], 1234.5)
            self.assertEqual(live_row["product_impression"], 900)
            self.assertEqual(live_row["impression"], 5000)

    def test_locked_excel_keeps_raw_files_safe(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            raw_dir = root / "raw_file"
            seller_dir = raw_dir / "Daily" / "2026-11-29" / "PH.TTK.100"
            raw_file = seller_dir / "1_LIVE_Linked.xlsx"
            out_path = root / "reports" / "tiktok_content_metrics.xlsx"

            _write_inline_xlsx(
                raw_file,
                [
                    ["Creator", "ID", "Title", "LIVE-attributed GMV", "Views", "Product Impressions"],
                    ["ShopA", "1", "Stream 1", "200.00", "300", "40"],
                ],
            )

            fake_mapping = {"PH.TTK.100": [("client_alpha", "client_alpha - PH.TTK.100")]}
            with (
                patch(
                    "ce_content_calc.native_host.load_seller_mapping_from_sheet",
                    return_value=fake_mapping,
                ),
                patch(
                    "ce_content_calc.native_host.write_results_xlsx",
                    side_effect=PermissionError("File locked by Excel"),
                ),
            ):
                res = run_calculate_and_cleanup(
                    reports_dir=raw_dir,
                    output_path=out_path,
                    delete_raw=True,
                )

            self.assertFalse(res["ok"])
            self.assertTrue(res["locked"])
            self.assertIn("2026-11-29", res["new_results"])
            # Crucial: raw file MUST NOT be deleted when Excel write failed!
            self.assertTrue(raw_file.exists())

    def test_partial_live_only_run_preserves_existing_video_metrics(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            raw_dir = root / "raw_file"
            seller_dir = raw_dir / "Daily" / "2026-12-01" / "PH.TTK.100"
            out_path = root / "reports" / "tiktok_content_metrics.xlsx"

            # Existing Excel already has BOTH Live and Video for 2026-12-01
            write_results_xlsx(
                out_path,
                {
                    "2026-12-01": [
                        {
                            "client": "client_alpha",
                            "seller_id": "client_alpha - PH.TTK.100",
                            "date": "2026-12-01",
                            "content_type": "TikTok Content Live",
                            "revenue": 100.0,
                            "product_impression": 200,
                            "impression": 300,
                        },
                        {
                            "client": "client_alpha",
                            "seller_id": "client_alpha - PH.TTK.100",
                            "date": "2026-12-01",
                            "content_type": "TikTok Content Video",
                            "revenue": 777.77,
                            "product_impression": 8888,
                            "impression": 9999,
                        },
                    ]
                },
            )

            # User re-exports LIVE only
            _write_inline_xlsx(
                seller_dir / "1_LIVE_Linked.xlsx",
                [
                    ["Creator", "ID", "Title", "LIVE-attributed GMV", "Views", "Product Impressions"],
                    ["ShopA", "1", "Stream 1", "555.50", "4000", "1200"],
                ],
            )

            fake_mapping = {"PH.TTK.100": [("client_alpha", "client_alpha - PH.TTK.100")]}
            with patch(
                "ce_content_calc.native_host.load_seller_mapping_from_sheet",
                return_value=fake_mapping,
            ):
                res = run_calculate_and_cleanup(
                    reports_dir=raw_dir,
                    output_path=out_path,
                    delete_raw=True,
                    content_types=["live"],
                )

            self.assertTrue(res["ok"])
            # Popup new_results should ONLY contain Live row (no fake 0 Video row)
            self.assertEqual(len(res["new_results"]["2026-12-01"]), 1)
            self.assertEqual(res["new_results"]["2026-12-01"][0]["content_type"], "TikTok Content Live")

            # Excel workbook MUST have updated Live AND preserved existing Video intact!
            final_wb = read_results_xlsx(out_path)
            rows = {r["content_type"]: r for r in final_wb["2026-12-01"]}
            self.assertEqual(rows["TikTok Content Live"]["revenue"], 555.5)
            self.assertEqual(rows["TikTok Content Live"]["product_impression"], 1200)
            self.assertEqual(rows["TikTok Content Video"]["revenue"], 777.77)
            self.assertEqual(rows["TikTok Content Video"]["product_impression"], 8888)
            self.assertEqual(rows["TikTok Content Video"]["impression"], 9999)

    def test_popup_results_scoped_strictly_to_latest_action_including_monthly_and_zero_data(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            raw_dir = root / "raw_file"
            out_path = root / "reports" / "tiktok_content_metrics.xlsx"

            # Leftover file from another seller/date sitting in staging
            _write_inline_xlsx(
                raw_dir / "Daily" / "2026-11-30" / "MY.TTK.999" / "1_LIVE_Linked.xlsx",
                [
                    ["Creator", "ID", "Title", "LIVE-attributed GMV", "Views", "Product Impressions"],
                    ["OtherShop", "1", "Old", "88.00", "100", "50"],
                ],
            )
            # Current user action: Monthly 2026-11 Export All for PH.TTK.100 (only Video had data, LIVE was empty)
            _write_inline_xlsx(
                raw_dir / "Monthly" / "2026-11" / "PH.TTK.100" / "4_Video_Affiliate.xlsx",
                [
                    ["C0", "VV", "C2", "Product Impressions", "Video-attributed GMV (₱)"],
                    ["u1", "500", "a", "1200", "321.45"],
                ],
            )

            fake_mapping = {
                "PH.TTK.100": [("client_alpha", "client_alpha - PH.TTK.100")],
                "MY.TTK.999": [("client_other", "client_other - MY.TTK.999")],
            }
            with patch(
                "ce_content_calc.native_host.load_seller_mapping_from_sheet",
                return_value=fake_mapping,
            ):
                res = run_calculate_and_cleanup(
                    reports_dir=raw_dir,
                    output_path=out_path,
                    delete_raw=True,
                    content_types=["live", "video"],
                    target_sellers=["PH.TTK.100"],
                    target_periods=["2026-11"],
                )

            self.assertTrue(res["ok"])
            # Popup new_results MUST ONLY contain 2026-11 for PH.TTK.100 (both Live=0 and Video=321.45)
            self.assertEqual(list(res["new_results"].keys()), ["2026-11"])
            popup_rows = res["new_results"]["2026-11"]
            self.assertEqual(len(popup_rows), 2)
            self.assertEqual(popup_rows[0]["seller_id"], "client_alpha - PH.TTK.100")
            self.assertEqual(popup_rows[0]["content_type"], "TikTok Content Live")
            self.assertEqual(popup_rows[0]["revenue"], 0.0)
            self.assertEqual(popup_rows[1]["content_type"], "TikTok Content Video")
            self.assertEqual(popup_rows[1]["revenue"], 321.45)

            # Workbook still merged BOTH 2026-11-30 and 2026-11 safely
            final_wb = read_results_xlsx(out_path)
            self.assertEqual(sorted(final_wb.keys()), ["2026-11", "2026-11-30"])

    def test_concurrent_browsers_isolated_staging_and_workbook_lock(self) -> None:
        from concurrent.futures import ThreadPoolExecutor

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            raw_dir = root / "raw_file"
            out_path = root / "reports" / "tiktok_content_metrics.xlsx"

            _write_inline_xlsx(
                raw_dir / "job_browser_a" / "Daily" / "2026-12-01" / "PH.TTK.100" / "1_LIVE_Linked.xlsx",
                [
                    ["Creator", "ID", "Title", "LIVE-attributed GMV", "Views", "Product Impressions"],
                    ["ShopA", "1", "Stream A", "111.11", "1000", "200"],
                ],
            )
            _write_inline_xlsx(
                raw_dir / "job_browser_b" / "Daily" / "2026-12-01" / "MY.TTK.200" / "1_LIVE_Linked.xlsx",
                [
                    ["Creator", "ID", "Title", "LIVE-attributed GMV", "Views", "Product Impressions"],
                    ["ShopB", "2", "Stream B", "222.22", "2000", "400"],
                ],
            )

            fake_mapping = {
                "PH.TTK.100": [("client_alpha", "client_alpha - PH.TTK.100")],
                "MY.TTK.200": [("client_beta", "client_beta - MY.TTK.200")],
            }

            def run_job(subdir: str, seller: str) -> dict[str, object]:
                return run_calculate_and_cleanup(
                    reports_dir=raw_dir,
                    output_path=out_path,
                    delete_raw=True,
                    content_types=["live"],
                    target_sellers=[seller],
                    target_periods=["2026-12-01"],
                    staging_subdir=subdir,
                )

            with patch(
                "ce_content_calc.native_host.load_seller_mapping_from_sheet",
                return_value=fake_mapping,
            ):
                with ThreadPoolExecutor(max_workers=2) as pool:
                    fa = pool.submit(run_job, "job_browser_a", "PH.TTK.100")
                    fb = pool.submit(run_job, "job_browser_b", "MY.TTK.200")
                    res_a = fa.result()
                    res_b = fb.result()

            self.assertTrue(res_a["ok"])
            self.assertTrue(res_b["ok"])
            self.assertFalse((raw_dir / "job_browser_a").exists())
            self.assertFalse((raw_dir / "job_browser_b").exists())

            final_wb = read_results_xlsx(out_path)
            by_seller = {r["seller_id"]: r for r in final_wb["2026-12-01"]}
            self.assertIn("client_alpha - PH.TTK.100", by_seller)
            self.assertIn("client_beta - MY.TTK.200", by_seller)
            self.assertEqual(by_seller["client_alpha - PH.TTK.100"]["revenue"], 111.11)
            self.assertEqual(by_seller["client_beta - MY.TTK.200"]["revenue"], 222.22)

    def test_expected_files_missing_returns_error_instead_of_silent_zeros(self) -> None:
        from ce_content_calc.calculator import parse_numeric

        # Locale numeric parsing checks (ID/VN dot-thousands, EU comma-decimal, US standard)
        self.assertEqual(parse_numeric("Rp1.234.567"), 1234567.0)
        self.assertEqual(parse_numeric("1.234.567,50"), 1234567.5)
        self.assertEqual(parse_numeric("RM 12,345.67"), 12345.67)
        self.assertEqual(parse_numeric("₱1,200"), 1200.0)

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            missing_dir = root / "empty_staging" / "job_missing"
            out_path = root / "reports" / "tiktok_content_metrics.xlsx"
            res = run_calculate_and_cleanup(
                reports_dir=root / "empty_staging",
                output_path=out_path,
                content_types=["live"],
                target_sellers=["PH.TTK.100"],
                target_periods=["2026-12-01"],
                staging_subdir="job_missing",
                expected_file_count=2,
            )
            self.assertFalse(res["ok"])
            self.assertIn("could not locate", str(res["error"]).lower())
            self.assertFalse(out_path.exists())


if __name__ == "__main__":
    unittest.main()
