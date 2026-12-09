"""Chrome Native Messaging host for automated metric calculation, workbook merge, and raw cleanup."""

from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import struct
import sys
import time
from typing import Iterator

if os.name == "nt":
    import msvcrt
else:
    import fcntl

from ce_content_calc.calculator import (
    classify_report_filename,
    collect_metrics_by_date,
    merge_results_by_date,
)
from ce_content_calc.config import (
    CONTENT_TYPES,
    DEFAULT_OUTPUT_FILE,
    DEFAULT_SHEET_CONFIG_FILE,
    DEFAULT_STAGING_DIR,
)
from ce_content_calc.seller_mapping import (
    load_seller_mapping_from_sheet,
    resolve_seller_matches,
)
from ce_content_calc.xlsx_io import read_results_xlsx, write_results_xlsx


@contextmanager
def _workbook_file_lock(output_path: Path, timeout_sec: float = 30.0) -> Iterator[None]:
    """Cross-process exclusive OS file lock serializing Excel read-merge-write across multiple browsers."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = output_path.with_name(f".{output_path.stem}.lock")
    fh = open(lock_path, "a+b")
    deadline = time.monotonic() + timeout_sec
    acquired = False
    try:
        while True:
            try:
                fh.seek(0)
                if os.name == "nt":
                    msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise TimeoutError(
                        "Timed out waiting for another browser's Excel update to finish."
                    )
                time.sleep(0.1)
        yield
    finally:
        if acquired:
            try:
                fh.seek(0)
                if os.name == "nt":
                    msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        fh.close()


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


def _build_zero_rows_for_targets(
    target_sellers: list[str],
    target_periods: list[str],
    content_types: list[str],
    seller_mapping: dict[str, list[tuple[str, str]]],
    existing_new_results: dict[str, list[dict[str, object]]],
) -> dict[str, list[dict[str, object]]]:
    """Ensure every requested (seller, period, content_type) appears with 0 metrics if it had no raw files."""
    if not target_sellers or not target_periods or not content_types:
        return existing_new_results

    present_keys: set[tuple[str, str, str, str]] = set()
    for date_str, rows in existing_new_results.items():
        for r in rows:
            present_keys.add(
                (
                    date_str,
                    str(r.get("client", "")).strip().lower(),
                    str(r.get("seller_id", "")).strip().lower(),
                    str(r.get("content_type", "")).strip().lower(),
                )
            )

    augmented: dict[str, list[dict[str, object]]] = {
        d: list(rows) for d, rows in existing_new_results.items()
    }
    for period in sorted(set(target_periods)):
        for raw_seller in target_sellers:
            for client_name, full_seller_id in resolve_seller_matches(raw_seller, seller_mapping):
                for ct_key in ("live", "video"):
                    if ct_key not in content_types:
                        continue
                    ct_label = CONTENT_TYPES[ct_key]
                    key = (
                        period,
                        client_name.strip().lower(),
                        full_seller_id.strip().lower(),
                        ct_label.strip().lower(),
                    )
                    if key not in present_keys:
                        present_keys.add(key)
                        augmented.setdefault(period, []).append(
                            {
                                "client": client_name,
                                "seller_id": full_seller_id,
                                "date": period,
                                "content_type": ct_label,
                                "revenue": 0.0,
                                "product_impression": 0,
                                "impression": 0,
                            }
                        )

    return merge_results_by_date({}, augmented)


def _filter_results_for_action(
    results_by_date: dict[str, list[dict[str, object]]],
    target_sellers: list[str] | None,
    target_periods: list[str] | None,
    allowed_types: set[str] | None,
    seller_mapping: dict[str, list[tuple[str, str]]],
) -> dict[str, list[dict[str, object]]]:
    """Return only rows belonging to the user's latest export action (sellers x periods x content_types)."""
    if not target_sellers and not target_periods and not allowed_types:
        return results_by_date

    period_set = {str(p).strip() for p in (target_periods or []) if str(p).strip()}
    allowed_ct_labels = (
        {CONTENT_TYPES[k].lower() for k in allowed_types if k in CONTENT_TYPES}
        if allowed_types
        else None
    )

    allowed_full_sellers: set[str] | None = None
    if target_sellers:
        allowed_full_sellers = set()
        for raw_seller in target_sellers:
            allowed_full_sellers.add(str(raw_seller).strip().lower())
            for _, full_seller_id in resolve_seller_matches(raw_seller, seller_mapping):
                allowed_full_sellers.add(full_seller_id.strip().lower())

    filtered: dict[str, list[dict[str, object]]] = {}
    for date_str, rows in results_by_date.items():
        if period_set and date_str not in period_set:
            continue
        matched_rows = []
        for r in rows:
            sid_lower = str(r.get("seller_id", "")).strip().lower()
            ct_lower = str(r.get("content_type", "")).strip().lower()
            if allowed_full_sellers is not None and sid_lower not in allowed_full_sellers:
                continue
            if allowed_ct_labels is not None and ct_lower not in allowed_ct_labels:
                continue
            matched_rows.append(r)
        if matched_rows:
            filtered[date_str] = matched_rows
    return filtered


def run_calculate_and_cleanup(
    reports_dir: Path = DEFAULT_STAGING_DIR,
    output_path: Path = DEFAULT_OUTPUT_FILE,
    sheet_config: Path = DEFAULT_SHEET_CONFIG_FILE,
    delete_raw: bool = True,
    content_types: list[str] | tuple[str, ...] | None = None,
    target_sellers: list[str] | None = None,
    target_periods: list[str] | None = None,
    staging_subdir: str | None = None,
    staging_dir_override: Path | None = None,
    expected_file_count: int = 0,
) -> dict[str, object]:
    """Calculate metrics from raw files, merge into tiktok_content_metrics.xlsx, then clean up raw files.

    - `staging_dir_override`: exact job directory resolved from Chrome's actual download path
      (handles custom Chrome download folders or OneDrive Downloads seamlessly).
    - `expected_file_count`: if > 0 and 0 raw files are found on disk, returns an explicit error
      instead of silently fabricating 0-value rows.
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

    clean_sellers = [str(s).strip() for s in (target_sellers or []) if str(s).strip()]
    clean_periods = [str(p).strip() for p in (target_periods or []) if str(p).strip()]

    # Prefer exact directory from Chrome's download item; fallback to default Downloads/CE-Reports/<jobId>
    safe_subdir = (
        str(staging_subdir).strip().replace("/", "").replace("\\", "").replace("..", "")
        if staging_subdir
        else ""
    )
    if staging_dir_override is not None:
        effective_staging_dir = staging_dir_override
    else:
        effective_staging_dir = (reports_dir / safe_subdir) if safe_subdir else reports_dir

    raw_files = _find_processed_raw_files(effective_staging_dir, allowed_types=allowed_types)
    if not raw_files and expected_file_count > 0:
        return {
            "ok": False,
            "error": (
                f"Downloaded {expected_file_count} report file(s) but could not locate them in "
                f"'{effective_staging_dir}'. Please check your Chrome Downloads folder."
            ),
            "new_results": {},
            "output_file": str(output_path),
            "deleted_files": 0,
            "freed_bytes": 0,
        }

    has_explicit_targets = bool(clean_sellers and clean_periods and allowed_types)

    if not raw_files and not has_explicit_targets:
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
    calculated_results: dict[str, list[dict[str, object]]] = {}
    if raw_files:
        calculated_results = collect_metrics_by_date(
            effective_staging_dir,
            seller_mapping,
            content_types=sorted(allowed_types) if allowed_types is not None else None,
            only_present=allowed_types is None,
        )

    if has_explicit_targets:
        calculated_results = _build_zero_rows_for_targets(
            clean_sellers,
            clean_periods,
            sorted(allowed_types or set()),
            seller_mapping,
            calculated_results,
        )

    if not calculated_results:
        return {
            "ok": True,
            "empty": True,
            "new_results": {},
            "output_file": str(output_path),
            "deleted_files": 0,
            "freed_bytes": 0,
            "message": "No valid report data found.",
        }

    display_results = _filter_results_for_action(
        calculated_results,
        clean_sellers or None,
        clean_periods or None,
        allowed_types,
        seller_mapping,
    )

    try:
        with _workbook_file_lock(output_path):
            existing_results = read_results_xlsx(output_path)
            merged_results = merge_results_by_date(existing_results, calculated_results)
            write_results_xlsx(output_path, merged_results)
    except PermissionError:
        return {
            "ok": False,
            "locked": True,
            "new_results": display_results,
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
    if delete_raw and raw_files:
        deleted_files, freed_bytes = _cleanup_raw_files(raw_files, effective_staging_dir)
        # Also remove the empty per-job staging subfolder itself
        if safe_subdir and effective_staging_dir.exists():
            try:
                if not any(effective_staging_dir.iterdir()):
                    effective_staging_dir.rmdir()
            except OSError:
                pass

    return {
        "ok": True,
        "empty": False,
        "new_results": display_results,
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
        raw_sellers = message.get("targetSellers")
        target_sellers = raw_sellers if isinstance(raw_sellers, list) else None
        raw_periods = message.get("targetPeriods")
        target_periods = raw_periods if isinstance(raw_periods, list) else None
        raw_subdir = message.get("stagingSubdir")
        staging_subdir = str(raw_subdir).strip() if raw_subdir else None
        raw_dir_override = message.get("stagingDir")
        staging_dir_override = Path(str(raw_dir_override).strip()) if raw_dir_override else None
        expected_file_count = int(message.get("expectedFileCount") or 0)
        return run_calculate_and_cleanup(
            delete_raw=delete_raw,
            content_types=content_types,
            target_sellers=target_sellers,
            target_periods=target_periods,
            staging_subdir=staging_subdir,
            staging_dir_override=staging_dir_override,
            expected_file_count=expected_file_count,
        )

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
