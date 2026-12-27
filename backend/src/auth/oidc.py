"""Server-owned OpenID Connect Authorization Code and refresh operations."""

import asyncio
import hashlib
import hmac
import math
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, cast
from urllib.parse import urlsplit

import httpx2
from authlib.oidc.core import CodeIDToken, RefreshIDToken
from authlib.oidc.core.util import create_half_hash
from joserfc import jwk, jws, jwt
from joserfc.errors import JoseError

from auth.middleware import AuthenticatedRequest
from auth.oidc_client import OidcProviderError, OidcRequestAdapter, parse_provider_json
from auth.sessions import (
    AuthenticatedSession,
    AuthSessionRepository,
    OidcIdentity,
    ProviderCredentialState,
)
from core.security import AppRole, AuthMode, Principal

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from auth.config import OidcSettings

_JSON_OBJECT = dict[str, object]
_ASCII_CONTROL_END = 0x1F
_ASCII_SPACE = 0x20
_ASCII_DELETE = 0x7F
# The encoded JWS header needs room for provider x5c certificate chains.
_ID_TOKEN_MAX_HEADER_BYTES = 16 * 1024
_ALGORITHM_KEY_REQUIREMENTS: Mapping[str, tuple[str, str | None]] = {
    "RS256": ("RSA", None),
    "RS384": ("RSA", None),
    "RS512": ("RSA", None),
    "PS256": ("RSA", None),
    "PS384": ("RSA", None),
    "PS512": ("RSA", None),
    "ES256": ("EC", "P-256"),
    "ES384": ("EC", "P-384"),
    "ES512": ("EC", "P-521"),
}


def _jwk_allows_algorithm(raw_key: Mapping[str, object], algorithm: str) -> bool:
    """Enforce declared JWK restrictions and compatible asymmetric key material."""
    requirements = _ALGORITHM_KEY_REQUIREMENTS.get(algorithm)
    if requirements is None:
        return False
    key_type, curve = requirements
    return (
        raw_key.get("alg", algorithm) == algorithm
        and raw_key.get("kty") == key_type
        and (curve is None or raw_key.get("crv") == curve)
    )


def _utc_now() -> datetime:
    """Return the current aware UTC time."""
    return datetime.now(UTC)


@dataclass(frozen=True, slots=True)
class OidcDiscovery:
    """Validated provider endpoints used only by the FastAPI BFF."""

    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    jwks_uri: str
    revocation_endpoint: str | None


@dataclass(frozen=True, slots=True)
class OidcTokenResult:
    """Validated initial credentials and stable provider identity."""

    principal: Principal
    identity: OidcIdentity
    credentials: ProviderCredentialState


@dataclass(frozen=True, slots=True, repr=False)
class _SigningKey:
    key: jwk.Key
    algorithms: frozenset[str]


class OidcProvider:
    """Own discovery, signing keys, token exchange, validation, and refresh."""

    def __init__(
        self,
        settings: OidcSettings,
        *,
        client: httpx2.AsyncClient | None = None,
        clock: Callable[[], datetime] = _utc_now,
    ) -> None:
        """Create an unstarted provider client around immutable settings."""
        self.settings = settings
        self._clock = clock
        self._client = client or httpx2.AsyncClient(
            timeout=httpx2.Timeout(settings.http_timeout_seconds),
            follow_redirects=False,
        )
        self._owns_client = client is None
        self._requests = OidcRequestAdapter(settings, self._client)
        self._jws_registry = jws.JWSRegistry(
            algorithms=settings.accepted_algorithms, strict_check_header=False
        )
        self._jws_registry.max_header_length = _ID_TOKEN_MAX_HEADER_BYTES
        self._discovery: OidcDiscovery | None = None
        self._keys: dict[str, _SigningKey] = {}
        self._keys_loaded_at: datetime | None = None

    @property
    def discovery(self) -> OidcDiscovery:
        """Return startup-validated discovery metadata."""
        if self._discovery is None:
            raise RuntimeError("OIDC provider has not completed discovery")
        return self._discovery

    async def start(self) -> None:
        """Load and validate discovery plus the initial signing-key set."""
        self._discovery = await self._load_discovery()
        await self._reload_keys()

    async def close(self) -> None:
        """Close an internally owned HTTP client without touching injected clients."""
        if self._owns_client:
            await self._client.aclose()

    def authorization_url(self, correlation_state: str, nonce: str, verifier: str) -> str:
        """Build a confined Authorization Code + PKCE S256 provider redirect."""
        return self._requests.authorization_url(
            self.discovery.authorization_endpoint, correlation_state, nonce, verifier
        )

    async def exchange_code(
        self,
        *,
        code: str,
        verifier: str,
        nonce: str,
    ) -> OidcTokenResult:
        """Exchange one correlated code and validate the returned ID token."""
        if not code or not verifier or not nonce:
            raise OidcProviderError
        payload = await self._requests.exchange_code(
            self.discovery.token_endpoint, code=code, verifier=verifier
        )
        access_token, refresh_token, expires_in = _initial_token_fields(payload)
        id_token = _required_string(payload, "id_token")
        claims = await self._verify_id_token(
            id_token,
            CodeIDToken,
            {"nonce": nonce},
            access_token=access_token,
            authorization_code=code,
        )
        now = self._now()
        refresh_expires_at = _optional_relative_expiry(payload, "refresh_expires_in", now)
        principal, subject = self._principal_from_claims(claims)
        audience = claims["aud"]
        return OidcTokenResult(
            principal=principal,
            identity=OidcIdentity(
                issuer=self.settings.issuer,
                subject=subject,
                audiences=(audience,) if isinstance(audience, str) else tuple(audience),
                nonce=nonce,
                auth_time=claims.get("auth_time"),
            ),
            credentials=ProviderCredentialState(
                access_token=access_token,
                refresh_token=refresh_token,
                access_token_expires_at=_relative_expiry(now, expires_in),
                refresh_token_expires_at=refresh_expires_at,
            ),
        )

    async def authenticate_session(
        self,
        repository: AuthSessionRepository,
        lookup_token: str,
    ) -> AuthenticatedRequest | None:
        """Resolve and refresh one opaque cookie session without changing ownership."""
        session = repository.get_session(lookup_token)
        if session is None:
            return None
        try:
            session = await self._refresh_if_needed(repository, session)
        except OidcProviderError:
            repository.delete_session(lookup_token)
            return None
        return AuthenticatedRequest(
            principal=session.principal,
            owner_context=session.owner_context,
            csrf_token=session.csrf_token,
            session_lookup_token=session.lookup_token,
        )

    async def revoke(self, session: AuthenticatedSession) -> None:
        """Best-effort revoke refresh then access credentials after local logout."""
        endpoint = self.discovery.revocation_endpoint
        if endpoint is None:
            return
        credentials = session.provider_credentials
        for token, hint in (
            (credentials.refresh_token, "refresh_token"),
            (credentials.access_token, "access_token"),
        ):
            try:
                await self._requests.revoke_token(endpoint, token=token, token_type_hint=hint)
            except OidcProviderError:
                continue

    async def _refresh_if_needed(
        self,
        repository: AuthSessionRepository,
        session: AuthenticatedSession,
    ) -> AuthenticatedSession:
        now = self._now()
        if session.authentication_expires_at <= now:
            raise OidcProviderError
        credentials = session.provider_credentials
        if credentials.access_token_expires_at > now + timedelta(
            seconds=self.settings.refresh_leeway_seconds
        ):
            return session
        async with session.refresh_lock:
            current = repository.get_session(session.lookup_token)
            if current is None:
                raise OidcProviderError
            now = self._now()
            if current.authentication_expires_at <= now:
                raise OidcProviderError
            current_credentials = current.provider_credentials
            if current_credentials.access_token_expires_at > now + timedelta(
                seconds=self.settings.refresh_leeway_seconds
            ):
                return current
            operation = asyncio.create_task(self._refresh_and_publish(repository, current))
            # A success-only signal avoids Python 3.14 shield logging an inner
            # exception before we retrieve it after caller cancellation.
            settled: asyncio.Future[None] = asyncio.get_running_loop().create_future()
            operation.add_done_callback(lambda _operation: settled.set_result(None))
            cancellation_requested = False
            try:
                while not operation.done():
                    try:
                        await asyncio.shield(settled)
                    except asyncio.CancelledError:
                        # Keep the session lock until rotation and publication
                        # settle, including when the caller is cancelled again.
                        cancellation_requested = True
                operation.result()
                # Publication and resuming this request are separate loop turns;
                # logout or expiry may have won after the protected task ended.
                updated = repository.get_session(current.lookup_token)
                if updated is None:
                    raise OidcProviderError
                return updated
            finally:
                if cancellation_requested:
                    # Observe failures even when cancellation wins. The protected
                    # transaction invalidates unusable credentials before unlock.
                    if not operation.cancelled():
                        operation.exception()
                    raise asyncio.CancelledError from None

    async def _refresh_and_publish(
        self,
        repository: AuthSessionRepository,
        current: AuthenticatedSession,
    ) -> AuthenticatedSession:
        """Settle one refresh while its caller retains the session's lock."""
        try:
            refreshed_principal, refreshed_credentials = await self._refresh(current)
            updated = repository.replace_provider_credentials(
                current.lookup_token,
                principal=refreshed_principal,
                provider_credentials=refreshed_credentials,
            )
            if updated is None:
                raise OidcProviderError
            if updated.authentication_expires_at <= self._now():
                raise OidcProviderError
            return updated
        except Exception, asyncio.CancelledError:
            # Rotation may already have consumed the old token. Invalidate on
            # any unsuccessful transaction before a waiting request can retry it.
            repository.delete_session(current.lookup_token)
            raise

    async def _refresh(
        self,
        session: AuthenticatedSession,
    ) -> tuple[Principal, ProviderCredentialState]:
        now = self._now()
        current = session.provider_credentials
        if current.refresh_token_expires_at is not None and current.refresh_token_expires_at <= now:
            raise OidcProviderError
        payload = await self._requests.refresh_token(
            self.discovery.token_endpoint, refresh_token=current.refresh_token
        )
        access_token = _required_string(payload, "access_token")
        _require_bearer(payload)
        expires_in = _positive_seconds(payload, "expires_in")
        refresh_token = _optional_string(payload, "refresh_token") or current.refresh_token
        refresh_expires_at = _optional_relative_expiry(payload, "refresh_expires_in", now)
        if refresh_expires_at is None:
            refresh_expires_at = current.refresh_token_expires_at

        id_token = _optional_string(payload, "id_token")
        principal = session.principal
        if id_token is not None:
            original = session.identity
            original_claims: _JSON_OBJECT = {
                "iss": original.issuer,
                "sub": original.subject,
                "aud": list(original.audiences),
                "nonce": original.nonce,
            }
            if original.auth_time is not None:
                original_claims["auth_time"] = original.auth_time
            claims = await self._verify_id_token(
                id_token,
                RefreshIDToken,
                {"original": original_claims},
                access_token=access_token,
            )
            principal, _ = self._principal_from_claims(claims)

        return (
            principal,
            ProviderCredentialState(
                access_token=access_token,
                refresh_token=refresh_token,
                access_token_expires_at=_relative_expiry(now, expires_in),
                refresh_token_expires_at=refresh_expires_at,
            ),
        )

    async def _load_discovery(self) -> OidcDiscovery:
        payload = await self._get_json(self.settings.discovery_url)
        issuer = _required_string(payload, "issuer")
        if issuer != self.settings.issuer:
            raise OidcProviderError
        authorization_endpoint = self._provider_endpoint(payload, "authorization_endpoint")
        token_endpoint = self._provider_endpoint(payload, "token_endpoint")
        jwks_uri = self._provider_endpoint(payload, "jwks_uri")
        revocation_endpoint = self._optional_provider_endpoint(payload, "revocation_endpoint")
        _require_supported(payload, "response_types_supported", "code")
        _require_supported(payload, "code_challenge_methods_supported", "S256")
        _require_supported(
            payload,
            "token_endpoint_auth_methods_supported",
            "client_secret_basic",
        )
        return OidcDiscovery(
            issuer=issuer,
            authorization_endpoint=authorization_endpoint,
            token_endpoint=token_endpoint,
            jwks_uri=jwks_uri,
            revocation_endpoint=revocation_endpoint,
        )

    async def _get_json(self, url: str) -> _JSON_OBJECT:
        try:
            response = await self._client.get(
                url,
                headers={"Accept": "application/json"},
                timeout=self.settings.http_timeout_seconds,
            )
        except httpx2.HTTPError as exc:
            raise OidcProviderError from exc
        return parse_provider_json(response)

    async def _reload_keys(self) -> None:
        payload = await self._get_json(self.discovery.jwks_uri)
        raw_keys = payload.get("keys")
        if not isinstance(raw_keys, list) or not raw_keys:
            raise OidcProviderError
        keys: dict[str, _SigningKey] = {}
        try:
            for raw_key in raw_keys:
                if not isinstance(raw_key, dict):
                    raise OidcProviderError
                kid = raw_key.get("kid")
                if not isinstance(kid, str) or not kid or kid in keys:
                    raise OidcProviderError
                if raw_key.get("use") not in {None, "sig"}:
                    continue
                key_ops = raw_key.get("key_ops")
                if key_ops is not None and (
                    not isinstance(key_ops, list) or "verify" not in key_ops
                ):
                    continue
                algorithms = frozenset(
                    algorithm
                    for algorithm in self.settings.accepted_algorithms
                    if _jwk_allows_algorithm(raw_key, algorithm)
                )
                if not algorithms:
                    continue
                keys[kid] = _SigningKey(jwk.import_key(raw_key), algorithms)
        except JoseError, ValueError, TypeError, KeyError:
            # Key import errors can include raw provider material.
            raise OidcProviderError from None
        if not keys:
            raise OidcProviderError
        self._keys = keys
        self._keys_loaded_at = self._now()

    async def _signing_key(self, token: str) -> tuple[str, jwk.Key]:
        try:
            header: object = jws.extract_compact(
                token.encode("ascii"), registry=self._jws_registry
            ).headers()
        except JoseError, TypeError, ValueError, RecursionError:
            raise OidcProviderError from None
        if not isinstance(header, dict):
            raise OidcProviderError
        algorithm = header.get("alg")
        kid = header.get("kid")
        if (
            not isinstance(algorithm, str)
            or algorithm not in self.settings.accepted_algorithms
            or not isinstance(kid, str)
            or not kid
        ):
            raise OidcProviderError
        loaded_at = self._keys_loaded_at
        if (
            loaded_at is None
            or loaded_at + timedelta(seconds=self.settings.jwks_cache_seconds) <= self._now()
        ):
            await self._reload_keys()
        key = self._keys.get(kid)
        if key is None:
            await self._reload_keys()
            key = self._keys.get(kid)
        if key is None or algorithm not in key.algorithms:
            raise OidcProviderError
        return algorithm, key.key

    async def _verify_id_token(
        self,
        token: str,
        claims_class: type[CodeIDToken],
        params: Mapping[str, object],
        *,
        access_token: str,
        authorization_code: str | None = None,
    ) -> CodeIDToken:
        algorithm, key = await self._signing_key(token)
        try:
            decoded = jwt.decode(token, key, registry=self._jws_registry)
            claims = claims_class(
                decoded.claims,
                decoded.header,
                {"iss": {"value": self.settings.issuer}},
                {"client_id": self.settings.client_id, "access_token": access_token, **params},
            )
            _validate_claim_shape(claims)
            _hash_claim(claims.get("at_hash"), access_token)
            # Authlib compares numeric dates directly. Preserve fractional
            # seconds from the application clock despite its integer annotation.
            claims.validate(
                now=self._now().timestamp(),  # type: ignore[arg-type]
                leeway=self.settings.clock_skew_seconds,
            )
        except JoseError, TypeError, ValueError, RecursionError:
            raise OidcProviderError from None
        if authorization_code is not None:
            c_hash = _hash_claim(claims.get("c_hash"), authorization_code)
            if c_hash is not None:
                # The authorization-code claims validator handles at_hash.
                expected = create_half_hash(authorization_code, algorithm)
                if expected is None or not hmac.compare_digest(c_hash.encode("ascii"), expected):
                    raise OidcProviderError
        return claims

    def _principal_from_claims(self, claims: Mapping[str, object]) -> tuple[Principal, str]:
        subject = claims.get("sub")
        if not isinstance(subject, str) or not subject:
            raise OidcProviderError
        roles = self._mapped_roles(claims.get(self.settings.role_claim))
        principal = Principal(
            principal_id=oidc_principal_id(self.settings.issuer, subject),
            roles=roles,
            auth_mode=AuthMode.OIDC,
        )
        return principal, subject

    def _mapped_roles(self, claim: object) -> frozenset[AppRole]:
        values: tuple[str, ...]
        if isinstance(claim, str):
            values = (claim,)
        elif isinstance(claim, list) and all(isinstance(value, str) for value in claim):
            values = tuple(cast("list[str]", claim))
        else:
            return frozenset()
        roles: set[AppRole] = set()
        for value in values:
            roles.update(self.settings.role_mapping.get(value, ()))
        return frozenset(roles)

    def _provider_endpoint(self, payload: Mapping[str, object], name: str) -> str:
        return self._validate_provider_url(_required_string(payload, name))

    def _optional_provider_endpoint(self, payload: Mapping[str, object], name: str) -> str | None:
        value = _optional_string(payload, name)
        return None if value is None else self._validate_provider_url(value)

    def _validate_provider_url(self, value: str) -> str:
        parsed = urlsplit(value)
        try:
            _ = parsed.port
        except ValueError as exc:
            raise OidcProviderError from exc
        if (
            parsed.scheme not in {"http", "https"}
            or parsed.hostname is None
            or parsed.username is not None
            or parsed.password is not None
            or parsed.fragment
            or any(
                ord(character) <= _ASCII_SPACE or ord(character) == _ASCII_DELETE
                for character in value
            )
        ):
            raise OidcProviderError
        if parsed.scheme == "http":
            configured_issuer = urlsplit(self.settings.issuer)
            if configured_issuer.scheme != "http" or parsed.hostname not in {
                "localhost",
                "127.0.0.1",
                "::1",
            }:
                raise OidcProviderError
        return value

    def _now(self) -> datetime:
        value = self._clock()
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("OIDC clock must be timezone-aware")
        return value.astimezone(UTC)


def oidc_principal_id(issuer: str, subject: str) -> str:
    """Derive a non-reversible, collision-safe ID from verified OIDC identity."""
    digest = hashlib.sha256()
    digest.update(b"rabbitmq-topology-oidc-principal-v1\x00")
    for value in (issuer, subject):
        encoded = value.encode("utf-8")
        digest.update(len(encoded).to_bytes(8, "big"))
        digest.update(encoded)
    return f"oidc:{digest.hexdigest()}"


def validate_return_to(value: str | None) -> str:
    """Accept only a confined origin-relative non-API application target."""
    if value is None:
        return "/"
    if (
        not value.startswith("/")
        or value.startswith("//")
        or value.startswith("/api")
        or "\\" in value
        or "#" in value
        or any(
            ord(character) <= _ASCII_CONTROL_END or ord(character) == _ASCII_DELETE
            for character in value
        )
    ):
        raise ValueError("return_to must be a confined application path")
    parsed = urlsplit(value)
    if parsed.scheme or parsed.netloc or parsed.fragment:
        raise ValueError("return_to must be a confined application path")
    return value


def _required_string(payload: Mapping[str, object], name: str) -> str:
    value = payload.get(name)
    if not isinstance(value, str) or not value:
        raise OidcProviderError
    return value


def _optional_string(payload: Mapping[str, object], name: str) -> str | None:
    value = payload.get(name)
    if value is None:
        return None
    if not isinstance(value, str) or not value:
        raise OidcProviderError
    return value


def _positive_seconds(payload: Mapping[str, object], name: str) -> int:
    value = payload.get(name)
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise OidcProviderError
    return value


def _optional_relative_expiry(
    payload: Mapping[str, object], name: str, now: datetime
) -> datetime | None:
    if name not in payload:
        return None
    return _relative_expiry(now, _positive_seconds(payload, name))


def _relative_expiry(now: datetime, seconds: int) -> datetime:
    """Convert a validated duration without leaking arithmetic overflow."""
    try:
        return now + timedelta(seconds=seconds)
    except OverflowError as exc:
        raise OidcProviderError from exc


def _require_bearer(payload: Mapping[str, object]) -> None:
    token_type = payload.get("token_type")
    if not isinstance(token_type, str) or token_type.casefold() != "bearer":
        raise OidcProviderError


def _initial_token_fields(payload: Mapping[str, object]) -> tuple[str, str, int]:
    access_token = _required_string(payload, "access_token")
    refresh_token = _required_string(payload, "refresh_token")
    _require_bearer(payload)
    return access_token, refresh_token, _positive_seconds(payload, "expires_in")


def _numeric_date(claims: Mapping[str, object], name: str) -> float:
    value = claims.get(name)
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise OidcProviderError
    try:
        numeric_date = float(value)
    except OverflowError as exc:
        raise OidcProviderError from exc
    if not math.isfinite(numeric_date):
        raise OidcProviderError
    return numeric_date


def _validate_claim_shape(claims: Mapping[str, object]) -> None:
    """Preserve the application's stricter claim checks alongside Authlib."""
    if _numeric_date(claims, "exp") <= _numeric_date(claims, "iat"):
        raise OidcProviderError
    if "nbf" in claims:
        _numeric_date(claims, "nbf")
    if claims.get("auth_time") is not None:
        _numeric_date(claims, "auth_time")
    audience = claims.get("aud")
    if isinstance(audience, list) and "" in audience:
        raise OidcProviderError
    azp = claims.get("azp")
    if azp is not None and (not isinstance(azp, str) or not azp):
        raise OidcProviderError


def _require_supported(payload: Mapping[str, object], name: str, required: str) -> None:
    value = payload.get(name)
    if value is None:
        return
    if not isinstance(value, list) or required not in value:
        raise OidcProviderError


def _hash_claim(value: object, source: str) -> str | None:
    """Validate the ASCII representation required by OIDC hash claims."""
    if value is None:
        return None
    if not isinstance(value, str) or not value or not value.isascii() or not source.isascii():
        raise OidcProviderError
    return value
