#!/usr/bin/env python3
"""Verify authenticated TLS and SSE against a fresh, synthetic staging volume."""

import argparse
import http.client
import json
import secrets
import ssl
import subprocess
import time
from contextlib import contextmanager
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parents[2]
HOST, PORT = "localhost", 4483
ORIGIN = f"https://{HOST}:{PORT}"
OWNER = "proprietario@example.test"


def container_file(project, service, path):
    return subprocess.check_output(
        ["docker", "compose", "-p", project, "exec", "-T", service, "cat", path],
        cwd=ROOT, text=True, encoding="utf-8", stderr=subprocess.DEVNULL, timeout=5
    ).strip()


def local_ca(project):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        try:
            return container_file(project, "staging-proxy", "/data/caddy/pki/authorities/local/root.crt")
        except subprocess.CalledProcessError:
            time.sleep(.25)
    raise RuntimeError("A CA de staging não ficou disponível.")


def request(tls, method, path, payload=None, cookie="", workspace=None):
    connection = http.client.HTTPSConnection(HOST, PORT, context=tls, timeout=5)
    headers = {}
    body = None
    if payload is not None:
        headers.update({"Content-Type": "application/json", "Origin": ORIGIN})
        body = json.dumps(payload)
    if cookie:
        headers["Cookie"] = cookie
    if workspace is not None:
        headers["X-Workspace-Id"] = workspace
    try:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        return response.status, response.getheaders(), json.loads(response.read())
    finally:
        connection.close()


def session_cookie(headers):
    cookies = SimpleCookie()
    for name, setting in headers:
        if name.lower() == "set-cookie":
            cookies.load(setting)
    session = cookies["follow_leadz_session"]
    assert session["secure"] and session["httponly"] and session["samesite"].lower() == "strict"
    return "; ".join(f"{name}={morsel.coded_value}" for name, morsel in cookies.items())


@contextmanager
def events(tls, cookie):
    connection = http.client.HTTPSConnection(HOST, PORT, context=tls, timeout=5)
    try:
        connection.request("GET", "/api/events", headers={"Cookie": cookie})
        response = connection.getresponse()
        assert response.status == 200 and response.getheader("Content-Type").startswith("text/event-stream")
        assert [response.readline() for _ in range(3)] == [b"event: inbox\n", b"data: ready\n", b"\n"]
        yield response
    finally:
        connection.close()


def verify_staging(project):
    tls = ssl.create_default_context(cadata=local_ca(project))
    flags = request(tls, "GET", "/api/auth/status")
    assert flags[0] == 200 and flags[2] == {"initialized": False, "setupRequired": True}, (
        "Use um projeto Compose de validação com volume novo e dados sintéticos."
    )
    assert "max-age=" in dict((key.lower(), value) for key, value in flags[1])["strict-transport-security"]
    print("TLS com nome verificado, CA de staging e HSTS.")

    link_file = "/var/lib/follow-leadz/setup-private/first-access.txt"
    url = urlsplit(container_file(project, "staging-app", link_file))
    assert (url.scheme, url.netloc, url.path, url.query) == ("https", f"{HOST}:{PORT}", "/login", "")
    setup = parse_qs(url.fragment)["setup"][0]
    status, headers, result = request(tls, "POST", "/api/auth/setup", {
        "email": OWNER, "password": secrets.token_urlsafe(30), "token": setup,
    })
    assert status == 201 and result["user"]["role"] == "owner"
    try:
        container_file(project, "staging-app", link_file)
    except subprocess.CalledProcessError:
        pass
    else:
        raise AssertionError("O arquivo de primeiro acesso deveria ter sido removido.")
    cookie = session_cookie(headers)
    print("Primeiro acesso pela origem HTTPS e cookie Secure, HttpOnly e SameSite=Strict.")

    status, _, result = request(tls, "GET", "/api/auth/me", cookie=cookie)
    assert status == 200 and result["user"]["workspaceId"] == "default"
    status, _, company = request(tls, "POST", "/api/accounts", {"name": "Empresa sintética B"}, cookie)
    assert status == 201
    workspace = company["workspace"]["id"]

    with events(tls, cookie) as response:
        print("O proxy entrega o primeiro evento SSE sem esperar pelo fim da resposta.")
        status, headers, result = request(tls, "POST", "/api/accounts/switch", {"workspaceId": workspace}, cookie)
        assert status == 200 and result["user"]["workspaceId"] == workspace
        assert response.read() == b""
        assert request(tls, "GET", "/api/auth/me", cookie=cookie)[0] == 401
        new_cookie = session_cookie(headers)
    assert request(tls, "GET", "/api/board", cookie=new_cookie, workspace="default")[0] == 409
    print("A troca de empresa invalida a sessão e o SSE anteriores e recusa o contexto desatualizado.")

    with events(tls, new_cookie) as response:
        assert request(tls, "POST", "/api/auth/logout-all", {}, new_cookie)[0] == 200
        assert response.read() == b""
        assert request(tls, "GET", "/api/auth/me", cookie=new_cookie)[0] == 401
        print("SSE encerrado e sessão recusada após o encerramento global.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True, help="Nome do projeto Compose descartável.")
    verify_staging(parser.parse_args().project)
