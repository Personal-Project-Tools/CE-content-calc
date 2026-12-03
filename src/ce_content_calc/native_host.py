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
    DEFAULT_SHEET_CONFIG_FILE,
    DEFAULT_STAGING_DIR,
)
from ce_content_calc.seller_mapping import load_seller_mapping_from_sheet
from ce_content_calc.xlsx_io import read_results_xlsx, write_results_xlsx


def _find_processed_raw_files(
    reports_dir: Path, allowed_types: set[str] | None = None
) -> list[Path]:
    """Return all raw report .xlsx files under the staging directory (optionally filtered by type)."""
    if not reports_dir.exists():
        return []
    found: list[Path] = []
    try:
        for path in reports_dir.rglob("*.xlsx"):
            if not path.is_file():
                continue
            content_key = classify_report_filename(path.name)
            if content_key is None:
                continue
            if allowed_types is not None and content_key not in allowed_types:
                continue
            found.append(path)
    except OSError:
        return []
    return sorted(found)


def _cleanup_raw_files(raw_files: list[Path], staging_dir: Path) -> tuple[int, int]:
    """Delete processed temporary raw .xlsx files and prune empty subdirectories safely."""
    deleted_files = 0
    freed_bytes = 0
    staging_resolved = staging_dir.resolve()

    candidate_dirs: set[Path] = set()
    for file_path in raw_files:
        try:
            size = file_path.stat().st_size if file_path.exists() else 0
            file_path.unlink(missing_ok=True)
            deleted_files += 1
            freed_bytes += size
            parent = file_path.parent
            while parent.resolve() != staging_resolved and staging_resolved in parent.resolve().parents:
                candidate_dirs.add(parent)
                parent = parent.parent
        except OSError:
            continue

    # Prune deepest empty subdirectories inside staging_dir (keeps staging_dir root clean)
    for directory in sorted(candidate_dirs, key=lambda p: len(p.parts), reverse=True):
        try:
            if directory.exists() and not any(directory.iterdir()):
                directory.rmdir()
        except OSError:
            continue

    return deleted_files, freed_bytes


def run_calculate_and_cleanup(
    reports_dir: Path = DEFAULT_STAGING_DIR,
    output_path: Path = DEFAULT_OUTPUT_FILE,
    sheet_config: Path = DEFAULT_SHEET_CONFIG_FILE,
    delete_raw: bool = True,
    content_types: list[str] | tuple[str, ...] | None = None,
) -> dict[str, object]:
    """Calculate metrics from raw files, merge into tiktok_content_metrics.xlsx, then clean up raw files.

    When `content_types` is specified (e.g. ['live'] or ['video']), only those content types
    are updated in the workbook so the other content type is never overwritten with zeros.
    When `content_types` is None, only content types actually present in the staging folder
    are emitted (`only_present=True`).
    """
    allowed_types: set[str] | None = None
    if content_types is not None:
        normalized = {
            str(ct).strip().lower()
            for ct in content_types
            if str(ct).strip().lower() in ("live", "video")
        }
        if normalized:
            allowed_types = normalized

    raw_files = _find_processed_raw_files(reports_dir, allowed_types=allowed_types)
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
    new_results = collect_metrics_by_date(
        reports_dir,
        seller_mapping,
        content_types=sorted(allowed_types) if allowed_types is not None else None,
        only_present=allowed_types is None,
    )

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
        raw_types = message.get("contentTypes")
        content_types = raw_types if isinstance(raw_types, list) else None
        return run_calculate_and_cleanup(delete_raw=delete_raw, content_types=content_types)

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
