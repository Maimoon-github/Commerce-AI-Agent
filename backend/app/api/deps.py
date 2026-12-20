"""FastAPI dependencies for Argon2 passwords, JWT auth, roles, and app-state clients."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from arq import ArqRedis
from fastapi import Cookie, Depends, HTTPException, WebSocket, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pwdlib import PasswordHash
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import HTTPConnection

from app.clients.shopify import ShopifyClient
from app.clients.whatsapp import WhatsAppClient
from app.config import get_settings
from app.db.models import AdminUser
from app.db.session import get_db, get_session_factory

__all__ = [
    "hash_password",
    "verify_password",
    "create_access_token",
    "decode_access_token",
    "get_current_admin",
    "require_admin_role",
    "authenticate_ws_token",
    "get_redis",
    "get_arq_pool",
    "get_whatsapp_client",
    "get_shopify_client",
    "get_db",
]

_password_hash = PasswordHash.recommended()
_bearer_scheme = HTTPBearer(auto_error=False)


def hash_password(password: str) -> str:
    """Hash a plaintext password using pwdlib's recommended Argon2 configuration."""
    return _password_hash.hash(password)


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """Verify a plaintext password against a stored Argon2 hash."""
    return _password_hash.verify(plain_password, hashed_password)


def create_access_token(
    sub: str | int,
    email: str,
    role: str,
    *,
    expires_delta: timedelta | None = None,
) -> str:
    """Create a signed JWT containing `sub`, `email`, `role`, and `exp` claims."""
    settings = get_settings()
    expire = datetime.now(timezone.utc) + (
        expires_delta
        if expires_delta is not None
        else timedelta(minutes=settings.jwt_expire_minutes)
    )
    payload: dict[str, Any] = {
        "sub": str(sub),
        "email": email,
        "role": role,
        "exp": expire,
    }
    return jwt.encode(
        payload,
        settings.jwt_secret_key,
        algorithm=settings.jwt_algorithm,
    )


def decode_access_token(token: str) -> dict[str, Any]:
    """Decode and validate a signed JWT, returning its claims dict."""
    settings = get_settings()
    payload = jwt.decode(
        token,
        settings.jwt_secret_key,
        algorithms=[settings.jwt_algorithm],
        options={"require": ["exp", "sub"]},
    )
    if not isinstance(payload, dict):
        raise jwt.InvalidTokenError("Token payload must be a JSON object")
    return payload


def _extract_bearer_token(auth_header: str | None) -> str | None:
    """Extract token from an `Authorization: Bearer <token>` header if present."""
    if not auth_header:
        return None
    scheme, _, token = auth_header.strip().partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return token.strip()


async def get_current_admin(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
    access_token: str | None = Cookie(default=None),
    db: AsyncSession = Depends(get_db),
) -> AdminUser:
    """Authenticate an admin/operator from Bearer header or `access_token` cookie."""
    token: str | None = None
    if (
        credentials is not None
        and credentials.scheme.lower() == "bearer"
        and credentials.credentials.strip()
    ):
        token = credentials.credentials.strip()
    elif access_token and access_token.strip():
        token = access_token.strip()

    auth_error = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Not authenticated",
        headers={"WWW-Authenticate": "Bearer"},
    )

    if not token:
        raise auth_error

    try:
        payload = decode_access_token(token)
        sub_raw = payload.get("sub")
        if sub_raw is None:
            raise ValueError("Missing subject claim")
        user_id = int(sub_raw)
    except (jwt.PyJWTError, ValueError, TypeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

    admin_user = await db.get(AdminUser, user_id)
    if admin_user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Admin user not found",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return admin_user


async def require_admin_role(
    current_admin: AdminUser = Depends(get_current_admin),
) -> AdminUser:
    """Enforce that the authenticated user holds the `admin` role."""
    if current_admin.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin role required",
        )
    return current_admin


async def authenticate_ws_token(
    websocket: WebSocket,
    db: AsyncSession | None = None,
) -> dict[str, Any] | None:
    """Validate JWT from `access_token` cookie (with Origin check) or Authorization header."""
    settings = get_settings()
    cookie_token = websocket.cookies.get("access_token")
    bearer_token = _extract_bearer_token(websocket.headers.get("authorization"))

    if cookie_token and cookie_token.strip():
        origin = websocket.headers.get("origin")
        if origin is not None:
            allowed_origins = {o.rstrip("/") for o in settings.cors_origins_list}
            if origin.strip().rstrip("/") not in allowed_origins:
                return None
        token = cookie_token.strip()
    elif bearer_token and bearer_token.strip():
        token = bearer_token.strip()
    else:
        return None

    try:
        payload = decode_access_token(token)
        sub_raw = payload.get("sub")
        if sub_raw is None:
            return None
        user_id = int(sub_raw)
    except (jwt.PyJWTError, ValueError, TypeError):
        return None

    if db is not None:
        admin_user = await db.get(AdminUser, user_id)
    else:
        session_factory = get_session_factory()
        async with session_factory() as session:
            admin_user = await session.get(AdminUser, user_id)

    if admin_user is None or admin_user.role not in ("admin", "operator"):
        return None
    return payload


def _get_state_attr(conn: HTTPConnection, attr: str) -> Any:
    """Fetch an initialized shared resource from `app.state`."""
    value = getattr(conn.app.state, attr, None)
    if value is None:
        raise RuntimeError(f"Application state attribute '{attr}' is not initialized")
    return value


def get_redis(conn: HTTPConnection) -> Redis:
    """Return the shared async Redis client stored on `app.state`."""
    return _get_state_attr(conn, "redis")


def get_arq_pool(conn: HTTPConnection) -> ArqRedis:
    """Return the shared ARQ Redis pool stored on `app.state`."""
    return _get_state_attr(conn, "arq_pool")


def get_whatsapp_client(conn: HTTPConnection) -> WhatsAppClient:
    """Return the shared WhatsApp Cloud API client stored on `app.state`."""
    return _get_state_attr(conn, "whatsapp_client")


def get_shopify_client(conn: HTTPConnection) -> ShopifyClient:
    """Return the shared Shopify Store API client stored on `app.state`."""
    return _get_state_attr(conn, "shopify_client")
