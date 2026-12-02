"""Minimal CLI entrypoint for manual calculation and cleanup."""

from __future__ import annotations

import argparse
from pathlib import Path
import sys
from typing import Sequence

from ce_content_calc.config import (
    DEFAULT_OUTPUT_FILE,
    DEFAULT_SHEET_CONFIG_FILE,
    DEFAULT_STAGING_DIR,
)
from ce_content_calc.native_host import run_calculate_and_cleanup


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Calculate TikTok Shop LIVE & Video metrics, merge into Excel, and clean temporary raw files."
    )
    parser.add_argument(
        "--staging-dir",
        type=Path,
        default=DEFAULT_STAGING_DIR,
        help="Temporary raw files directory (default: ~/Downloads/CE-Reports).",
    )
    parser.add_argument(
        "--sheet-config",
        type=Path,
        default=DEFAULT_SHEET_CONFIG_FILE,
        help="Path to Google Sheets YAML config (default: config/sheet.yaml).",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT_FILE,
        help="Output .xlsx file path (default: data/reports/tiktok_content_metrics.xlsx).",
    )
    parser.add_argument(
        "--keep-raw",
        action="store_true",
        help="Keep temporary raw files after calculation instead of deleting them.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """Run calculation, Excel merge, and temporary raw cleanup from CLI."""
    args = _build_parser().parse_args(argv)
    res = run_calculate_and_cleanup(
        reports_dir=args.staging_dir,
        output_path=args.output,
        sheet_config=args.sheet_config,
        delete_raw=not args.keep_raw,
    )
    if not res.get("ok"):
        print(f"Error: {res.get('error', 'Unknown error')}", file=sys.stderr)
        return 2

    if res.get("empty"):
        print(res.get("message", "No raw report files found."))
        return 0

    new_results = res.get("new_results") or {}
    for date_str, rows in new_results.items():
        print(f"\n=== Sheet: {date_str} ===")
        for row in rows:
            print(
                f"  {str(row['client']):<18} | {row['seller_id']} | {str(row['content_type']):<22} | "
                f"revenue={row['revenue']:>10.2f} | "
                f"product_impression={row['product_impression']:>10,} | "
                f"impression={row['impression']:>10,}"
            )
    print(f"\nUpdated workbook: {res.get('output_file')} ({res.get('total_sheets')} sheets)")
    if res.get("deleted_files"):
        print(f"Cleaned {res['deleted_files']} temporary raw file(s) ({res['freed_bytes']:,} bytes freed).")
    return 0
