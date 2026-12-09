"""TikTok Shop Content Live & Video metric extraction and aggregation."""

from __future__ import annotations

from collections import defaultdict
from pathlib import Path
import re

from ce_content_calc.config import CONTENT_TYPES, METRIC_RULES
from ce_content_calc.seller_mapping import resolve_seller_matches
from ce_content_calc.xlsx_io import read_xlsx_rows


_TRAILING_UNIT_RE = re.compile(r"\s*\([^)]*\)\s*$")
_NON_NUMERIC_KEEP_SEP_RE = re.compile(r"[^0-9.,\-]")
_COMMA_THOUSANDS_RE = re.compile(r"^-?\d{1,3}(,\d{3})+$")
_COMMA_DECIMAL_RE = re.compile(r"^-?\d+,\d{1,2}$")


def _normalize_header(raw: str) -> str:
    """Normalize column title by stripping currency suffix like (RM) or (₱) and lowercasing."""
    stripped = _TRAILING_UNIT_RE.sub("", str(raw or "")).strip()
    return " ".join(stripped.split()).lower()


def resolve_column_index(
    headers: list[str], target_names: tuple[str, ...], fallback_index: int
) -> int:
    """Resolve column index by exact normalized header, prefix match, or numeric fallback."""
    targets = [_normalize_header(name) for name in target_names]

    for idx, hdr in enumerate(headers):
        norm = _normalize_header(hdr)
        if norm and norm in targets:
            return idx

    for idx, hdr in enumerate(headers):
        norm = _normalize_header(hdr)
        if norm and any(len(t) >= 5 and norm.startswith(t) for t in targets):
            return idx

    return fallback_index


def parse_numeric(raw: str) -> float:
    """Parse cell text (including US/SEA/EU currency & thousand separators) into a float."""
    text = str(raw or "").strip()
    if not text:
        return 0.0
    cleaned = _NON_NUMERIC_KEEP_SEP_RE.sub("", text)
    if not cleaned or cleaned in ("-", ".", ","):
        return 0.0

    has_dot = "." in cleaned
    has_comma = "," in cleaned
    if has_dot and has_comma:
        if cleaned.rfind(",") > cleaned.rfind("."):
            # European/ID format: 1.234,50
            cleaned = cleaned.replace(".", "").replace(",", ".")
        else:
            # Standard format: 1,234.50
            cleaned = cleaned.replace(",", "")
    elif has_comma:
        if _COMMA_THOUSANDS_RE.match(cleaned):
            cleaned = cleaned.replace(",", "")
        elif _COMMA_DECIMAL_RE.match(cleaned):
            cleaned = cleaned.replace(",", ".")
        else:
            cleaned = cleaned.replace(",", "")
    elif has_dot and cleaned.count(".") >= 2:
        # Multi-dot thousands separator (e.g. Rp1.234.567)
        cleaned = cleaned.replace(".", "")

    try:
        return float(cleaned)
    except ValueError:
        return 0.0


def _find_header_row_index(rows: list[list[str]], rules: dict[str, dict[str, object]]) -> int:
    """Locate the table header row by matching known metric headers first, then >=5 non-empty cells."""
    all_targets = {
        _normalize_header(name)
        for metric_cfg in rules.values()
        for name in metric_cfg["headers"]  # type: ignore[index]
    }
    for i, row in enumerate(rows[:20]):
        norm_cells = {_normalize_header(c) for c in row if str(c).strip()}
        if norm_cells & all_targets:
            return i
    return next(
        (i for i, row in enumerate(rows) if sum(1 for cell in row if str(cell).strip()) >= 5),
        -1,
    )


def compute_file_metrics(rows: list[list[str]], content_key: str) -> dict[str, float]:
    """Compute revenue, product_impression, and impression totals for one report sheet."""
    rules = METRIC_RULES[content_key]
    header_idx = _find_header_row_index(rows, rules)
    if header_idx < 0:
        return {"revenue": 0.0, "product_impression": 0.0, "impression": 0.0}

    headers = rows[header_idx]
    rev_idx = resolve_column_index(
        headers, rules["revenue"]["headers"], rules["revenue"]["fallback_index"]
    )
    pi_idx = resolve_column_index(
        headers,
        rules["product_impression"]["headers"],
        rules["product_impression"]["fallback_index"],
    )
    imp_idx = resolve_column_index(
        headers, rules["impression"]["headers"], rules["impression"]["fallback_index"]
    )

    rev_sum = 0.0
    pi_sum = 0.0
    imp_sum = 0.0

    for row in rows[header_idx + 1 :]:
        if not row or not any(str(cell).strip() for cell in row):
            continue
        if rev_idx < len(row):
            rev_sum += parse_numeric(row[rev_idx])
        if pi_idx < len(row):
            pi_sum += parse_numeric(row[pi_idx])
        if imp_idx < len(row):
            imp_sum += parse_numeric(row[imp_idx])

    return {
        "revenue": rev_sum,
        "product_impression": pi_sum,
        "impression": imp_sum,
    }


def classify_report_filename(file_name: str) -> str | None:
    """Map report filename prefix/keywords to 'live' or 'video', ignoring non-report files."""
    lower = file_name.lower()
    if lower.startswith("~$") or lower.startswith("summary") or not lower.endswith(".xlsx"):
        return None
    if lower.startswith("1_") or lower.startswith("2_") or "live" in lower:
        return "live"
    if lower.startswith("3_") or lower.startswith("4_") or "video" in lower:
        return "video"
    return None


def parse_folder_name(folder_name: str) -> tuple[str, str]:
    """Split legacy '{seller_id}_{date}' folder name into (seller_id, date_str)."""
    if "_" not in folder_name:
        return folder_name, "unknown"
    seller_id, date_str = folder_name.rsplit("_", 1)
    return seller_id, date_str


def _accumulate_seller_folder(
    date_str: str,
    raw_seller_id: str,
    xlsx_files: list[Path],
    seller_mapping: dict[str, list[tuple[str, str]]],
    grouped: dict[str, dict[tuple[str, str], dict[str, object]]],
    allowed_types: set[str] | None = None,
) -> None:
    """Compute metrics across all report files in one Seller ID folder and add to grouped totals."""
    if not xlsx_files:
        return

    folder_totals = {
        "live": {"revenue": 0.0, "product_impression": 0.0, "impression": 0.0},
        "video": {"revenue": 0.0, "product_impression": 0.0, "impression": 0.0},
    }
    present_types: set[str] = set()

    for file_path in xlsx_files:
        content_key = classify_report_filename(file_path.name)
        if content_key is None:
            continue
        if allowed_types is not None and content_key not in allowed_types:
            continue
        present_types.add(content_key)
        rows = read_xlsx_rows(file_path)
        metrics = compute_file_metrics(rows, content_key)
        folder_totals[content_key]["revenue"] += metrics["revenue"]
        folder_totals[content_key]["product_impression"] += metrics["product_impression"]
        folder_totals[content_key]["impression"] += metrics["impression"]

    if allowed_types is not None and not present_types:
        return

    for client_name, full_seller_id in resolve_seller_matches(raw_seller_id, seller_mapping):
        seller_key = (client_name, full_seller_id)
        seller_acc = grouped[date_str].setdefault(
            seller_key,
            {
                "live": {"revenue": 0.0, "product_impression": 0.0, "impression": 0.0},
                "video": {"revenue": 0.0, "product_impression": 0.0, "impression": 0.0},
                "_present": set(),
            },
        )
        seller_acc["_present"].update(present_types)
        for content_key in ("live", "video"):
            seller_acc[content_key]["revenue"] += folder_totals[content_key]["revenue"]
            seller_acc[content_key]["product_impression"] += folder_totals[content_key][
                "product_impression"
            ]
            seller_acc[content_key]["impression"] += folder_totals[content_key]["impression"]


def _scan_period_directory(
    period_dir: Path,
    mapping: dict[str, list[tuple[str, str]]],
    grouped: dict[str, dict[tuple[str, str], dict[str, object]]],
    allowed_types: set[str] | None = None,
) -> None:
    """Scan a single {date_or_month}/{seller_id}/*.xlsx directory (plus legacy flat files)."""
    if not period_dir.exists():
        return
    try:
        children = sorted(period_dir.iterdir())
    except FileNotFoundError:
        return

    for seller_dir in children:
        if not seller_dir.is_dir():
            continue
        try:
            sub_xlsx = sorted(
                f
                for f in seller_dir.iterdir()
                if f.is_file() and classify_report_filename(f.name) is not None
            )
        except FileNotFoundError:
            continue
        _accumulate_seller_folder(
            period_dir.name, seller_dir.name, sub_xlsx, mapping, grouped, allowed_types
        )

    # Backward compatibility: legacy 2-level {seller_id}_{date}/*.xlsx
    direct_xlsx = [
        f for f in children if f.is_file() and classify_report_filename(f.name) is not None
    ]
    if direct_xlsx:
        raw_seller_id, date_str = parse_folder_name(period_dir.name)
        _accumulate_seller_folder(
            date_str, raw_seller_id, direct_xlsx, mapping, grouped, allowed_types
        )


def collect_metrics_by_date(
    reports_dir: Path,
    seller_mapping: dict[str, list[tuple[str, str]]] | None = None,
    content_types: tuple[str, ...] | list[str] | None = None,
    only_present: bool = False,
) -> dict[str, list[dict[str, object]]]:
    """Scan {Daily|Monthly}/{period}/{seller_id}/*.xlsx grouped by period.

    - If `content_types` is provided (e.g. ['live'] or ['video']), only those content types
      are calculated and emitted so other content types in the target workbook are not overwritten.
    - If `only_present=True` (and `content_types` is None), only content types that actually have
      at least one raw .xlsx file in the folder are emitted.
    """
    if not reports_dir.exists():
        raise FileNotFoundError(f"Reports directory does not exist: {reports_dir}")

    allowed_types: set[str] | None = None
    if content_types is not None:
        normalized = {str(ct).strip().lower() for ct in content_types if str(ct).strip().lower() in ("live", "video")}
        if normalized:
            allowed_types = normalized

    mapping = seller_mapping if seller_mapping is not None else {}
    grouped: dict[str, dict[tuple[str, str], dict[str, object]]] = defaultdict(dict)

    for entry in sorted(reports_dir.iterdir()):
        if not entry.is_dir():
            continue

        # 4-level structure: {Daily|Monthly}/{period}/{seller_id}/*.xlsx
        if entry.name.lower() in ("daily", "monthly"):
            for period_dir in sorted(sub for sub in entry.iterdir() if sub.is_dir()):
                _scan_period_directory(period_dir, mapping, grouped, allowed_types)
            continue

        # 5-level per-job isolated staging: {job_id}/{Daily|Monthly}/{period}/{seller_id}/*.xlsx
        if entry.name.lower().startswith("job_"):
            for mode_dir in sorted(sub for sub in entry.iterdir() if sub.is_dir()):
                if mode_dir.name.lower() in ("daily", "monthly"):
                    for period_dir in sorted(sub for sub in mode_dir.iterdir() if sub.is_dir()):
                        _scan_period_directory(period_dir, mapping, grouped, allowed_types)
                else:
                    _scan_period_directory(mode_dir, mapping, grouped, allowed_types)
            continue

        # 3-level structure (or when --reports-dir points directly to Daily/ or Monthly/)
        _scan_period_directory(entry, mapping, grouped, allowed_types)

    results_by_date: dict[str, list[dict[str, object]]] = {}
    for date_str in sorted(grouped.keys()):
        date_rows: list[dict[str, object]] = []
        sorted_sellers = sorted(
            grouped[date_str].keys(), key=lambda pair: (pair[0].lower(), pair[1].lower())
        )
        for client_name, full_seller_id in sorted_sellers:
            acc = grouped[date_str][(client_name, full_seller_id)]
            present: set[str] = acc.get("_present", set())  # type: ignore[assignment]
            if allowed_types is not None:
                keys_to_emit = [k for k in ("live", "video") if k in allowed_types]
            elif only_present:
                keys_to_emit = [k for k in ("live", "video") if k in present]
            else:
                keys_to_emit = ["live", "video"]

            for content_key in keys_to_emit:
                totals = acc[content_key]
                date_rows.append(
                    {
                        "client": client_name,
                        "seller_id": full_seller_id,
                        "date": date_str,
                        "content_type": CONTENT_TYPES[content_key],
                        "revenue": round(totals["revenue"], 2),
                        "product_impression": int(round(totals["product_impression"])),
                        "impression": int(round(totals["impression"])),
                    }
                )
        if date_rows:
            results_by_date[date_str] = date_rows

    return results_by_date


def merge_results_by_date(
    existing: dict[str, list[dict[str, object]]],
    incoming: dict[str, list[dict[str, object]]],
) -> dict[str, list[dict[str, object]]]:
    """Merge incoming metrics into existing results_by_date, upserting by (client, seller_id, content_type)."""
    merged_dates: dict[str, dict[tuple[str, str, str], dict[str, object]]] = defaultdict(dict)

    for source in (existing, incoming):
        for date_str, rows in (source or {}).items():
            for row in rows:
                key = (
                    str(row.get("client", "")).strip().lower(),
                    str(row.get("seller_id", "")).strip().lower(),
                    str(row.get("content_type", "")).strip().lower(),
                )
                merged_dates[date_str][key] = dict(row)

    result: dict[str, list[dict[str, object]]] = {}
    for date_str in sorted(merged_dates.keys()):
        rows = list(merged_dates[date_str].values())
        rows.sort(
            key=lambda r: (
                str(r.get("client", "")).lower(),
                str(r.get("seller_id", "")).lower(),
                0 if "live" in str(r.get("content_type", "")).lower() else 1,
                str(r.get("content_type", "")).lower(),
            )
        )
        result[date_str] = rows

    return result
