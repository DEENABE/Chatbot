"""Chanakya AI local offline Python document worker (stdio JSON-RPC).

Reads newline-delimited JSON-RPC requests from stdin and writes newline-delimited
JSON responses to stdout. Zero outbound network access. Automatically activates
rich Python libraries (pypdfium2, pdfplumber, rapidocr-onnxruntime, docling,
python-docx, openpyxl, pandas, python-pptx, reportlab) when installed while
retaining stdlib OOXML/CSV/JSON/HTML/XML/TXT intelligence out of the box.
"""

from __future__ import annotations

import csv
import html.parser
import importlib
import io
import json
import os
import posixpath
import re
import statistics
import sys
import traceback
import zipfile
from collections import Counter
from pathlib import Path
from typing import Any

# Ensure sibling imports work cleanly whether launched via `python worker.py` or `-m`
_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

from security import (  # noqa: E402
    WorkerSecurityError,
    bound_pillow_pixels,
    parse_xml_safe,
    validate_file_path,
    validate_zip_container,
)

WORKER_VERSION = "2.0.0-phase1"


def probe_capabilities() -> dict[str, Any]:
    """Inspect installed optional offline libraries without triggering network I/O."""
    modules = (
        "pypdfium2",
        "pdfplumber",
        "pypdf",
        "rapidocr_onnxruntime",
        "onnxruntime",
        "PIL",
        "docx",
        "openpyxl",
        "pandas",
        "pptx",
        "reportlab",
        "defusedxml",
        "docling",
    )
    available: dict[str, bool] = {}
    for mod in modules:
        try:
            available[mod] = importlib.util.find_spec(mod) is not None
        except Exception:
            available[mod] = False

    return {
        "workerVersion": WORKER_VERSION,
        "pythonVersion": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "offline": True,
        "libraries": available,
        "capabilities": {
            "pdfNative": available["pypdfium2"] or available["pdfplumber"] or available["pypdf"],
            "pdfOcr": available["rapidocr_onnxruntime"] and (available["pypdfium2"] or available["PIL"]),
            "docling": available["docling"],
            "docx": True,
            "xlsx": True,
            "pptx": True,
            "csv": True,
            "json": True,
            "htmlXml": True,
        },
    }


def _clean_text(value: str | None) -> str:
    if not value:
        return ""
    return re.sub(r"\s+", " ", value).strip()


def _infer_scalar_type(value: str) -> str:
    text = value.strip()
    if text == "" or text.lower() in {"null", "none", "na", "n/a", "nan"}:
        return "null"
    if text.lower() in {"true", "false", "yes", "no"}:
        return "boolean"
    cleaned = text.replace(",", "")
    if re.fullmatch(r"[-+]?\d+", cleaned):
        return "integer"
    if re.fullmatch(r"[-+]?(?:\d*\.\d+|\d+\.\d*)(?:[eE][-+]?\d+)?", cleaned):
        return "number"
    if re.fullmatch(r"\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?)?", text):
        return "date"
    return "string"


def _col_letter(idx: int) -> str:
    n = idx + 1
    out = ""
    while n > 0:
        n, rem = divmod(n - 1, 26)
        out = chr(65 + rem) + out
    return out


# ---------------------------------------------------------------------------
# PDF Parser (pypdfium2 + pdfplumber + rapidocr / optional docling)
# ---------------------------------------------------------------------------

def _detect_repeated_margin(lines_per_page: list[list[str]], position: str) -> set[str]:
    """Detect repeated header or footer text across >= 40% of pages."""
    if len(lines_per_page) < 3:
        return set()
    counts: Counter[str] = Counter()
    for page_lines in lines_per_page:
        if not page_lines:
            continue
        candidate = page_lines[0] if position == "top" else page_lines[-1]
        norm = re.sub(r"\b\d+\b", "#", candidate.strip())
        if 3 <= len(norm) <= 120:
            counts[norm] += 1
    threshold = max(2, int(len(lines_per_page) * 0.4))
    return {k for k, v in counts.items() if v >= threshold}


def _classify_heading(line: str) -> tuple[bool, int]:
    stripped = line.strip()
    if not stripped or len(stripped) > 140:
        return False, 0
    if re.match(r"^(chapter|section|article|part|appendix)\s+[\dIVXA-Z]+", stripped, re.I):
        return True, 1
    m = re.match(r"^(\d+(?:\.\d+){0,3})[\.\)\s]+[A-Z]", stripped)
    if m and not stripped.endswith("."):
        level = min(4, m.group(1).count(".") + 1)
        return True, level
    if stripped.isupper() and 4 <= len(stripped) <= 80 and any(c.isalpha() for c in stripped):
        return True, 2
    return False, 0


def parse_pdf_file(path: Path, options: dict[str, Any]) -> dict[str, Any]:
    caps = probe_capabilities()["libraries"]
    max_pages = int(options.get("maxPages") or 2000)
    enable_ocr = options.get("ocr", True) is not False

    pages: list[dict[str, Any]] = []
    elements: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    figures: list[dict[str, Any]] = []
    warnings: list[str] = []

    if caps.get("docling") and options.get("preferDocling"):
        try:
            from docling.document_converter import DocumentConverter  # type: ignore
            conv = DocumentConverter()
            result = conv.convert(str(path))
            exported = result.document.export_to_dict()
            return {
                "extractionMethod": "pyworker-docling",
                "pageCount": len(exported.get("pages", {})),
                "docling": exported,
                "pages": [],
                "elements": [],
                "tables": [],
                "figures": [],
                "text": result.document.export_to_markdown(),
                "warnings": warnings,
            }
        except Exception as exc:
            warnings.append(f"Docling conversion fell back to native PDF pipeline: {exc}")

    # Native PDF pipeline via pdfplumber / pypdfium2 / pypdf
    ocr_engine = None
    if enable_ocr and caps.get("rapidocr_onnxruntime"):
        try:
            from rapidocr_onnxruntime import RapidOCR  # type: ignore

            use_cuda = False
            use_dml = False
            try:
                import onnxruntime as ort  # type: ignore

                providers = set(ort.get_available_providers() or [])
                use_cuda = "CUDAExecutionProvider" in providers
                use_dml = (not use_cuda) and ("DmlExecutionProvider" in providers)
            except Exception:
                pass
            if use_cuda:
                try:
                    ocr_engine = RapidOCR(det_use_cuda=True, cls_use_cuda=True, rec_use_cuda=True)
                except Exception:
                    ocr_engine = RapidOCR()
            elif use_dml:
                try:
                    ocr_engine = RapidOCR(det_use_dml=True, cls_use_dml=True, rec_use_dml=True)
                except Exception:
                    ocr_engine = RapidOCR()
            else:
                ocr_engine = RapidOCR()
        except Exception as exc:
            warnings.append(f"RapidOCR init failed: {exc}")

    raw_page_lines: list[list[str]] = []
    reading_order = 0

    if caps.get("pdfplumber"):
        import pdfplumber  # type: ignore
        with pdfplumber.open(str(path)) as pdf:
            total = min(len(pdf.pages), max_pages)
            for idx in range(total):
                p = pdf.pages[idx]
                pno = idx + 1
                txt = p.extract_text() or ""
                lines = [ln.strip() for ln in txt.splitlines() if ln.strip()]
                raw_page_lines.append(lines)
                is_scanned = len(_clean_text(txt)) < 25
                ocr_applied = False
                ocr_conf = None

                if is_scanned and ocr_engine is not None and caps.get("pypdfium2"):
                    try:
                        import pypdfium2 as pdfium  # type: ignore
                        bound_pillow_pixels()
                        doc = pdfium.PdfDocument(str(path))
                        bitmap = doc[idx].render(scale=2.0)
                        pil_img = bitmap.to_pil()
                        ocr_res, _ = ocr_engine(pil_img)
                        doc.close()
                        if ocr_res:
                            ocr_applied = True
                            ocr_lines = [entry[1] for entry in ocr_res if len(entry) >= 2 and entry[1]]
                            confs = [float(entry[2]) for entry in ocr_res if len(entry) >= 3 and entry[2] is not None]
                            ocr_conf = round(sum(confs) / len(confs) * 100, 1) if confs else None
                            lines = ocr_lines
                            txt = "\n".join(lines)
                    except Exception as exc:
                        warnings.append(f"OCR page {pno} failed: {exc}")

                # Extract tables deterministically via pdfplumber geometry
                extracted_tables = p.extract_tables() or []
                for t_idx, rows in enumerate(extracted_tables):
                    clean_rows = [[_clean_text(c) if c is not None else "" for c in row] for row in rows if row]
                    if clean_rows:
                        tbl_id = f"pdf-p{pno}-t{t_idx + 1}"
                        tables.append({
                            "id": tbl_id,
                            "name": f"Page {pno} Table {t_idx + 1}",
                            "pageNumber": pno,
                            "headers": clean_rows[0],
                            "rows": clean_rows[1:],
                        })
                        reading_order += 1
                        elements.append({
                            "elementId": tbl_id,
                            "type": "table",
                            "pageNumber": pno,
                            "readingOrder": reading_order,
                            "text": "\n".join(" | ".join(r) for r in clean_rows),
                        })

                img_count = len(getattr(p, "images", []) or [])
                for i_idx, img in enumerate(getattr(p, "images", []) or []):
                    figures.append({
                        "id": f"pdf-p{pno}-fig{i_idx + 1}",
                        "pageNumber": pno,
                        "bbox": {
                            "x0": img.get("x0", 0),
                            "y0": img.get("top", 0),
                            "x1": img.get("x1", 0),
                            "y1": img.get("bottom", 0),
                        },
                        "width": img.get("width"),
                        "height": img.get("height"),
                    })

                pages.append({
                    "pageNumber": pno,
                    "width": float(p.width or 0),
                    "height": float(p.height or 0),
                    "text": txt,
                    "isScanned": is_scanned,
                    "ocrApplied": ocr_applied,
                    "ocrConfidence": ocr_conf,
                    "imageCount": img_count,
                })

                # Word/line blocks + heading classification
                words = p.extract_words() or []
                page_bbox = (
                    {"x0": min(w["x0"] for w in words), "y0": min(w["top"] for w in words),
                     "x1": max(w["x1"] for w in words), "y1": max(w["bottom"] for w in words)}
                    if words else None
                )
                for line in lines:
                    reading_order += 1
                    is_h, level = _classify_heading(line)
                    elements.append({
                        "elementId": f"el-{reading_order}",
                        "type": "heading" if is_h else "paragraph",
                        "level": level if is_h else None,
                        "pageNumber": pno,
                        "readingOrder": reading_order,
                        "bbox": page_bbox if is_h else None,
                        "text": line,
                    })

        method = "pyworker-pdfplumber+rapidocr" if any(p["ocrApplied"] for p in pages) else "pyworker-pdfplumber"
    elif caps.get("pypdf"):
        from pypdf import PdfReader  # type: ignore
        reader = PdfReader(str(path))
        total = min(len(reader.pages), max_pages)
        for idx in range(total):
            p = reader.pages[idx]
            pno = idx + 1
            txt = p.extract_text() or ""
            lines = [ln.strip() for ln in txt.splitlines() if ln.strip()]
            raw_page_lines.append(lines)
            box = p.mediabox
            pages.append({
                "pageNumber": pno,
                "width": float(box.width) if box else 0.0,
                "height": float(box.height) if box else 0.0,
                "text": txt,
                "isScanned": len(_clean_text(txt)) < 25,
                "ocrApplied": False,
                "ocrConfidence": None,
                "imageCount": len(getattr(p, "images", []) or []),
            })
            for line in lines:
                reading_order += 1
                is_h, level = _classify_heading(line)
                elements.append({
                    "elementId": f"el-{reading_order}",
                    "type": "heading" if is_h else "paragraph",
                    "level": level if is_h else None,
                    "pageNumber": pno,
                    "readingOrder": reading_order,
                    "text": line,
                })
        method = "pyworker-pypdf"
    else:
        return {
            "extractionMethod": "unavailable",
            "fallbackRecommended": True,
            "reason": "No Python PDF parser installed (install pdfplumber/pypdfium2/pypdf); use Node fallback",
            "pages": [],
            "elements": [],
            "tables": [],
            "figures": [],
            "warnings": ["Python PDF libraries unavailable; caller should fall back to Node parser"],
        }

    # Tag repeated headers/footers across pages
    headers = _detect_repeated_margin(raw_page_lines, "top")
    footers = _detect_repeated_margin(raw_page_lines, "bottom")
    for idx, page in enumerate(pages):
        lines = raw_page_lines[idx] if idx < len(raw_page_lines) else []
        if lines and re.sub(r"\b\d+\b", "#", lines[0].strip()) in headers:
            page["header"] = lines[0].strip()
        if lines and re.sub(r"\b\d+\b", "#", lines[-1].strip()) in footers:
            page["footer"] = lines[-1].strip()

    full_text = "\n\n".join(f"[Page {p['pageNumber']}]\n{p['text']}" for p in pages if p["text"].strip())
    return {
        "extractionMethod": method,
        "pageCount": len(pages),
        "pages": pages,
        "elements": elements,
        "tables": tables,
        "figures": figures,
        "text": full_text,
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# DOCX Parser (python-docx OR pure-stdlib OOXML fallback)
# ---------------------------------------------------------------------------

def parse_docx_file(path: Path) -> dict[str, Any]:
    validate_zip_container(path)
    ns = {
        "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
        "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
        "rel": "http://schemas.openxmlformats.org/package/2006/relationships",
    }

    elements: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    hyperlinks: list[dict[str, str]] = []
    headers_text: list[str] = []
    footers_text: list[str] = []
    images: list[dict[str, Any]] = []
    sections: list[dict[str, Any]] = []
    reading_order = 0
    method = "pyworker-ooxml-stdlib"

    with zipfile.ZipFile(path, "r") as zf:
        names = set(zf.namelist())
        # Inventory embedded images
        for member in sorted(names):
            if member.startswith("word/media/") and not member.endswith("/"):
                info = zf.getinfo(member)
                images.append({
                    "name": posixpath.basename(member),
                    "archivePath": member,
                    "bytes": info.file_size,
                })

        # Extract relationship hyperlinks
        rels_map: dict[str, str] = {}
        if "word/_rels/document.xml.rels" in names:
            rels_root = parse_xml_safe(zf.read("word/_rels/document.xml.rels"))
            for rel in rels_root:
                rid = rel.attrib.get("Id")
                target = rel.attrib.get("Target")
                rtype = rel.attrib.get("Type", "")
                if rid and target and "hyperlink" in rtype.lower():
                    rels_map[rid] = target

        # Headers & footers
        for member in sorted(names):
            if re.fullmatch(r"word/header\d*\.xml", member):
                root = parse_xml_safe(zf.read(member))
                txt = _clean_text(" ".join(t.text or "" for t in root.findall(".//w:t", ns)))
                if txt:
                    headers_text.append(txt)
            elif re.fullmatch(r"word/footer\d*\.xml", member):
                root = parse_xml_safe(zf.read(member))
                txt = _clean_text(" ".join(t.text or "" for t in root.findall(".//w:t", ns)))
                if txt:
                    footers_text.append(txt)

        if "word/document.xml" in names:
            doc_root = parse_xml_safe(zf.read("word/document.xml"))
            body = doc_root.find("w:body", ns)
            if body is not None:
                for child in list(body):
                    tag = child.tag.split("}")[-1]
                    if tag == "p":
                        pstyle = child.find("./w:pPr/w:pStyle", ns)
                        style_val = pstyle.attrib.get(f"{{{ns['w']}}}val", "") if pstyle is not None else ""
                        num_pr = child.find("./w:pPr/w:numPr", ns)
                        is_list = num_pr is not None

                        # Collect hyperlink anchors inside paragraph
                        for hl in child.findall(".//w:hyperlink", ns):
                            rid = hl.attrib.get(f"{{{ns['r']}}}id", "")
                            hl_text = _clean_text(" ".join(t.text or "" for t in hl.findall(".//w:t", ns)))
                            if rid in rels_map:
                                hyperlinks.append({"text": hl_text, "url": rels_map[rid]})

                        text = _clean_text("".join(t.text or "" for t in child.findall(".//w:t", ns)))
                        if not text:
                            continue
                        reading_order += 1
                        h_match = re.match(r"^(?:Heading|Titre|Title)\s*(\d)?$", style_val, re.I)
                        if h_match:
                            level = 1 if style_val.lower() == "title" else int(h_match.group(1) or 1)
                            sections.append({"title": text, "level": level, "readingOrder": reading_order})
                            elements.append({
                                "elementId": f"el-{reading_order}",
                                "type": "heading",
                                "level": level,
                                "style": style_val,
                                "readingOrder": reading_order,
                                "text": text,
                            })
                        elif is_list:
                            elements.append({
                                "elementId": f"el-{reading_order}",
                                "type": "list_item",
                                "style": style_val,
                                "readingOrder": reading_order,
                                "text": text,
                            })
                        else:
                            elements.append({
                                "elementId": f"el-{reading_order}",
                                "type": "paragraph",
                                "style": style_val,
                                "readingOrder": reading_order,
                                "text": text,
                            })
                    elif tag == "tbl":
                        rows_matrix: list[list[str]] = []
                        for tr in child.findall("./w:tr", ns):
                            row_cells: list[str] = []
                            for tc in tr.findall("./w:tc", ns):
                                cell_text = _clean_text(" ".join(t.text or "" for t in tc.findall(".//w:t", ns)))
                                row_cells.append(cell_text)
                            if row_cells:
                                rows_matrix.append(row_cells)
                        if rows_matrix:
                            tbl_id = f"docx-t{len(tables) + 1}"
                            tables.append({
                                "id": tbl_id,
                                "name": f"Document Table {len(tables) + 1}",
                                "headers": rows_matrix[0],
                                "rows": rows_matrix[1:],
                            })
                            reading_order += 1
                            elements.append({
                                "elementId": tbl_id,
                                "type": "table",
                                "readingOrder": reading_order,
                                "text": "\n".join(" | ".join(r) for r in rows_matrix),
                            })

    full_text = "\n\n".join(el["text"] for el in elements if el.get("text"))
    return {
        "extractionMethod": method,
        "pageCount": 1,
        "elements": elements,
        "sections": sections,
        "tables": tables,
        "images": images,
        "metadata": {
            "headers": headers_text,
            "footers": footers_text,
            "hyperlinks": hyperlinks,
            "imageCount": len(images),
        },
        "text": full_text,
        "warnings": [],
    }


# ---------------------------------------------------------------------------
# XLSX Parser (openpyxl / stdlib OOXML fallback with formulas + merges + hidden + charts)
# ---------------------------------------------------------------------------

def parse_xlsx_file(path: Path) -> dict[str, Any]:
    validate_zip_container(path)
    caps = probe_capabilities()["libraries"]
    sheets_meta: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    elements: list[dict[str, Any]] = []
    formulas: list[dict[str, Any]] = []
    reading_order = 0

    if caps.get("openpyxl"):
        import openpyxl  # type: ignore
        wb_val = openpyxl.load_workbook(str(path), data_only=True, read_only=False)
        wb_f = openpyxl.load_workbook(str(path), data_only=False, read_only=False)
        method = "pyworker-openpyxl"
        for s_name in wb_val.sheetnames:
            ws_v = wb_val[s_name]
            ws_f = wb_f[s_name]
            hidden_rows = [idx for idx, dim in ws_v.row_dimensions.items() if dim.hidden]
            hidden_cols = [col for col, dim in ws_v.column_dimensions.items() if dim.hidden]
            merged = [str(rng) for rng in ws_v.merged_cells.ranges]
            charts_count = len(getattr(ws_v, "_charts", []) or [])

            matrix: list[list[Any]] = []
            for r_idx, row in enumerate(ws_v.iter_rows(values_only=False), start=1):
                row_vals: list[Any] = []
                for c_idx, cell in enumerate(row, start=1):
                    f_cell = ws_f.cell(row=r_idx, column=c_idx)
                    raw_f = f_cell.value
                    if isinstance(raw_f, str) and raw_f.startswith("="):
                        formulas.append({
                            "sheet": s_name,
                            "ref": f"{_col_letter(c_idx - 1)}{r_idx}",
                            "formula": raw_f,
                            "value": cell.value,
                        })
                    row_vals.append("" if cell.value is None else str(cell.value))
                if any(v != "" for v in row_vals):
                    matrix.append(row_vals)

            sheets_meta.append({
                "name": s_name,
                "state": ws_v.sheet_state,
                "rowCount": len(matrix),
                "mergedCells": merged,
                "hiddenRows": hidden_rows[:100],
                "hiddenColumns": hidden_cols[:100],
                "chartCount": charts_count,
            })
            if matrix:
                tbl_id = f"xlsx-{len(tables) + 1}"
                tables.append({"id": tbl_id, "name": s_name, "headers": matrix[0], "rows": matrix[1:]})
                reading_order += 1
                elements.append({
                    "elementId": tbl_id,
                    "type": "sheet",
                    "sheet": s_name,
                    "readingOrder": reading_order,
                    "text": f"Sheet {s_name}\n" + "\n".join(" | ".join(r) for r in matrix[:500]),
                })
        wb_val.close()
        wb_f.close()
    else:
        # Pure stdlib OOXML spreadsheet extractor preserving formulas, merges, hidden states, charts
        method = "pyworker-xlsx-ooxml-stdlib"
        ns_main = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
                   "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
        with zipfile.ZipFile(path, "r") as zf:
            names = set(zf.namelist())
            shared_strings: list[str] = []
            if "xl/sharedStrings.xml" in names:
                ss_root = parse_xml_safe(zf.read("xl/sharedStrings.xml"))
                for si in ss_root.findall("s:si", ns_main):
                    shared_strings.append("".join(t.text or "" for t in si.findall(".//s:t", ns_main)))

            chart_files = sorted(n for n in names if n.startswith("xl/charts/chart") and n.endswith(".xml"))
            sheet_entries: list[tuple[str, str, str]] = []
            if "xl/workbook.xml" in names:
                wb_root = parse_xml_safe(zf.read("xl/workbook.xml"))
                rels_map: dict[str, str] = {}
                if "xl/_rels/workbook.xml.rels" in names:
                    rel_root = parse_xml_safe(zf.read("xl/_rels/workbook.xml.rels"))
                    for rel in rel_root:
                        rels_map[rel.attrib.get("Id", "")] = rel.attrib.get("Target", "")
                for sh in wb_root.findall(".//s:sheet", ns_main):
                    sname = sh.attrib.get("name", "Sheet")
                    state = sh.attrib.get("state", "visible")
                    rid = sh.attrib.get(f"{{{ns_main['r']}}}id", "")
                    target = rels_map.get(rid, "").lstrip("/")
                    if target and not target.startswith("xl/"):
                        target = f"xl/{target}"
                    if target in names:
                        sheet_entries.append((sname, state, target))

            for idx, (sname, state, target) in enumerate(sheet_entries):
                root = parse_xml_safe(zf.read(target))
                merged = [mc.attrib.get("ref", "") for mc in root.findall(".//s:mergeCell", ns_main) if mc.attrib.get("ref")]
                hidden_rows: list[int] = []
                matrix: list[list[str]] = []
                for row_el in root.findall(".//s:sheetData/s:row", ns_main):
                    r_num = int(row_el.attrib.get("r") or (len(matrix) + 1))
                    if row_el.attrib.get("hidden") in {"1", "true"}:
                        hidden_rows.append(r_num)
                    row_cells: dict[int, str] = {}
                    max_col = -1
                    for c_el in row_el.findall("s:c", ns_main):
                        ref = c_el.attrib.get("r", "")
                        col_letters = re.match(r"([A-Z]+)", ref)
                        if col_letters:
                            c_idx = 0
                            for ch in col_letters.group(1):
                                c_idx = c_idx * 26 + (ord(ch) - 64)
                            c_idx -= 1
                        else:
                            c_idx = max_col + 1
                        max_col = max(max_col, c_idx)
                        ctype = c_el.attrib.get("t", "")
                        f_el = c_el.find("s:f", ns_main)
                        v_el = c_el.find("s:v", ns_main)
                        is_el = c_el.find("s:is", ns_main)
                        val = ""
                        if ctype == "s" and v_el is not None and v_el.text is not None:
                            si_idx = int(v_el.text)
                            val = shared_strings[si_idx] if 0 <= si_idx < len(shared_strings) else ""
                        elif ctype == "inlineStr" and is_el is not None:
                            val = "".join(t.text or "" for t in is_el.findall(".//s:t", ns_main))
                        elif v_el is not None and v_el.text is not None:
                            val = v_el.text
                        if f_el is not None and f_el.text:
                            formulas.append({"sheet": sname, "ref": ref, "formula": f"={f_el.text}", "value": val})
                        row_cells[c_idx] = val
                    if max_col >= 0:
                        matrix.append([row_cells.get(ci, "") for ci in range(max_col + 1)])

                sheets_meta.append({
                    "name": sname,
                    "state": state,
                    "rowCount": len(matrix),
                    "mergedCells": merged,
                    "hiddenRows": hidden_rows[:100],
                    "chartCount": len(chart_files) if idx == 0 else 0,
                })
                if matrix:
                    tbl_id = f"xlsx-{len(tables) + 1}"
                    tables.append({"id": tbl_id, "name": sname, "headers": matrix[0], "rows": matrix[1:]})
                    reading_order += 1
                    elements.append({
                        "elementId": tbl_id,
                        "type": "sheet",
                        "sheet": sname,
                        "readingOrder": reading_order,
                        "text": f"Sheet {s_name if False else sname}\n" + "\n".join(" | ".join(r) for r in matrix[:500]),
                    })

    return {
        "extractionMethod": method,
        "pageCount": len(sheets_meta) or 1,
        "elements": elements,
        "tables": tables,
        "metadata": {"sheets": sheets_meta, "formulas": formulas[:500], "formulaCount": len(formulas)},
        "text": "\n\n".join(el["text"] for el in elements),
        "warnings": [],
    }


# ---------------------------------------------------------------------------
# PPTX Parser (OOXML safe XML inspector / python-pptx)
# ---------------------------------------------------------------------------

def parse_pptx_file(path: Path) -> dict[str, Any]:
    validate_zip_container(path)
    ns = {
        "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
        "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
        "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    }
    slides: list[dict[str, Any]] = []
    elements: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    images: list[dict[str, Any]] = []
    reading_order = 0

    with zipfile.ZipFile(path, "r") as zf:
        names = set(zf.namelist())
        for m in sorted(names):
            if m.startswith("ppt/media/") and not m.endswith("/"):
                images.append({"name": posixpath.basename(m), "archivePath": m, "bytes": zf.getinfo(m).file_size})

        slide_files = sorted(
            (n for n in names if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)),
            key=lambda s: int(re.search(r"(\d+)", s).group(1)),
        )
        for idx, sfile in enumerate(slide_files, start=1):
            root = parse_xml_safe(zf.read(sfile))
            title = ""
            body_texts: list[str] = []
            for sp in root.findall(".//p:sp", ns):
                ph = sp.find(".//p:ph", ns)
                ph_type = ph.attrib.get("type", "") if ph is not None else ""
                txt = _clean_text(" ".join(t.text or "" for t in sp.findall(".//a:t", ns)))
                if not txt:
                    continue
                if ph_type in {"title", "ctrTitle"} and not title:
                    title = txt
                else:
                    body_texts.append(txt)

            # Tables inside slide
            for tbl in root.findall(".//a:tbl", ns):
                matrix: list[list[str]] = []
                for tr in tbl.findall("./a:tr", ns):
                    row = [_clean_text(" ".join(t.text or "" for t in tc.findall(".//a:t", ns))) for tc in tr.findall("./a:tc", ns)]
                    if row:
                        matrix.append(row)
                if matrix:
                    tables.append({"id": f"pptx-s{idx}-t{len(tables) + 1}", "name": f"Slide {idx} Table", "slide": idx, "headers": matrix[0], "rows": matrix[1:]})

            # Speaker notes
            notes_text = ""
            notes_path = f"ppt/notesSlides/notesSlide{idx}.xml"
            if notes_path in names:
                nroot = parse_xml_safe(zf.read(notes_path))
                notes_text = _clean_text(" ".join(t.text or "" for t in nroot.findall(".//a:t", ns)))

            slides.append({
                "slideNumber": idx,
                "title": title or f"Slide {idx}",
                "body": body_texts,
                "notes": notes_text,
            })
            reading_order += 1
            elements.append({
                "elementId": f"slide-{idx}",
                "type": "slide",
                "pageNumber": idx,
                "readingOrder": reading_order,
                "text": "\n".join([f"# {title or f'Slide {idx}'}", *body_texts, *([f"Notes: {notes_text}"] if notes_text else [])]),
            })

    return {
        "extractionMethod": "pyworker-pptx-ooxml",
        "pageCount": len(slides),
        "slides": slides,
        "elements": elements,
        "tables": tables,
        "images": images,
        "metadata": {"slideCount": len(slides), "imageCount": len(images)},
        "text": "\n\n".join(el["text"] for el in elements),
        "warnings": [],
    }


# ---------------------------------------------------------------------------
# CSV & JSON & HTML & XML & Text Parsers
# ---------------------------------------------------------------------------

def parse_csv_file(path: Path) -> dict[str, Any]:
    text = path.read_text(encoding="utf-8", errors="replace")
    sample = text[:8192]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
    except csv.Error:
        dialect = csv.excel

    reader = csv.reader(io.StringIO(text), dialect)
    rows = [row for row in reader if any(cell.strip() != "" for cell in row)]
    if not rows:
        return {"extractionMethod": "pyworker-csv", "pageCount": 1, "tables": [], "elements": [], "metadata": {"rowCount": 0}, "text": "", "warnings": []}

    headers = [h.strip() or f"col_{i + 1}" for i, h in enumerate(rows[0])]
    data_rows = rows[1:]
    col_count = len(headers)
    seen_rows: set[tuple[str, ...]] = set()
    duplicates = 0
    col_stats: list[dict[str, Any]] = []

    norm_rows: list[list[str]] = []
    for r in data_rows:
        padded = [r[i].strip() if i < len(r) else "" for i in range(col_count)]
        t_row = tuple(padded)
        if t_row in seen_rows:
            duplicates += 1
        else:
            seen_rows.add(t_row)
        norm_rows.append(padded)

    for c_idx, col_name in enumerate(headers):
        values = [r[c_idx] for r in norm_rows]
        missing = sum(1 for v in values if v == "" or v.lower() in {"null", "none", "na", "n/a"})
        types = Counter(_infer_scalar_type(v) for v in values if v != "")
        dom_type = types.most_common(1)[0][0] if types else "null"
        stat: dict[str, Any] = {
            "name": col_name,
            "type": dom_type,
            "missingCount": missing,
            "uniqueCount": len({v for v in values if v != ""}),
        }
        nums: list[float] = []
        for v in values:
            try:
                if v != "" and _infer_scalar_type(v) in {"integer", "number"}:
                    nums.append(float(v.replace(",", "")))
            except ValueError:
                pass
        if nums:
            stat["min"] = min(nums)
            stat["max"] = max(nums)
            stat["sum"] = round(sum(nums), 6)
            stat["mean"] = round(statistics.mean(nums), 6)
        col_stats.append(stat)

    return {
        "extractionMethod": "pyworker-csv",
        "pageCount": 1,
        "tables": [{"id": "csv-1", "name": path.stem, "headers": headers, "rows": norm_rows[:5000]}],
        "elements": [{"elementId": "csv-1", "type": "table", "pageNumber": 1, "readingOrder": 1,
                      "text": "\n".join([" | ".join(headers), *[" | ".join(r) for r in norm_rows[:500]]])}],
        "metadata": {
            "rowCount": len(norm_rows),
            "columnCount": col_count,
            "duplicateRowCount": duplicates,
            "columns": col_stats,
        },
        "text": "\n".join([" | ".join(headers), *[" | ".join(r) for r in norm_rows[:1000]]]),
        "warnings": [],
    }


def _describe_json_schema(obj: Any, path_prefix: str = "$", depth: int = 0) -> dict[str, Any]:
    if depth > 12:
        return {"type": "max_depth"}
    if isinstance(obj, dict):
        return {
            "type": "object",
            "keys": list(obj.keys())[:100],
            "fields": {k: _describe_json_schema(v, f"{path_prefix}.{k}", depth + 1) for k, v in list(obj.items())[:50]},
        }
    if isinstance(obj, list):
        sample = obj[0] if obj else None
        return {
            "type": "array",
            "length": len(obj),
            "itemSchema": _describe_json_schema(sample, f"{path_prefix}[]", depth + 1) if sample is not None else None,
        }
    return {"type": type(obj).__name__}


def parse_json_file(path: Path) -> dict[str, Any]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    data = json.loads(raw)
    schema = _describe_json_schema(data)
    elements: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    relations: list[dict[str, str]] = []
    reading_order = 0

    def walk(node: Any, jpath: str, parent_id: str | None = None, depth: int = 0) -> None:
        nonlocal reading_order
        if depth > 8 or reading_order > 500:
            return
        if isinstance(node, list) and node and all(isinstance(it, dict) for it in node[:5]):
            keys = list({k for it in node[:50] for k in it.keys()})[:40]
            rows = [[json.dumps(it.get(k), ensure_ascii=False) if isinstance(it.get(k), (dict, list)) else str(it.get(k, "")) for k in keys] for it in node[:2000]]
            tid = f"json-tbl-{len(tables) + 1}"
            tables.append({"id": tid, "name": jpath, "headers": keys, "rows": rows})
            reading_order += 1
            elements.append({"elementId": tid, "type": "table", "readingOrder": reading_order,
                             "text": f"{jpath}: " + " | ".join(keys)})
        elif isinstance(node, dict):
            node_id = str(node.get("id") or node.get("name") or jpath)
            if parent_id and node_id != parent_id:
                relations.append({"source": parent_id, "relation": jpath.split(".")[-1], "target": node_id})
            kv_pairs = []
            for k, v in list(node.items())[:100]:
                if isinstance(v, (dict, list)):
                    walk(v, f"{jpath}.{k}", node_id, depth + 1)
                else:
                    kv_pairs.append(f"{k}: {v}")
            if kv_pairs:
                reading_order += 1
                elements.append({"elementId": f"kv-{reading_order}", "type": "key_value",
                                 "readingOrder": reading_order, "text": f"[{jpath}]\n" + "\n".join(kv_pairs)})

    walk(data, "$")
    return {
        "extractionMethod": "pyworker-json",
        "pageCount": 1,
        "elements": elements,
        "tables": tables,
        "metadata": {"schema": schema, "relations": relations[:200]},
        "text": json.dumps(data, indent=2, ensure_ascii=False)[:1_000_000],
        "warnings": [],
    }


class _HtmlExtractor(html.parser.HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.blocks: list[dict[str, Any]] = []
        self._skip = False
        self._tag_stack: list[str] = []
        self._buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t in {"script", "style", "noscript"}:
            self._skip = True
        self._tag_stack.append(t)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in {"script", "style", "noscript"}:
            self._skip = False
        text = _clean_text("".join(self._buf))
        if text and t in {"h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "td", "th", "pre"}:
            kind = "heading" if t.startswith("h") and len(t) == 2 else ("code" if t == "pre" else "paragraph")
            level = int(t[1]) if kind == "heading" else None
            self.blocks.append({"type": kind, "level": level, "text": text})
            self._buf.clear()
        if self._tag_stack:
            self._tag_stack.pop()

    def handle_data(self, data: str) -> None:
        if not self._skip:
            self._buf.append(data)


def parse_html_or_xml(path: Path, is_xml: bool) -> dict[str, Any]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    elements: list[dict[str, Any]] = []
    if is_xml:
        root = parse_xml_safe(raw.encode("utf-8"))
        for idx, node in enumerate(root.iter(), start=1):
            txt = _clean_text(node.text)
            if txt:
                tag_name = node.tag.split("}")[-1]
                elements.append({"elementId": f"xml-{idx}", "type": "key_value", "key": tag_name,
                                 "readingOrder": idx, "text": f"{tag_name}: {txt}"})
    else:
        parser = _HtmlExtractor()
        parser.feed(raw)
        for idx, blk in enumerate(parser.blocks, start=1):
            elements.append({"elementId": f"html-{idx}", "readingOrder": idx, **blk})
    return {
        "extractionMethod": "pyworker-xml" if is_xml else "pyworker-html",
        "pageCount": 1,
        "elements": elements,
        "tables": [],
        "text": "\n\n".join(el["text"] for el in elements) or _clean_text(raw),
        "warnings": [],
    }


def parse_document(params: dict[str, Any]) -> dict[str, Any]:
    path = validate_file_path(params.get("filePath", ""), params.get("allowedRoots"))
    ext = (params.get("ext") or path.suffix).lower().lstrip(".")
    options = params.get("options") or {}

    if ext == "pdf":
        return parse_pdf_file(path, options)
    if ext == "docx":
        return parse_docx_file(path)
    if ext in {"xlsx", "xlsm"}:
        return parse_xlsx_file(path)
    if ext == "pptx":
        return parse_pptx_file(path)
    if ext == "csv":
        return parse_csv_file(path)
    if ext == "json":
        return parse_json_file(path)
    if ext in {"html", "htm"}:
        return parse_html_or_xml(path, is_xml=False)
    if ext == "xml":
        return parse_html_or_xml(path, is_xml=True)

    # Plain text / markdown
    txt = path.read_text(encoding="utf-8", errors="replace")
    lines = txt.splitlines()
    elements: list[dict[str, Any]] = []
    ro = 0
    for ln in lines:
        s = ln.strip()
        if not s:
            continue
        ro += 1
        m = re.match(r"^(#{1,6})\s+(.+)$", s)
        if m:
            elements.append({"elementId": f"txt-{ro}", "type": "heading", "level": len(m.group(1)), "readingOrder": ro, "text": m.group(2).strip()})
        else:
            is_h, level = _classify_heading(s)
            elements.append({"elementId": f"txt-{ro}", "type": "heading" if is_h else "paragraph",
                             "level": level if is_h else None, "readingOrder": ro, "text": s})
    return {
        "extractionMethod": "pyworker-text",
        "pageCount": 1,
        "elements": elements,
        "tables": [],
        "text": txt,
        "warnings": [],
    }


def dispatch(method: str, params: dict[str, Any]) -> Any:
    if method == "health":
        return probe_capabilities()
    if method == "parse_document":
        return parse_document(params)
    if method == "analyze_spreadsheet":
        from excel_intel import analyze_spreadsheet_payload
        path = validate_file_path(params.get("filePath", ""), params.get("allowedRoots"))
        ext = (params.get("ext") or path.suffix).lower().lstrip(".")
        if ext in {"xlsx", "xlsm"}:
            parsed = parse_xlsx_file(path)
        elif ext == "csv":
            parsed = parse_csv_file(path)
        else:
            raise ValueError(f"Unsupported spreadsheet format: .{ext}")
        return analyze_spreadsheet_payload(
            parsed,
            sheets_filter=params.get("sheets"),
            operations=params.get("operations"),
            z_threshold=float(params.get("zThreshold") or 2.2),
        )
    if method == "inspect_archive":
        path = validate_file_path(params.get("filePath", ""), params.get("allowedRoots"))
        return validate_zip_container(path)
    raise ValueError(f"Unknown RPC method: {method}")


def main() -> int:
    # Single-shot CLI helper mode: python worker.py --health
    if len(sys.argv) >= 2 and sys.argv[1] == "--health":
        print(json.dumps(probe_capabilities()))
        return 0

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            payload = json.loads(line)
            req_id = payload.get("id")
            method = str(payload.get("method") or "")
            params = payload.get("params") or {}
            result = dispatch(method, params)
            resp = {"id": req_id, "ok": True, "result": result}
        except WorkerSecurityError as exc:
            resp = {"id": req_id, "ok": False, "error": str(exc), "code": "SECURITY_ERROR"}
        except Exception as exc:
            resp = {
                "id": req_id,
                "ok": False,
                "error": str(exc),
                "code": "WORKER_ERROR",
                "detail": traceback.format_exc(limit=3),
            }
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
