"""Run individual Authlib OAuth operations over the provider's HTTPX2 transport."""

import json
from contextlib import asynccontextmanager
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import httpx2
from authlib.common.errors import AuthlibBaseError
from authlib.integrations.httpx_client import AsyncOAuth2Client
from authlib.oauth2 import OAuth2Client
from authlib.oauth2.rfc6749 import OAuth2Token

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from auth.config import OidcSettings


class OidcProviderError(Exception):
    """Represent a safe OIDC discovery, token, validation, or refresh failure."""


def parse_provider_json(response: httpx2.Response) -> dict[str, object]:
    """Read one successful provider JSON object with strict JSON handling."""
    if response.status_code != HTTPStatus.OK:
        raise OidcProviderError

    def unique_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
        result: dict[str, object] = {}
        for key, value in pairs:
            if key in result:
                raise OidcProviderError
            result[key] = value
        return result

    try:
        payload = json.loads(
            response.text,
            object_pairs_hook=unique_pairs,
            parse_constant=lambda _value: (_ for _ in ()).throw(OidcProviderError()),
        )
    except ValueError, RecursionError:
        raise OidcProviderError from None
    if not isinstance(payload, dict):
        raise OidcProviderError
    return cast("dict[str, object]", payload)


class _ProviderTransport(httpx2.AsyncBaseTransport):
    """Borrow the provider's connection pool for a short-lived OAuth client."""

    def __init__(self, client: httpx2.AsyncClient) -> None:
        self._client = client

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        return await self._client.send(request, auth=None, follow_redirects=False, stream=True)


class _StrictOAuth2Client(AsyncOAuth2Client):
    """Keep the provider's token response values for application validation."""

    def parse_response_token(self, resp: httpx2.Response) -> OAuth2Token:
        """Validate JSON before Authlib can normalize expiry values."""
        payload = parse_provider_json(resp)
        if "error" in payload:
            raise OidcProviderError
        # Expiry is validated with the application clock before credentials
        # are published. Keep the provider's original values.
        token = OAuth2Token({})
        token.update(payload)
        self.token = token
        return token


class OidcRequestAdapter:
    """Build authorization redirects and run explicitly scoped OAuth operations."""

    def __init__(self, settings: OidcSettings, client: httpx2.AsyncClient) -> None:
        """Reuse the provider's transport without taking ownership of its lifetime."""
        self._settings = settings
        self._transport = _ProviderTransport(client)
        self._authorization_client = OAuth2Client(
            session=None,
            client_id=settings.client_id,
            redirect_uri=settings.redirect_uri,
            scope=settings.scopes,
            code_challenge_method="S256",
        )

    def authorization_url(self, endpoint: str, state: str, nonce: str, verifier: str) -> str:
        """Preserve endpoint query parameters and the supplied login correlation."""
        url, _ = self._authorization_client.create_authorization_url(
            endpoint,
            state=state,
            nonce=nonce,
            code_verifier=verifier,
            response_type="code",
        )
        return url

    async def exchange_code(self, endpoint: str, *, code: str, verifier: str) -> dict[str, object]:
        """Exchange the code and verifier from an accepted login correlation."""
        async with self._oauth_client() as client:
            return await client.fetch_token(
                endpoint, grant_type="authorization_code", code=code, code_verifier=verifier
            )

    async def refresh_token(self, endpoint: str, *, refresh_token: str) -> dict[str, object]:
        """Refresh the explicit token supplied by the locked session."""
        async with self._oauth_client() as client:
            return await client.refresh_token(endpoint, refresh_token=refresh_token)

    async def revoke_token(self, endpoint: str, *, token: str, token_type_hint: str) -> None:
        """Revoke one explicit token using RFC 7009."""
        async with self._oauth_client() as client:
            await client.revoke_token(endpoint, token=token, token_type_hint=token_type_hint)

    @asynccontextmanager
    async def _oauth_client(self) -> AsyncIterator[_StrictOAuth2Client]:
        settings = self._settings
        try:
            async with _StrictOAuth2Client(
                client_id=settings.client_id,
                client_secret=settings.client_secret,
                token_endpoint_auth_method="client_secret_basic",
                revocation_endpoint_auth_method="client_secret_basic",
                redirect_uri=settings.redirect_uri,
                headers={"Accept": "application/json"},
                timeout=settings.http_timeout_seconds,
                follow_redirects=False,
                transport=self._transport,
            ) as client:
                yield client
        except AuthlibBaseError, httpx2.HTTPError:
            raise OidcProviderError from None
