"""Verifica uma gravação PostgreSQL ao reiniciar a aplicação pelo Compose."""

import argparse
from http.cookiejar import CookieJar
import json
import os
from pathlib import Path
import subprocess
import sys
from urllib.parse import urlsplit
import urllib.request
from uuid import uuid4


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--login-file", required=True, type=Path)
    args = parser.parse_args()
    initial_login = args.login_file.read_bytes()
    _, login, email, password = initial_login.decode("utf-8").splitlines()
    address = urlsplit(login)
    if (address.scheme != "http" or address.hostname != "127.0.0.1" or
            address.path != "/login" or email != "demonstracao@crm.example.test"):
        raise ValueError("A prova exige uma prévia local provisionada pelo Compose.")
    origin = f"http://127.0.0.1:{address.port}"
    client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))

    def api(route, method="GET", data=None, status=200):
        headers = {"Origin": origin}
        if data is not None:
            headers |= {"Content-Type": "application/json", "Idempotency-Key": str(uuid4())}
        request = urllib.request.Request(
            origin + "/api" + route, method=method, headers=headers,
            data=json.dumps(data).encode() if data is not None else None,
        )
        with client.open(request, timeout=15) as response:
            assert response.status == status, (method, route, response.status)
            return json.load(response)

    identity = {"email": email, "password": password}
    api("/auth/login", "POST", identity)
    name = "Ensaio sintético de reinício " + uuid4().hex[:8]
    draft = api("/workflows", "POST", {
        "name": name, "graph": {"start": "stop", "nodes": [{"id": "stop", "type": "stop"}]},
    }, status=201)["flow"]
    route = f"/workflows/{draft['id']}?drafts=1"
    try:
        env = dict(os.environ, CRM_PREVIEW_PORT=str(address.port))
        subprocess.run(["node", "deploy/local-postgres.mjs", "restart-app"], check=True, timeout=270, env=env)
        assert args.login_file.read_bytes() == initial_login, "O reinício alterou o acesso sintético."
        with client.open(origin + "/health/postgres", timeout=5) as response:
            assert response.status == 204 and response.read() == b""
        api("/auth/login", "POST", identity)
        stored = api(route)["flow"]
        assert stored["name"] == name and stored["version"] == draft["version"] and not stored["enabled"]
    finally:
        failed = sys.exc_info()[0] is not None
        try:
            api(route, "DELETE", {"version": draft["version"]})
        except OSError as cleanup:
            if not failed:
                raise
            print(f"O rascunho sintético permanece para conferência ({type(cleanup).__name__}).")
    print("Compose PostgreSQL preservou as credenciais e o rascunho após reiniciar o app.")


if __name__ == "__main__":
    main()
