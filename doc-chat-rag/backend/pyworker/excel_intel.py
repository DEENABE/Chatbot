"""Deterministic Excel & CSV spreadsheet analytics for Chanakya AI Python worker.

Runs with openpyxl/pandas when available, with automatic pure-stdlib OOXML/CSV
fallback so formula auditing, sheet metadata, statistical profiling, anomaly
detection, and deterministic query execution stay 100% functional offline.
"""

from __future__ import annotations

import math
import statistics
from collections import defaultdict
from pathlib import Path
from typing import Any

FORMULA_ERROR_TOKENS = {"#DIV/0!", "#REF!", "#NAME?", "#VALUE!", "#N/A", "#NUM!", "#NULL!"}


def _to_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return float(val) if math.isfinite(val) else None
    text = str(val).strip().replace(",", "")
    if not text or text.startswith("#"):
        return None
    for prefix in ("INR", "Rs.", "Rs", "₹", "$", "USD", "EUR"):
        if text.startswith(prefix):
            text = text[len(prefix) :].strip()
    if text.endswith("%"):
        text = text[:-1].strip()
    try:
        num = float(text)
        return num if math.isfinite(num) else None
    except ValueError:
        return None


def _col_letter(idx: int) -> str:
    n = idx + 1
    out = ""
    while n > 0:
        n, rem = divmod(n - 1, 26)
        out = chr(65 + rem) + out
    return out


def _audit_formulas(formulas: list[dict[str, Any]], tables: list[dict[str, Any]]) -> dict[str, Any]:
    error_cells: list[dict[str, Any]] = []
    by_sheet: dict[str, int] = defaultdict(int)
    for f in formulas:
        sheet = f.get("sheet") or "Sheet1"
        by_sheet[sheet] += 1
        val = str(f.get("value") or "").strip()
        if any(err in val for err in FORMULA_ERROR_TOKENS):
            error_cells.append({
                "sheet": sheet,
                "ref": f.get("ref"),
                "formula": f.get("formula"),
                "error": val,
            })

    # Also scan cell values for formula error strings even if formula expression wasn't cached
    seen_refs = {(e.get("sheet"), e.get("ref")) for e in error_cells}
    for tbl in tables:
        sheet = tbl.get("name") or "Sheet1"
        for r_idx, row in enumerate(tbl.get("rows") or [], start=2):
            for c_idx, cell in enumerate(row):
                s = str(cell or "").strip()
                if s in FORMULA_ERROR_TOKENS:
                    ref = f"{_col_letter(c_idx)}{r_idx}"
                    if (sheet, ref) not in seen_refs:
                        error_cells.append({"sheet": sheet, "ref": ref, "formula": None, "error": s})

    return {
        "totalFormulas": len(formulas),
        "formulasBySheet": dict(by_sheet),
        "errorCount": len(error_cells),
        "errors": error_cells[:100],
        "formulas": formulas[:200],
    }


def _detect_outliers(tables: list[dict[str, Any]], z_threshold: float = 2.2) -> list[dict[str, Any]]:
    anomalies: list[dict[str, Any]] = []
    for tbl in tables:
        sheet = tbl.get("name") or "Sheet1"
        headers = tbl.get("headers") or []
        rows = tbl.get("rows") or []
        for c_idx, col_name in enumerate(headers):
            points: list[tuple[int, float]] = []
            for r_idx, row in enumerate(rows):
                if c_idx >= len(row):
                    continue
                val = _to_float(row[c_idx])
                if val is not None:
                    points.append((r_idx, val))
            if len(points) < 5:
                continue
            vals = [v for _, v in points]
            mean = statistics.mean(vals)
            stdev = statistics.pstdev(vals)
            median = statistics.median(vals)
            abs_devs = [abs(v - median) for v in vals]
            mad = statistics.median(abs_devs)

            for r_idx, val in points:
                std_z = ((val - mean) / stdev) if stdev > 1e-12 else 0.0
                # Modified Z-score (Iglewicz & Hoaglin MAD) resists masking by extreme outliers
                mod_z = (0.6745 * (val - median) / mad) if mad > 1e-12 else 0.0
                score = mod_z if abs(mod_z) > abs(std_z) and abs(mad) > 1e-12 else std_z
                if abs(std_z) >= z_threshold or abs(mod_z) >= 3.5:
                    anomalies.append({
                        "sheet": sheet,
                        "row": r_idx + 2,
                        "column": col_name,
                        "cellRef": f"{_col_letter(c_idx)}{r_idx + 2}",
                        "value": val,
                        "mean": round(mean, 4),
                        "median": round(median, 4),
                        "zScore": round(score, 3),
                        "direction": "high" if (val - median) >= 0 else "low",
                    })
    anomalies.sort(key=lambda a: abs(a["zScore"]), reverse=True)
    return anomalies[:100]


def _resolve_col(headers: list[str], target: str | None) -> int:
    if not target or not headers:
        return -1
    clean = str(target).strip().lower()
    for i, h in enumerate(headers):
        if str(h).strip().lower() == clean:
            return i
    for i, h in enumerate(headers):
        if clean in str(h).strip().lower():
            return i
    return -1


def _matches_where(row: list[Any], headers: list[str], where: dict[str, Any] | None) -> bool:
    if not where:
        return True
    col_idx = _resolve_col(headers, where.get("column"))
    if col_idx < 0 or col_idx >= len(row):
        return False
    cell = row[col_idx]
    op = str(where.get("op") or "eq").lower()
    expected = where.get("value")
    if op in {"eq", "equals", "="}:
        return str(cell or "").strip().lower() == str(expected or "").strip().lower()
    if op == "contains":
        return str(expected or "").strip().lower() in str(cell or "").strip().lower()
    num_cell = _to_float(cell)
    num_exp = _to_float(expected)
    if num_cell is None or num_exp is None:
        return False
    if op in {"gt", ">"}:
        return num_cell > num_exp
    if op in {"gte", ">="}:
        return num_cell >= num_exp
    if op in {"lt", "<"}:
        return num_cell < num_exp
    if op in {"lte", "<="}:
        return num_cell <= num_exp
    return False


def _execute_operations(tables: list[dict[str, Any]], operations: list[dict[str, Any]]) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    for op_spec in operations or []:
        op = str(op_spec.get("op") or "").lower()
        sheet_name = op_spec.get("sheet")
        tbl = next(
            (t for t in tables if not sheet_name or str(t.get("name", "")).lower() == str(sheet_name).lower()),
            tables[0] if tables else None,
        )
        if not tbl:
            results.append({"op": op, "error": "Target sheet not found"})
            continue
        headers = tbl.get("headers") or []
        rows = [r for r in (tbl.get("rows") or []) if _matches_where(r, headers, op_spec.get("where"))]

        if op == "count":
            results.append({"op": op, "sheet": tbl.get("name"), "value": len(rows)})
            continue

        col_idx = _resolve_col(headers, op_spec.get("column"))
        if col_idx < 0:
            results.append({"op": op, "sheet": tbl.get("name"), "error": f"Column not found: {op_spec.get('column')}"})
            continue

        if op in {"sum", "avg", "mean", "min", "max"}:
            nums = [v for r in rows if c_idx_valid(col_idx, r) and (v := _to_float(r[col_idx])) is not None]
            if not nums:
                results.append({"op": op, "sheet": tbl.get("name"), "column": headers[col_idx], "value": None, "count": 0})
                continue
            val = (
                sum(nums) if op == "sum"
                else statistics.mean(nums) if op in {"avg", "mean"}
                else min(nums) if op == "min"
                else max(nums)
            )
            results.append({
                "op": op,
                "sheet": tbl.get("name"),
                "column": headers[col_idx],
                "value": round(val, 6),
                "count": len(nums),
            })
        elif op == "group_by":
            grp_idx = _resolve_col(headers, op_spec.get("groupBy"))
            if grp_idx < 0:
                results.append({"op": op, "error": f"Group column not found: {op_spec.get('groupBy')}"})
                continue
            agg = str(op_spec.get("agg") or "sum").lower()
            buckets: dict[str, list[float]] = defaultdict(list)
            counts: dict[str, int] = defaultdict(int)
            for r in rows:
                key = str(r[grp_idx] if grp_idx < len(r) else "").strip() or "(blank)"
                counts[key] += 1
                num = _to_float(r[col_idx]) if col_idx < len(r) else None
                if num is not None:
                    buckets[key].append(num)
            groups = []
            for key, cnt in counts.items():
                vals = buckets.get(key, [])
                agg_val = (
                    cnt if agg == "count"
                    else round(sum(vals), 6) if agg == "sum" and vals
                    else round(statistics.mean(vals), 6) if agg in {"avg", "mean"} and vals
                    else round(max(vals), 6) if agg == "max" and vals
                    else round(min(vals), 6) if agg == "min" and vals
                    else 0
                )
                groups.append({"group": key, "count": cnt, "value": agg_val})
            groups.sort(key=lambda g: g["value"], reverse=True)
            results.append({
                "op": op,
                "sheet": tbl.get("name"),
                "groupBy": headers[grp_idx],
                "column": headers[col_idx],
                "agg": agg,
                "groups": groups[:50],
            })
        elif op == "top_n":
            limit = max(1, min(100, int(op_spec.get("limit") or 5)))
            desc = op_spec.get("order", "desc").lower() != "asc"
            scored = []
            for idx, r in enumerate(rows):
                num = _to_float(r[col_idx]) if col_idx < len(r) else None
                if num is not None:
                    scored.append((num, idx, dict(zip(headers, r))))
            scored.sort(key=lambda x: x[0], reverse=desc)
            results.append({
                "op": op,
                "sheet": tbl.get("name"),
                "column": headers[col_idx],
                "rows": [item[2] for item in scored[:limit]],
            })
        else:
            results.append({"op": op, "error": f"Unsupported operation: {op}"})
    return results


def c_idx_valid(col_idx: int, row: list[Any]) -> bool:
    return 0 <= col_idx < len(row)


def analyze_spreadsheet_payload(
    parsed: dict[str, Any],
    *,
    sheets_filter: list[str] | None = None,
    operations: list[dict[str, Any]] | None = None,
    z_threshold: float = 2.2,
) -> dict[str, Any]:
    tables = parsed.get("tables") or []
    meta = parsed.get("metadata") or {}
    sheets_meta = meta.get("sheets") or []
    formulas = meta.get("formulas") or []

    if sheets_filter:
        allowed = {str(s).strip().lower() for s in sheets_filter}
        tables = [t for t in tables if str(t.get("name", "")).strip().lower() in allowed]
        sheets_meta = [s for s in sheets_meta if str(s.get("name", "")).strip().lower() in allowed]

    column_profiles: list[dict[str, Any]] = []
    for tbl in tables:
        sheet = tbl.get("name") or "Sheet1"
        headers = tbl.get("headers") or []
        rows = tbl.get("rows") or []
        cols_summary = []
        for c_idx, col_name in enumerate(headers):
            raw_vals = [r[c_idx] if c_idx < len(r) else "" for r in rows]
            missing = sum(1 for v in raw_vals if str(v or "").strip() == "")
            nums = [n for v in raw_vals if (n := _to_float(v)) is not None]
            col_entry: dict[str, Any] = {
                "name": col_name,
                "nonEmpty": len(raw_vals) - missing,
                "missing": missing,
                "unique": len({str(v).strip() for v in raw_vals if str(v or "").strip() != ""}),
            }
            if nums:
                col_entry["numeric"] = {
                    "count": len(nums),
                    "sum": round(sum(nums), 6),
                    "mean": round(statistics.mean(nums), 6),
                    "min": round(min(nums), 6),
                    "max": round(max(nums), 6),
                }
            cols_summary.append(col_entry)
        column_profiles.append({
            "sheet": sheet,
            "rows": len(rows),
            "columns": len(headers),
            "columnProfiles": cols_summary,
        })

    return {
        "extractionMethod": parsed.get("extractionMethod"),
        "sheets": sheets_meta,
        "sheetProfiles": column_profiles,
        "formulaAudit": _audit_formulas(formulas, tables),
        "anomalies": _detect_outliers(tables, z_threshold=z_threshold),
        "operationResults": _execute_operations(tables, operations or []),
    }
