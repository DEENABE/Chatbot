"""
IndicTrans2 translation microservice. Run with:
    uvicorn app.main:app --host 127.0.0.1 --port 8100
"""

import hmac
import logging
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .config import settings
from .languages import LANGUAGE_CODES, resolve_direction
from .model_registry import EmptyOutputError, ModelNotLoadedError, registry, translate, translate_batch
from .schemas import (
    ErrorResponse,
    HealthResponse,
    TranslateBatchRequest,
    TranslateBatchResponse,
    TranslateRequest,
    TranslateResponse,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("indictrans.main")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    logger.info("indictrans: loading models at startup (this can take a while on first run)...")
    registry.load_all()
    logger.info("indictrans: startup complete. status=%s device=%s", registry.status(), registry.device)
    yield


app = FastAPI(
    title="IndicTrans2 Translation Service",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)

_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}


@app.middleware("http")
async def _security_guard(request: Request, call_next):
    # Prevent DNS rebinding when bound to loopback.
    if settings.host.lower() in _LOOPBACK_HOSTS:
        raw_host = (request.headers.get("host") or "").strip().lower()
        host_only = raw_host.split("]")[0] + "]" if raw_host.startswith("[") else raw_host.split(":")[0]
        if host_only and host_only not in _LOOPBACK_HOSTS:
            return _error(403, "INTERNAL_ERROR", "disallowed host header")
        origin = (request.headers.get("origin") or "").strip()
        if origin:
            return _error(403, "INTERNAL_ERROR", "browser cross-origin access is not permitted")

    # Enforce shared-secret auth on translation endpoints whenever INDICTRANS_API_SECRET is configured.
    if settings.api_secret and request.url.path != "/health":
        provided = (request.headers.get("x-chanakya-internal") or "").strip()
        if not provided:
            auth = request.headers.get("authorization") or ""
            if auth.lower().startswith("bearer "):
                provided = auth[7:].strip()
        if not provided or not hmac.compare_digest(provided, settings.api_secret):
            return _error(401, "INTERNAL_ERROR", "unauthorized")

    return await call_next(request)


@app.get("/health", response_model=HealthResponse)
async def health() -> HealthResponse:
    loaded = registry.status()
    status = "ok" if any(loaded.values()) else "model_missing"
    return HealthResponse(
        status=status,
        models_loaded=loaded,
        device=registry.device,
        gpu_name=registry.gpu_name,
        model_devices=registry.model_devices(),
    )


@app.post(
    "/translate",
    response_model=TranslateResponse,
    responses={400: {"model": ErrorResponse}, 503: {"model": ErrorResponse}, 500: {"model": ErrorResponse}},
)
def translate_endpoint(payload: TranslateRequest, request: Request):
    started = time.monotonic()

    if len(payload.text) > settings.max_input_chars:
        return _error(400, "UNSUPPORTED_PAIR", f"text exceeds {settings.max_input_chars} characters")

    direction = resolve_direction(payload.source_lang, payload.target_lang)
    if direction is None:
        return _error(
            400,
            "UNSUPPORTED_PAIR",
            f"unsupported language pair: {payload.source_lang} -> {payload.target_lang} "
            f"(known codes: {sorted(LANGUAGE_CODES)})",
        )

    try:
        result = translate(direction, payload.source_lang, payload.target_lang, payload.text)
    except ModelNotLoadedError as exc:
        logger.warning("translate: %s", exc)
        return _error(503, "MODEL_NOT_LOADED", str(exc))
    except EmptyOutputError:
        logger.warning("translate: model produced empty output for direction=%s", direction)
        return _error(500, "EMPTY_OUTPUT", "model produced no output")
    except Exception:
        logger.exception("translate: unexpected failure (direction=%s)", direction)
        return _error(500, "INTERNAL_ERROR", "unexpected translation failure")

    duration_ms = int((time.monotonic() - started) * 1000)
    logger.info(
        "translate: ok direction=%s chars=%d duration_ms=%d",
        direction,
        len(payload.text),
        duration_ms,
    )
    return TranslateResponse(translation=result)


@app.post(
    "/translate-batch",
    response_model=TranslateBatchResponse,
    responses={400: {"model": ErrorResponse}, 503: {"model": ErrorResponse}, 500: {"model": ErrorResponse}},
)
def translate_batch_endpoint(payload: TranslateBatchRequest, request: Request):
    started = time.monotonic()

    if any(len(t) > settings.max_input_chars for t in payload.texts):
        return _error(400, "UNSUPPORTED_PAIR", f"a segment exceeds {settings.max_input_chars} characters")
    if sum(len(t) for t in payload.texts) > settings.max_batch_total_chars:
        return _error(
            400,
            "UNSUPPORTED_PAIR",
            f"total batch size exceeds {settings.max_batch_total_chars} characters",
        )

    direction = resolve_direction(payload.source_lang, payload.target_lang)
    if direction is None:
        return _error(
            400,
            "UNSUPPORTED_PAIR",
            f"unsupported language pair: {payload.source_lang} -> {payload.target_lang} "
            f"(known codes: {sorted(LANGUAGE_CODES)})",
        )

    non_empty_indices = [i for i, t in enumerate(payload.texts) if t and t.strip()]
    if not non_empty_indices:
        return TranslateBatchResponse(translations=["" for _ in payload.texts])

    try:
        translated = translate_batch(
            direction,
            payload.source_lang,
            payload.target_lang,
            [payload.texts[i] for i in non_empty_indices],
        )
    except ModelNotLoadedError as exc:
        logger.warning("translate-batch: %s", exc)
        return _error(503, "MODEL_NOT_LOADED", str(exc))
    except EmptyOutputError:
        logger.warning("translate-batch: model produced empty output for direction=%s", direction)
        return _error(500, "EMPTY_OUTPUT", "model produced no output")
    except Exception:
        logger.exception("translate-batch: unexpected failure (direction=%s)", direction)
        return _error(500, "INTERNAL_ERROR", "unexpected translation failure")

    out = list(payload.texts)
    for idx, value in zip(non_empty_indices, translated):
        out[idx] = value

    duration_ms = int((time.monotonic() - started) * 1000)
    logger.info(
        "translate-batch: ok direction=%s count=%d duration_ms=%d",
        direction,
        len(non_empty_indices),
        duration_ms,
    )
    return TranslateBatchResponse(translations=out)


def _error(status_code: int, error_code: str, detail: str) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content=ErrorResponse(error_code=error_code, detail=detail).model_dump(),
    )
