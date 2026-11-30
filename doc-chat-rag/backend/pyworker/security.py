"""Security guards for offline Python document processing."""

from __future__ import annotations

import os
import posixpath
import zipfile
from dataclasses import dataclass
from pathlib import Path

MAX_IMAGE_PIXELS = 40_000_000
MAX_ARCHIVE_ENTRIES = 1000
MAX_ARCHIVE_EXPANDED_BYTES = 512 * 1024 * 1024
MAX_ARCHIVE_RATIO = 50.0


class WorkerSecurityError(ValueError):
    """Raised when an input file violates containment, XML, or archive limits."""


@dataclass(frozen=True)
class ArchiveLimits:
    max_entries: int = MAX_ARCHIVE_ENTRIES
    max_expanded_bytes: int = MAX_ARCHIVE_EXPANDED_BYTES
    max_ratio: float = MAX_ARCHIVE_RATIO


def is_within(base_dir: str | Path, target_path: str | Path) -> bool:
    """Verify target_path stays within base_dir before and after normalization."""
    raw = str(target_path)
    if "\x00" in raw:
        return False
    base = Path(base_dir).resolve(strict=False)
    candidate = Path(target_path).resolve(strict=False)
    try:
        candidate.relative_to(base)
        return True
    except ValueError:
        return False


def is_safe_archive_member(name: str) -> bool:
    """Reject traversal, UNC/drive prefixes, null bytes, and absolute paths."""
    if not name or "\x00" in name:
        return False
    normalized = name.replace("\\", "/")
    if normalized.startswith("/") or (len(normalized) >= 2 and normalized[1] == ":"):
        return False
    cleaned = posixpath.normpath(normalized)
    parts = [part for part in cleaned.split("/") if part]
    if cleaned == ".." or any(part == ".." for part in parts):
        return False
    return True


def validate_zip_container(zip_path: Path, limits: ArchiveLimits | None = None) -> dict[str, int]:
    """Validate ZIP/OOXML container against zip-bomb and traversal patterns."""
    cfg = limits or ArchiveLimits()
    if not zipfile.is_zipfile(zip_path):
        raise WorkerSecurityError(f"Not a valid ZIP/OOXML container: {zip_path.name}")

    compressed_total = 0
    expanded_total = 0
    entries = 0

    with zipfile.ZipFile(zip_path, "r") as zf:
        infos = zf.infolist()
        if len(infos) > cfg.max_entries:
            raise WorkerSecurityError(f"Archive entry count exceeds limit ({len(infos)} > {cfg.max_entries})")
        for info in infos:
            entries += 1
            if not is_safe_archive_member(info.filename):
                raise WorkerSecurityError(f"Unsafe archive member path: {info.filename}")
            # POSIX symlink external_attr flag (0o120000 << 16)
            if ((info.external_attr >> 16) & 0o170000) == 0o120000:
                raise WorkerSecurityError(f"Symbolic link rejected inside archive: {info.filename}")
            compressed_total += max(0, int(info.compress_size))
            expanded_total += max(0, int(info.file_size))
            if expanded_total > cfg.max_expanded_bytes:
                raise WorkerSecurityError("Archive expanded size exceeds safety ceiling")
            if info.compress_size > 0:
                ratio = info.file_size / info.compress_size
                if info.file_size > 10 * 1024 * 1024 and ratio > cfg.max_ratio:
                    raise WorkerSecurityError(f"Suspicious compression ratio ({ratio:.1f}x) in {info.filename}")

    return {"entries": entries, "compressedBytes": compressed_total, "expandedBytes": expanded_total}


def validate_file_path(file_path: str | Path, allowed_roots: list[str | Path] | None = None) -> Path:
    """Validate file existence and optional allowed-root confinement."""
    raw = str(file_path or "").strip()
    if not raw or "\x00" in raw:
        raise WorkerSecurityError("Empty or invalid file path")
    resolved = Path(raw).resolve(strict=False)
    if allowed_roots:
        if not any(is_within(root, resolved) for root in allowed_roots):
            raise WorkerSecurityError("File path is outside permitted roots")
    if not resolved.is_file():
        raise FileNotFoundError(f"Document not found: {resolved}")
    return resolved


def parse_xml_safe(xml_bytes: bytes):
    """Parse XML without external entity resolution (XXE-safe)."""
    try:
        from defusedxml import ElementTree as DefusedET
        return DefusedET.fromstring(xml_bytes)
    except ImportError:
        import xml.etree.ElementTree as ET
        text = xml_bytes.decode("utf-8", errors="replace")
        if "<!ENTITY" in text.upper() or "<!DOCTYPE" in text.upper():
            # Strip DOCTYPE internal subsets (containing nested '>' inside ENTITY decls) safely
            import re
            text = re.sub(r"<!DOCTYPE\b[^\[>]*\[[\s\S]*?\]\s*>", "", text, flags=re.IGNORECASE)
            text = re.sub(r"<!DOCTYPE\b[^>]*>", "", text, flags=re.IGNORECASE)
            text = re.sub(r"<!ENTITY\b[^>]*>", "", text, flags=re.IGNORECASE)
        return ET.fromstring(text.encode("utf-8"))


def bound_pillow_pixels() -> None:
    """Protect Pillow image decoding from decompression bombs."""
    try:
        from PIL import Image
        Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    except ImportError:
        pass
