"""Chrome Native Messaging host for automated metric calculation, workbook merge, and raw cleanup."""

from __future__ import annotations

import json
from pathlib import Path
import struct
import sys

from ce_content_calc.calculator import (
    classify_report_filename,
    collect_metrics_by_date,
    merge_results_by_date,
)
from ce_content_calc.config import (
    DEFAULT_OUTPUT_FILE,
    DEFAULT_REPORTS_DIR,
    DEFAULT_SHEET_CONFIG_FILE,
)
from ce_content_calc.seller_mapping import load_seller_mapping_from_sheet
from ce_content_calc.xlsx_io import read_results_xlsx, write_results_xlsx


def _find_processed_raw_files(reports_dir: Path) -> list[Path]:
    """Return all raw report .xlsx files under data/raw_file/."""
    if not reports_dir.exists():
        return []
    found: list[Path] = []
    for path in reports_dir.rglob("*.xlsx"):
        if path.is_file() and classify_report_filename(path.name) is not None:
            found.append(path)
    return sorted(found)


def _cleanup_raw_files(raw_files: list[Path], reports_dir: Path) -> tuple[int, int]:
    """Delete processed raw .xlsx files and prune empty seller/period subdirectories safely."""
    deleted_files = 0
    freed_bytes = 0
    protected_dirs = {
        reports_dir.resolve(),
        (reports_dir / "Daily").resolve(),
        (reports_dir / "Monthly").resolve(),
    }

    candidate_dirs: set[Path] = set()
    for file_path in raw_files:
        try:
            size = file_path.stat().st_size if file_path.exists() else 0
            file_path.unlink(missing_ok=True)
            deleted_files += 1
            freed_bytes += size
            candidate_dirs.add(file_path.parent)
            if file_path.parent.parent != reports_dir:
                candidate_dirs.add(file_path.parent.parent)
        except OSError:
            continue

    # Prune deepest empty directories first while preserving Daily/, Monthly/, and .gitkeep
    for directory in sorted(candidate_dirs, key=lambda p: len(p.parts), reverse=True):
        try:
            resolved = directory.resolve()
            if resolved in protected_dirs or not directory.exists():
                continue
            if not any(directory.iterdir()):
                directory.rmdir()
        except OSError:
            continue

    return deleted_files, freed_bytes


def run_calculate_and_cleanup(
    reports_dir: Path = DEFAULT_REPORTS_DIR,
    output_path: Path = DEFAULT_OUTPUT_FILE,
    sheet_config: Path = DEFAULT_SHEET_CONFIG_FILE,
    delete_raw: bool = True,
) -> dict[str, object]:
    """Calculate metrics from raw files, merge into tiktok_content_metrics.xlsx, then clean up raw files."""
    raw_files = _find_processed_raw_files(reports_dir)
    if not raw_files:
        return {
            "ok": True,
            "empty": True,
            "new_results": {},
            "output_file": str(output_path),
            "deleted_files": 0,
            "freed_bytes": 0,
            "message": "No raw report files found to calculate.",
        }

    seller_mapping = load_seller_mapping_from_sheet(sheet_config)
    new_results = collect_metrics_by_date(reports_dir, seller_mapping)

    if not new_results:
        return {
            "ok": True,
            "empty": True,
            "new_results": {},
            "output_file": str(output_path),
            "deleted_files": 0,
            "freed_bytes": 0,
            "message": "No valid report data found.",
        }

    existing_results = read_results_xlsx(output_path)
    merged_results = merge_results_by_date(existing_results, new_results)

    try:
        write_results_xlsx(output_path, merged_results)
    except PermissionError:
        return {
            "ok": False,
            "locked": True,
            "new_results": new_results,
            "output_file": str(output_path),
            "deleted_files": 0,
            "freed_bytes": 0,
            "error": (
                f"Cannot write to {output_path.name} because it is open in Excel. "
                "Please close Excel and click Calculate & Cleanup again (raw files were kept safely)."
            ),
        }

    deleted_files = 0
    freed_bytes = 0
    if delete_raw:
        deleted_files, freed_bytes = _cleanup_raw_files(raw_files, reports_dir)

    return {
        "ok": True,
        "empty": False,
        "new_results": new_results,
        "total_sheets": len(merged_results),
        "output_file": str(output_path),
        "deleted_files": deleted_files,
        "freed_bytes": freed_bytes,
    }


def _read_native_message() -> dict[str, object] | None:
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len == 0:
        return {}
    raw_body = sys.stdin.buffer.read(msg_len)
    return json.loads(raw_body.decode("utf-8"))


def _write_native_message(payload: dict[str, object]) -> None:
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def handle_native_request(message: dict[str, object]) -> dict[str, object]:
    """Dispatch a single Native Messaging request from the Chrome Extension."""
    action = str(message.get("action") or "").upper()
    if action == "PING":
        return {"ok": True, "host": "com.ce_content_calc.host", "version": "1.0.0"}

    if action == "CALCULATE_AND_CLEANUP":
        delete_raw = bool(message.get("deleteRaw", True))
        return run_calculate_and_cleanup(delete_raw=delete_raw)

    return {"ok": False, "error": f"Unknown native host action: {action}"}


def main() -> int:
    """Native Messaging stdio loop."""
    try:
        message = _read_native_message()
        if message is None:
            return 0
        response = handle_native_request(message)
        _write_native_message(response)
        return 0
    except Exception as exc:
        try:
            _write_native_message({"ok": False, "error": str(exc)})
        except Exception:
            pass
        return 1
