"""
Env-driven settings, read once at import time — mirrors the Node backend's
config.js convention (a single object built from process.env with sane
defaults, no scattered os.environ reads elsewhere in the codebase).
"""

import os
from pathlib import Path

from dotenv import load_dotenv

SERVICE_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(SERVICE_ROOT / ".env")


def _resolve_model_path() -> str | None:
    configured = os.environ.get("INDICTRANS_MODEL_PATH", "").strip()
    if configured:
        candidate = Path(configured)
        if not candidate.is_absolute():
            candidate = (SERVICE_ROOT / candidate).resolve()
        if candidate.exists():
            return str(candidate)
    sibling = SERVICE_ROOT / "models"
    if sibling.exists():
        return str(sibling)
    parent_sibling = SERVICE_ROOT.parent.parent / "indictrans-service" / "models"
    if parent_sibling.exists():
        return str(parent_sibling)
    return configured or None


_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def _resolve_host() -> str:
    host = os.environ.get("INDICTRANS_HOST", "127.0.0.1").strip() or "127.0.0.1"
    allow_remote = os.environ.get("INDICTRANS_ALLOW_REMOTE_BIND", "").strip().lower() in ("1", "true", "yes")
    if not allow_remote and host.lower() not in _LOOPBACK_HOSTS:
        raise ValueError(
            f"Refusing to bind IndicTrans2 to non-loopback host '{host}'. "
            "Set INDICTRANS_ALLOW_REMOTE_BIND=1 only on a trusted private network with INDICTRANS_API_SECRET."
        )
    return host


class Settings:
    host: str = _resolve_host()
    port: int = int(os.environ.get("INDICTRANS_PORT", "8100"))
    api_secret: str = os.environ.get("INDICTRANS_API_SECRET", "").strip()

    # Base directory containing up to three subdirectories: en-indic/, indic-en/,
    # indic-indic/. Defaults automatically to ./models beside app/ when present
    # so copying the bundle to another PC/drive works without editing .env.
    model_path: str | None = _resolve_model_path()

    # auto | cpu | cuda. "auto" picks cuda when torch reports it available, else cpu.
    device: str = os.environ.get("TRANSLATION_DEVICE", "auto")

    # Generation limits (IndicTrans2 distilled models have max_target_positions=256).
    max_input_chars: int = int(os.environ.get("INDICTRANS_MAX_CHARS", "5000"))
    max_batch_total_chars: int = int(os.environ.get("INDICTRANS_MAX_BATCH_CHARS", "50000"))
    max_new_tokens: int = int(os.environ.get("INDICTRANS_MAX_NEW_TOKENS", "256"))
    num_beams: int = int(os.environ.get("INDICTRANS_NUM_BEAMS", "5"))
    batch_size: int = int(os.environ.get("INDICTRANS_BATCH_SIZE", "8"))
    allow_pickle_weights: bool = os.environ.get("INDICTRANS_ALLOW_PICKLE", "0").strip().lower() in ("1", "true", "yes")

    def model_dir(self, direction: str) -> Path | None:
        if not self.model_path:
            return None
        return Path(self.model_path) / direction


settings = Settings()
