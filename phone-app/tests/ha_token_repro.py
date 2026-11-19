"""Reproduce the HA /auth/token content-type bug (PalBridge haPost sends JSON).

Home Assistant's TokenView does (homeassistant/components/auth/__init__.py):

    data = cast(MultiDictProxy[str], await request.post())
    client_id = data.get("client_id")
    if client_id is None or not indieauth.verify_client_id(...):
        return 400 {"error": "invalid_request",
                    "error_description": "Invalid client id"}

aiohttp's Request.post() (verified against installed aiohttp 3.14.3 source):

    content_type = self.content_type
    if content_type not in ("", "application/x-www-form-urlencoded",
                            "multipart/form-data"):
        return empty MultiDict          # ← JSON body is invisible to HA

So a JSON POST to /auth/token always yields 400 "Invalid client id".
HA's own test suite confirms the contract: tests/components/auth/test_init.py
parametrizes /auth/token as "application/x-www-form-urlencoded" and posts
with data= (form), while /auth/login_flow is posted with json=.

This script runs the exact TokenView logic locally and sends the exact
request PalBridge sends today (JSON) vs the fixed request (form).
"""

import asyncio
import json

from aiohttp import ClientSession, web

RESULTS = []


async def token_view(request: web.Request) -> web.Response:
    """The parts of HA TokenView.post that matter for this bug."""
    data = await request.post()  # ← exactly what HA does
    client_id = data.get("client_id")
    if client_id is None:
        return web.json_response(
            {"error": "invalid_request", "error_description": "Invalid client id"},
            status=400,
        )
    if data.get("code") is None and data.get("refresh_token") is None:
        return web.json_response(
            {"error": "invalid_request", "error_description": "Invalid code"},
            status=400,
        )
    # Reached only when the form fields were actually parsed.
    return web.json_response(
        {"access_token": "TOKEN", "seen_fields": sorted(data.keys())}
    )


async def main() -> None:
    app = web.Application()
    app.router.add_post("/auth/token", token_view)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 8124)
    await site.start()
    url = "http://127.0.0.1:8124/auth/token"
    client_id = "http://192.168.1.35:8123/"

    async with ClientSession() as session:
        # 1) EXACTLY what PalBridge.haPost sends today (JSON body + JSON header)
        body = json.dumps(
            {"grant_type": "authorization_code", "code": "x", "client_id": client_id}
        )
        r_json = await session.post(
            url, data=body, headers={"Content-Type": "application/json"}
        )
        j_json = await r_json.json()

        # 2) What the fix sends (application/x-www-form-urlencoded)
        r_form = await session.post(
            url,
            data={
                "grant_type": "authorization_code",
                "code": "x",
                "client_id": client_id,
            },
        )
        j_form = await r_form.json()

    await runner.cleanup()

    print("JSON  (current haPost)      ->", r_json.status, j_json)
    print("form  (fixed)               ->", r_form.status, j_form)

    ok_json = (
        r_json.status == 400
        and j_json.get("error_description") == "Invalid client id"
    )
    ok_form = r_form.status == 200 and "client_id" in j_form.get("seen_fields", [])
    print()
    print("BUG REPRODUCED (JSON invisible to HA):", "PASS" if ok_json else "FAIL")
    print("FIX CONFIRMED (form fields parsed)   :", "PASS" if ok_form else "FAIL")
    raise SystemExit(0 if (ok_json and ok_form) else 1)


asyncio.run(main())
