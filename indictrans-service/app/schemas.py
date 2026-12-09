"""
Pydantic request/response models shared across the Node/Python boundary.
"""

from typing import Literal

from pydantic import BaseModel, Field

ErrorCode = Literal[
    "MODEL_NOT_LOADED",
    "UNSUPPORTED_PAIR",
    "EMPTY_OUTPUT",
    "INTERNAL_ERROR",
]


class TranslateRequest(BaseModel):
    source_lang: str = Field(..., min_length=1, max_length=32)
    target_lang: str = Field(..., min_length=1, max_length=32)
    text: str = Field(..., min_length=1)


class TranslateResponse(BaseModel):
    translation: str


class TranslateBatchRequest(BaseModel):
    source_lang: str = Field(..., min_length=1, max_length=32)
    target_lang: str = Field(..., min_length=1, max_length=32)
    texts: list[str] = Field(..., min_length=1, max_length=64)


class TranslateBatchResponse(BaseModel):
    translations: list[str]


class ErrorResponse(BaseModel):
    error_code: ErrorCode
    detail: str | None = None


class HealthResponse(BaseModel):
    status: Literal["ok", "loading", "model_missing"]
    models_loaded: dict[str, bool]
    device: str
    gpu_name: str | None = None
    model_devices: dict[str, str] = Field(default_factory=dict)
