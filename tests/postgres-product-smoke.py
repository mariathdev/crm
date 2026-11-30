"""Exercita jornadas de produto na prévia PostgreSQL com massa exclusivamente sintética."""

import argparse
import json
from pathlib import Path
import re
from urllib.parse import urlsplit
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright


def credentials(path):
    _, login, email, password = path.read_text(encoding="utf-8").splitlines()
    address = urlsplit(login)
    if address.scheme != "http" or address.hostname != "127.0.0.1" or address.path != "/login":
        raise ValueError("A prova exige a prévia PostgreSQL local.")
    if not email.endswith(".example.test") and not email.endswith("@example.test"):
        raise ValueError("A prova exige uma conta sintética.")
    return f"{address.scheme}://{address.netloc}", email, password


def api(context, origin, path, method="GET", data=None, status=200):
    headers = {"Origin": origin}
    if method != "GET":
        headers["Idempotency-Key"] = str(uuid4())
    response = context.request.fetch(origin + "/api" + path, method=method, headers=headers, data=data)
    if response.status != status:
        raise AssertionError(f"Resposta HTTP {response.status} para {method} {path}. Esperado {status}.")
    return response.json()


def open_page(context, origin):
    page = context.new_page()
    page.set_default_timeout(7000)
    page.goto(origin + "/", wait_until="load")
    page.evaluate("async () => { await window.crmSessionReady; }")
    return page


def message_library(page, expected, writable):
    if writable:
        page.locator("#nav-resources").press("Enter")
    else:
        page.locator("#quick-menu").evaluate("(button) => button.click()")
    dialog = page.locator("#quick-dialog")
    expect(dialog.get_by_text(expected["first_title"], exact=True)).to_be_visible()
    if writable:
        expect(dialog.locator("#quick-form")).to_be_visible()
    else:
        expect(dialog.locator("#quick-form")).to_be_hidden()
    with page.expect_response(lambda response: "/api/quick-replies?after=" in response.url) as pending_page:
        dialog.get_by_role("button", name="Próxima página").press("Enter")
    assert pending_page.value.status == 200
    assert pending_page.value.url.endswith("/api/quick-replies?after=50")
    assert pending_page.value.json()["nextAfter"] is None
    document = dialog.locator("summary").get_by_text(expected["file_title"], exact=True)
    expect(document).to_be_visible()
    document.press("Space")
    expect(dialog.locator("details[open]").filter(has_text=expected["file_title"])).to_have_count(1)
    button = dialog.get_by_role("button", name="Baixar " + expected["filename"])
    page.keyboard.press("Tab")
    expect(button).to_be_focused()
    with page.expect_download() as pending:
        page.keyboard.press("Enter")
    download = pending.value
    assert download.suggested_filename == expected["filename"]
    assert download.path().read_bytes() == expected["bytes"]
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    expect(dialog.locator("#quick-list")).to_be_empty()


def workflow_preview(page, title, expected_text):
    page.evaluate("window.openWorkflowStudio()")
    region = page.get_by_role("region", name="Automações", exact=True)
    expect(region.get_by_role("heading", name="Automações arquivadas")).to_be_visible()
    region.get_by_role("button", name="Rascunhos", exact=True).press("Enter")
    card = region.locator(".wf-flow-card").filter(has_text=title)
    card.get_by_role("button", name="Abrir fluxo").press("Enter")
    expect(region.get_by_role("textbox", name="Nome da automação")).to_have_value(title)
    expect(region.get_by_text("Ativar fluxo", exact=True)).to_have_count(0)
    region.get_by_role("button", name="Prévia dos caminhos").press("Enter")
    dialog = page.get_by_role("dialog", name="Prévia dos caminhos")
    dialog.get_by_role("button", name="Executar simulação").press("Enter")
    expect(dialog.get_by_role("log")).to_contain_text(expected_text)
    expect(dialog.get_by_role("log")).to_contain_text("Fim desta jornada.")
    page.keyboard.press("Escape")
    expect(dialog).to_have_count(0)


def role_journeys(browser, origin, roles_file, expected):
    cases = {
        "atendimento": (True, True, False, False),
        "comercial": (False, True, False, False),
        "gerencia": (True, True, True, True),
    }
    roles = {}
    for account in json.loads(roles_file.read_text(encoding="utf-8")):
        email = account["email"]
        label, _, host = email.partition("@")
        if label not in cases or label in roles or not host.endswith(".example.test"):
            raise ValueError("O arquivo precisa conter apenas os três papéis sintéticos.")
        roles[label] = account
    if set(roles) != set(cases):
        raise ValueError("Faltam contas sintéticas no ensaio de papéis.")
    for width, height in [(1440, 900), (390, 844)]:
        for role, (inbox, leads, automations, manage_library) in cases.items():
            with browser.new_context(viewport={"width": width, "height": height}, accept_downloads=True) as context:
                account = roles[role]
                api(context, origin, "/auth/login", "POST", account)
                api(context, origin, "/board")
                api(context, origin, "/workflows", status=200 if automations else 403)
                if inbox:
                    library = api(context, origin, "/quick-replies")
                    assert library["writable"] == manage_library
                else:
                    api(context, origin, "/quick-replies", status=403)
                if not manage_library:
                    api(context, origin, "/quick-replies", "POST", {"title": "QA", "body": "Perfil sem escrita"}, status=403)
                page = open_page(context, origin)
                for selector, visible in (
                    ("#nav-inbox", inbox), ("#nav-board", leads), ("#open-automation", automations),
                    ("#nav-resources", manage_library),
                ):
                    marker = re.compile(r"\bcrm-permission-denied\b")
                    item = expect(page.locator(selector))
                    if visible:
                        item.not_to_have_class(marker)
                    else:
                        item.to_have_class(marker)
                if inbox:
                    message_library(page, expected, manage_library)
                if automations:
                    page.evaluate("window.openWorkflowStudio()")
                    expect(page.get_by_role("heading", name="Automações arquivadas")).to_be_visible()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--login-file", required=True, type=Path)
    parser.add_argument("--chromium")
    parser.add_argument("--roles-file", type=Path)
    args = parser.parse_args()
    origin, email, password = credentials(args.login_file)
    expected = {
        "first_title": "Modelo sintético 01",
        "file_title": "Documento sintético da biblioteca",
        "filename": "Modelo de documento.csv",
        "bytes": b"id;nome\n1;sintetico\n",
    }
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium)
        for width, height in [(1440, 900), (390, 844)]:
            with browser.new_context(viewport={"width": width, "height": height}, accept_downloads=True) as context:
                api(context, origin, "/auth/login", "POST", {"email": email, "password": password})
                library = api(context, origin, "/quick-replies")
                assert library["archiveOnly"] is True and len(library["replies"]) == 50
                first = library["replies"][0]
                title = "QA de produto " + uuid4().hex[:8]
                draft = api(context, origin, "/workflows", "POST", {
                    "name": title,
                    "graph": {"start": "answer", "nodes": [
                        {"id": "answer", "type": "message", "quickId": first["id"], "next": "stop"},
                        {"id": "stop", "type": "stop"},
                    ]},
                }, status=201)["flow"]
                try:
                    page = open_page(context, origin)
                    message_library(page, expected, library.get("writable", False))
                    workflow_preview(page, title, first["body"])
                    saved = api(context, origin, f"/workflows/{draft['id']}?drafts=1")["flow"]
                    assert saved["version"] == 1 and saved["enabled"] is False
                finally:
                    api(context, origin, f"/workflows/{draft['id']}?drafts=1", "DELETE", {"version": 1})
        if args.roles_file:
            role_journeys(browser, origin, args.roles_file, expected)
            print("Atendimento, comercial e gerência passaram pelas permissões em desktop e celular.")
    print("Chromium 1440 px e 390 px. Biblioteca, teclado, download e prévia da automação passaram.")


if __name__ == "__main__":
    main()
