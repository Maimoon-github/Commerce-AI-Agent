"""Application configuration loaded from environment variables via pydantic-settings."""

from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Typed runtime configuration matching `.env.example`."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # Meta WhatsApp Cloud API
    meta_app_secret: str = ""
    meta_verify_token: str = ""
    meta_access_token: str = ""
    meta_phone_number_id: str = ""
    meta_api_version: str = "v21.0"

    # Google Gemini
    gemini_api_key: str = ""
    gemini_model: str = "gemini-2.5-flash"

    # Shopify Store API
    shopify_store_domain: str = ""
    shopify_access_token: str = ""
    shopify_api_version: str = "2025-01"

    # PostgreSQL & Redis
    database_url: str = "postgresql+asyncpg://postgres:postgres@postgres:5432/commerce_agent"
    redis_url: str = "redis://redis:6379/0"

    # Admin JWT Auth (dev placeholder — override JWT_SECRET_KEY in production)
    jwt_secret_key: str = "dev-insecure-jwt-secret-override-in-production"
    jwt_algorithm: str = "HS256"
    jwt_expire_minutes: int = 480

    # Optional Alert Webhook
    handoff_alert_webhook_url: str = ""

    # Runtime
    log_level: str = "INFO"
    environment: str = "development"
    phone_lock_ttl_seconds: int = 60
    phone_lock_wait_seconds: int = 30
    wamid_dedup_ttl_seconds: int = 86400
    max_tool_iterations: int = 5

    # CORS / Frontend
    cors_origins: str = "http://localhost:3000"
    next_public_api_base_url: str = "http://localhost:8000"

    @property
    def cors_origins_list(self) -> list[str]:
        """Return comma-separated CORS origins as a cleaned list."""
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


@lru_cache
def get_settings() -> Settings:
    """Return a cached singleton Settings instance."""
    return Settings()
