"""
Loads IndicTrans2's three directional checkpoints ONCE and reuses them for
every request — never load-per-request.

Automatic hardware selection:
  - Uses NVIDIA CUDA GPU automatically when available (float16, low memory usage)
  - Uses Apple MPS GPU automatically on Apple Silicon when available
  - Automatically falls back per-checkpoint to CPU if VRAM is full (CUDA OOM),
    and recovers per-batch on OOM so translation never crashes.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
from dataclasses import dataclass
from pathlib import Path

from .config import settings
from .languages import ModelDirection

logger = logging.getLogger("indictrans.model_registry")

_DIRECTIONS = (
    ModelDirection.EN_INDIC,
    ModelDirection.INDIC_EN,
    ModelDirection.INDIC_INDIC,
)


@dataclass
class LoadedModel:
    tokenizer: object
    model: object
    processor: object
    device: str


class ModelRegistry:
    def __init__(self) -> None:
        self._models: dict[str, LoadedModel | None] = {d: None for d in _DIRECTIONS}
        self._device: str = "cpu"
        self._gpu_name: str | None = None
        self._load_attempted = False

    @property
    def device(self) -> str:
        return self._device

    @property
    def gpu_name(self) -> str | None:
        return self._gpu_name

    def status(self) -> dict[str, bool]:
        return {direction: (self._models[direction] is not None) for direction in _DIRECTIONS}

    def model_devices(self) -> dict[str, str]:
        return {
            direction: loaded.device
            for direction, loaded in self._models.items()
            if loaded is not None
        }

    def get(self, direction: str) -> LoadedModel | None:
        return self._models.get(direction)

    def load_all(self) -> None:
        self._load_attempted = True
        self._device, self._gpu_name = _resolve_device(settings.device)
        logger.info(
            "indictrans: resolved device=%s gpu=%s (requested=%s)",
            self._device,
            self._gpu_name or "none",
            settings.device,
        )

        if not settings.model_path:
            logger.warning(
                "indictrans: INDICTRANS_MODEL_PATH is not set and ./models was not found — no models will be loaded. "
                "See indictrans-service/README.md for setup."
            )
            return

        for direction in _DIRECTIONS:
            model_dir = settings.model_dir(direction)
            if model_dir is None or not model_dir.exists():
                logger.warning(
                    "indictrans: checkpoint for '%s' not found at %s — that direction will "
                    "return MODEL_NOT_LOADED until it is downloaded (see scripts/download_model.py).",
                    direction,
                    model_dir,
                )
                continue
            try:
                self._models[direction] = _load_one(model_dir, self._device)
                logger.info(
                    "indictrans: loaded '%s' on %s from %s",
                    direction,
                    self._models[direction].device,
                    model_dir,
                )
            except Exception as exc:
                if self._device != "cpu":
                    logger.warning(
                        "indictrans: GPU load failed for '%s' (%s) — clearing GPU cache and falling back to CPU.",
                        direction,
                        exc,
                    )
                    _empty_gpu_cache()
                    try:
                        self._models[direction] = _load_one(model_dir, "cpu")
                        logger.info("indictrans: loaded '%s' on cpu (fallback) from %s", direction, model_dir)
                        continue
                    except Exception:
                        logger.exception("indictrans: CPU fallback load failed for '%s'", direction)
                else:
                    logger.exception("indictrans: failed to load '%s' from %s", direction, model_dir)
                self._models[direction] = None

        active_devices = set(self.model_devices().values())
        if "cuda" in active_devices:
            self._device = "cuda"
        elif "mps" in active_devices:
            self._device = "mps"
        elif active_devices:
            self._device = "cpu"


def _has_nvidia_smi() -> bool:
    if shutil.which("nvidia-smi"):
        return True
    if os.name == "nt":
        sys_root = os.environ.get("SystemRoot", r"C:\Windows")
        prog_files = os.environ.get("ProgramFiles", r"C:\Program Files")
        for path in (
            os.path.join(sys_root, "System32", "nvidia-smi.exe"),
            os.path.join(prog_files, "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe"),
        ):
            if os.path.exists(path):
                return True
    return False


def _empty_gpu_cache() -> None:
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _resolve_device(requested: str) -> tuple[str, str | None]:
    req = (requested or "auto").strip().lower()
    if req == "cpu":
        return "cpu", None
    try:
        import torch

        if req in ("cuda", "gpu", "auto") and torch.cuda.is_available():
            try:
                gpu_name = torch.cuda.get_device_name(0)
            except Exception:
                gpu_name = "NVIDIA CUDA GPU"
            return "cuda", gpu_name

        if (
            req in ("mps", "gpu", "auto")
            and hasattr(torch.backends, "mps")
            and torch.backends.mps.is_available()
        ):
            return "mps", "Apple Silicon GPU"

        if getattr(torch.version, "cuda", None) is None and _has_nvidia_smi():
            logger.warning(
                "indictrans: NVIDIA GPU detected on this PC, but CPU-only PyTorch (%s) is installed. "
                "Re-run indictrans-service/setup-translator.cmd to install CUDA PyTorch automatically.",
                torch.__version__,
            )
        elif req == "cuda":
            logger.warning(
                "indictrans: TRANSLATION_DEVICE=cuda requested, but CUDA is unavailable — falling back to cpu."
            )
    except Exception:
        logger.warning("indictrans: torch not available while probing for GPU — falling back to cpu.")
    return "cpu", None


def _verify_model_directory(model_dir: Path) -> None:
    resolved_dir = model_dir.resolve()
    if model_dir.is_symlink():
        raise RuntimeError(f"Refusing to load symlinked model directory: {model_dir}")
    for entry in resolved_dir.rglob("*"):
        if entry.is_symlink():
            raise RuntimeError(f"Refusing to load model containing symlink: {entry.name}")
        if not entry.resolve().is_relative_to(resolved_dir):
            raise RuntimeError(f"Model file escapes checkpoint directory: {entry.name}")

    # If a signed/packaged pack-manifest.json is present beside models/, verify every file's SHA-256
    # before executing trust_remote_code=True or loading model weights.
    pack_root = resolved_dir.parent.parent
    manifest_file = pack_root / "pack-manifest.json"
    if manifest_file.is_file():
        manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
        models_map = manifest.get("models", {})
        prefix = f"models/{model_dir.name}/"
        for rel, info in models_map.items():
            if not isinstance(rel, str) or not rel.startswith(prefix):
                continue
            target = (pack_root / Path(*rel.split("/"))).resolve()
            if not target.is_relative_to(resolved_dir) or not target.is_file():
                raise RuntimeError(f"Manifest integrity check failed (missing/escaped file): {rel}")
            if target.stat().st_size != info.get("size"):
                raise RuntimeError(f"Manifest integrity check failed (size mismatch): {rel}")
            digest = hashlib.sha256()
            with target.open("rb") as fh:
                for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                    digest.update(chunk)
            if digest.hexdigest() != info.get("sha256"):
                raise RuntimeError(f"Manifest integrity check failed (SHA-256 mismatch): {rel}")


def _load_one(model_dir, device: str) -> LoadedModel:
    import importlib.util
    import torch
    from transformers import AutoModelForSeq2SeqLM, AutoTokenizer

    try:
        from IndicTransToolkit.processor import IndicProcessor
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError(
            "IndicTransToolkit is not installed. Run `pip install -r requirements.txt` "
            "in the indictrans-service virtualenv."
        ) from exc

    model_path = Path(model_dir)
    _verify_model_directory(model_path)

    tokenizer = AutoTokenizer.from_pretrained(
        str(model_path),
        trust_remote_code=True,
        local_files_only=True,
    )
    dtype = torch.float16 if device in ("cuda", "mps") else torch.float32
    has_safetensors = any(model_path.glob("*.safetensors"))
    if not has_safetensors and not settings.allow_pickle_weights:
        logger.warning(
            "indictrans: '%s' lacks .safetensors weights; loading local pickle checkpoint "
            "(convert to safetensors or set INDICTRANS_ALLOW_PICKLE=1 to silence).",
            model_path.name,
        )
    load_kwargs = {
        "trust_remote_code": True,
        "local_files_only": True,
        "torch_dtype": dtype,
        "use_safetensors": has_safetensors,
    }
    if importlib.util.find_spec("accelerate") is not None:
        load_kwargs["low_cpu_mem_usage"] = True
    model = AutoModelForSeq2SeqLM.from_pretrained(str(model_path), **load_kwargs)
    model = model.to(device)
    model.eval()

    processor = IndicProcessor(inference=True)

    return LoadedModel(tokenizer=tokenizer, model=model, processor=processor, device=device)


registry = ModelRegistry()


def _max_positions(loaded: LoadedModel, attr: str, fallback: int = 256) -> int:
    try:
        val = int(getattr(loaded.model.config, attr, fallback) or fallback)
        return max(16, val)
    except Exception:
        return fallback


def _generate_chunk(loaded: LoadedModel, chunk: list[str], source_lang: str, target_lang: str) -> list[str]:
    import torch

    max_src = _max_positions(loaded, "max_source_positions", 256)
    max_tgt = _max_positions(loaded, "max_target_positions", 256)
    effective_max_len = min(max(16, settings.max_new_tokens), max_tgt)

    batch = loaded.processor.preprocess_batch(chunk, src_lang=source_lang, tgt_lang=target_lang)
    inputs = loaded.tokenizer(
        batch,
        truncation=True,
        max_length=max_src,
        padding="longest",
        return_tensors="pt",
    ).to(loaded.device)

    with torch.inference_mode():
        generated = loaded.model.generate(
            **inputs,
            min_length=0,
            max_length=effective_max_len,
            num_beams=max(1, settings.num_beams),
            num_return_sequences=1,
        )

    decoded = loaded.tokenizer.batch_decode(
        generated, skip_special_tokens=True, clean_up_tokenization_spaces=True
    )
    post = loaded.processor.postprocess_batch(decoded, lang=target_lang)
    return [(item or "").strip() for item in post]


def translate_batch(direction: str, source_lang: str, target_lang: str, texts: list[str]) -> list[str]:
    """
    Translates a batch of non-empty strings through the loaded model for `direction`.
    Splits into sub-batches of `settings.batch_size` to bound RAM/VRAM usage, with
    automatic CUDA OOM recovery (smaller sub-batches before falling back to CPU).
    """
    loaded = registry.get(direction)
    if loaded is None:
        raise ModelNotLoadedError(direction)

    outputs: list[str] = []
    step = max(1, settings.batch_size)
    for start in range(0, len(texts), step):
        chunk = texts[start : start + step]
        try:
            outputs.extend(_generate_chunk(loaded, chunk, source_lang, target_lang))
        except RuntimeError as exc:
            if loaded.device == "cuda" and "out of memory" in str(exc).lower():
                logger.warning(
                    "indictrans: CUDA OOM on batch of %d for '%s' — retrying item-by-item.",
                    len(chunk),
                    direction,
                )
                _empty_gpu_cache()
                for item in chunk:
                    try:
                        outputs.extend(_generate_chunk(loaded, [item], source_lang, target_lang))
                    except RuntimeError:
                        logger.warning(
                            "indictrans: moving '%s' to CPU after repeated CUDA OOM.",
                            direction,
                        )
                        _empty_gpu_cache()
                        loaded.model = loaded.model.float().to("cpu")
                        loaded.device = "cpu"
                        outputs.extend(_generate_chunk(loaded, [item], source_lang, target_lang))
            else:
                raise

    if len(outputs) != len(texts) or not any(outputs):
        raise EmptyOutputError()

    return outputs


def translate(direction: str, source_lang: str, target_lang: str, text: str) -> str:
    results = translate_batch(direction, source_lang, target_lang, [text])
    if not results or not results[0].strip():
        raise EmptyOutputError()
    return results[0].strip()


class ModelNotLoadedError(RuntimeError):
    def __init__(self, direction: str) -> None:
        super().__init__(f"Model for direction '{direction}' is not loaded.")
        self.direction = direction


class EmptyOutputError(RuntimeError):
    pass
