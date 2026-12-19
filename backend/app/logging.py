"""Structured JSON logging configuration with recursive secret redaction."""

import logging
import sys
from typing import Any

import structlog
from structlog.types import EventDict, WrappedLogger

REDACTED_VALUE = "[REDACTED]"

SENSITIVE_KEYS: frozenset[str] = frozenset(
    {
        "password",
        "password_hash",
        "token",
        "secret",
        "authorization",
        "api_key",
        "access_token",
        "meta_app_secret",
        "meta_access_token",
        "shopify_access_token",
        "gemini_api_key",
        "jwt_secret_key",
        "x-hub-signature-256",
        "x_hub_signature_256",
    }
)


def _redact_value(value: Any) -> Any:
    """Recursively mask sensitive dictionary keys inside nested structures."""
    if isinstance(value, dict):
        return {
            key: (
                REDACTED_VALUE
                if isinstance(key, str) and key.lower() in SENSITIVE_KEYS
                else _redact_value(val)
            )
            for key, val in value.items()
        }
    if isinstance(value, list):
        return [_redact_value(item) for item in value]
    if isinstance(value, tuple):
        return tuple(_redact_value(item) for item in value)
    return value


def redact_sensitive_fields(
    _logger: WrappedLogger,
    _method_name: str,
    event_dict: EventDict,
) -> EventDict:
    """Structlog processor that masks sensitive keys in the event payload."""
    return _redact_value(event_dict)


def configure_logging(log_level: str = "INFO") -> None:
    """Configure stdlib logging and structlog JSON output with contextvars and redaction."""
    numeric_level = getattr(logging, log_level.upper(), logging.INFO)
    if not isinstance(numeric_level, int):
        numeric_level = logging.INFO

    shared_processors: list[structlog.types.Processor] = [
        structlog.contextvars.merge_contextvars,
        structlog.processors.add_log_level,
        structlog.processors.TimeStamper(fmt="iso", utc=True),
        structlog.processors.StackInfoRenderer(),
        structlog.processors.format_exc_info,
        redact_sensitive_fields,
    ]

    formatter = structlog.stdlib.ProcessorFormatter(
        foreign_pre_chain=shared_processors,
        processors=[
            structlog.stdlib.ProcessorFormatter.remove_processors_meta,
            structlog.processors.JSONRenderer(),
        ],
    )

    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(formatter)

    root_logger = logging.getLogger()
    root_logger.handlers.clear()
    root_logger.addHandler(handler)
    root_logger.setLevel(numeric_level)

    structlog.configure(
        processors=[
            *shared_processors,
            structlog.stdlib.ProcessorFormatter.wrap_for_formatter,
        ],
        logger_factory=structlog.stdlib.LoggerFactory(),
        wrapper_class=structlog.make_filtering_bound_logger(numeric_level),
        cache_logger_on_first_use=True,
    )
