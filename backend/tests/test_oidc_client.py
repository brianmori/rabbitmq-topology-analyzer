import asyncio
import base64
from urllib.parse import parse_qs

import httpx2
import pytest

from auth.oidc_client import OidcProviderError, OidcRequestAdapter
from test_oidc import _settings


def test_authlib_adapter_authenticates_every_provider_post_without_sharing_tokens() -> None:
    async def run() -> None:
        requests: list[httpx2.Request] = []

        def handle(request: httpx2.Request) -> httpx2.Response:
            requests.append(request)
            return httpx2.Response(
                200, json={"access_token": "opaque-provider-token", "expires_at": []}
            )

        settings = _settings(client_id="client+: %é中", client_secret="secret+:% spaceé")
        async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as client:
            adapter = OidcRequestAdapter(settings, client)
            token_endpoint = "https://provider.test/token?tenant=one"
            revocation_endpoint = "https://provider.test/revoke?tenant=one"
            exchanged = await adapter.exchange_code(
                token_endpoint, code="one+:% é", verifier="fixture-verifier"
            )
            refreshed = await adapter.refresh_token(token_endpoint, refresh_token="refresh+:% é")
            await adapter.revoke_token(
                revocation_endpoint, token="refresh+:% é", token_type_hint="refresh_token"
            )
            await adapter.revoke_token(
                revocation_endpoint, token="access+:% é", token_type_hint="access_token"
            )

            # The provider's raw expiry hint is left for the application to ignore.
            assert exchanged == {"access_token": "opaque-provider-token", "expires_at": []}
            assert refreshed == {**exchanged, "refresh_token": "refresh+:% é"}
            forms = [
                (
                    "token",
                    {
                        "grant_type": "authorization_code",
                        "code": "one+:% é",
                        "redirect_uri": settings.redirect_uri,
                        "code_verifier": "fixture-verifier",
                    },
                ),
                ("token", {"grant_type": "refresh_token", "refresh_token": "refresh+:% é"}),
                ("revoke", {"token": "refresh+:% é", "token_type_hint": "refresh_token"}),
                ("revoke", {"token": "access+:% é", "token_type_hint": "access_token"}),
            ]

            assert len(requests) == len(forms)
            for request, (path, form) in zip(requests, forms, strict=True):
                scheme, encoded = request.headers["Authorization"].split(" ", 1)
                assert scheme == "Basic"
                # Literal wire bytes catch double-encoding of reserved characters
                # and preserve Authlib's encoding of spaces and Unicode.
                assert base64.b64decode(encoded, validate=True) == (
                    b"client%2B%3A%20%25%C3%A9%E4%B8%AD:secret%2B%3A%25%20space%C3%A9"
                )
                assert str(request.url) == f"https://provider.test/{path}?tenant=one"
                assert request.method == "POST"
                assert request.headers["Content-Type"].startswith(
                    "application/x-www-form-urlencoded"
                )
                assert request.headers["Accept"] == "application/json"
                assert parse_qs(request.content.decode("ascii")) == {
                    key: [value] for key, value in form.items()
                }
                assert set(request.extensions["timeout"].values()) == {5}

    asyncio.run(run())


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
@pytest.mark.parametrize("operation", ["exchange", "refresh", "revoke"])
def test_authlib_adapter_never_follows_credential_post_redirects(
    status: int, operation: str
) -> None:
    async def run() -> None:
        requests: list[httpx2.Request] = []

        def handle(request: httpx2.Request) -> httpx2.Response:
            requests.append(request)
            return httpx2.Response(status, headers={"Location": "https://other.test/token"})

        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(handle), follow_redirects=True
        ) as client:
            adapter = OidcRequestAdapter(_settings(), client)
            endpoint = "https://provider.test/token"
            if operation == "revoke":
                await adapter.revoke_token(
                    endpoint, token="secret", token_type_hint="refresh_token"
                )
            else:
                with pytest.raises(OidcProviderError):
                    if operation == "exchange":
                        await adapter.exchange_code(endpoint, code="secret", verifier="verifier")
                    else:
                        await adapter.refresh_token(endpoint, refresh_token="secret")
            assert len(requests) == 1
            assert requests[0].url.host == "provider.test"

    asyncio.run(run())
