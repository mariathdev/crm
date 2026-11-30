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


def contrast(first, second):
    def luminance(color):
        rgb = [int(channel) / 255 for channel in re.fullmatch(r"rgb\((\d+), (\d+), (\d+)\)", color).groups()]
        linear = [channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4 for channel in rgb]
        return sum(channel * weight for channel, weight in zip(linear, (0.2126, 0.7152, 0.0722)))
    dark, light = sorted((luminance(first), luminance(second)))
    return (light + 0.05) / (dark + 0.05)


def check_brand(page):
    width = page.viewport_size["width"]
    brand = page.get_by_role("link", name="Follow Leadz CRM, in\u00edcio")
    full, mark = brand.locator(".brand-full"), brand.locator(".brand-mark")
    expect(brand).to_be_visible()
    if width >= 1200:
        expect(full).to_be_visible()
        expect(mark).to_be_hidden()
        assert full.bounding_box()["width"] >= 220
    else:
        expect(full).to_be_hidden()
        expect(mark).to_be_visible()
        assert mark.bounding_box()["width"] >= 36
    selected_asset = full if width >= 1200 else mark
    assert selected_asset.evaluate("(image) => image.complete && image.naturalWidth > 0")
    assert page.locator('link[rel="icon"]').get_attribute("href") == "/brand/crm-mark.svg"

    skip = page.get_by_role("link", name="Ir para o conte\u00fado")
    skip.focus()
    page.keyboard.press("Tab")
    expect(brand).to_be_focused()
    styles = page.evaluate("""async () => {
        await document.fonts.ready;
        const body = getComputedStyle(document.body);
        const root = getComputedStyle(document.documentElement);
        const sidebar = getComputedStyle(document.querySelector('.sidebar'));
        const focused = getComputedStyle(document.activeElement);
        const active = getComputedStyle(document.querySelector('.nav-item[aria-current="page"]'));
        return {
          palette: ['navy', 'primary', 'sky', 'pale'].map(name => root.getPropertyValue('--fl-' + name).trim()),
          type: body.fontFamily,
          fontLoaded: [...document.fonts].some(font => font.family === 'Noto Sans' && font.status === 'loaded'),
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          background: sidebar.backgroundColor,
          outline: focused.outlineColor,
          outlineWidth: parseFloat(focused.outlineWidth),
          text: active.color,
          button: active.backgroundColor
        };
    }""")
    assert styles["palette"] == ["#0c1738", "#2463f4", "#a6d8ff", "#d7e9ff"]
    assert "Noto Sans" in styles["type"] and styles["fontLoaded"]
    assert not styles["overflow"]
    focus_ratio = contrast(styles["outline"], styles["background"])
    text_ratio = contrast(styles["text"], styles["button"])
    assert styles["outlineWidth"] >= 2 and focus_ratio >= 3, focus_ratio
    assert text_ratio >= 4.5, text_ratio
    print(f"Marca PostgreSQL {width}px. Foco {focus_ratio:.2f}:1. Texto do item ativo {text_ratio:.2f}:1.")


def check_compact_reflow(page):
    skip = page.locator(".skip-link")
    skip.focus()
    skip.press("Enter")
    expect(page.locator("#main-content")).to_be_focused()
    page.keyboard.press("Tab")
    assert page.evaluate("document.querySelector('main').contains(document.activeElement)")
    for selector, title in (("#nav-board", "Pipeline comercial"), ("#nav-inbox", "Caixa de entrada")):
        page.locator(selector).press("Enter")
        expect(page.locator("#section-name")).to_have_text(title)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        for control in ("#focus-search", "#logout", "#user-menu"):
            bounds = page.locator(control).bounding_box()
            assert bounds and bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= page.viewport_size["width"]
    print(f"Refluxo PostgreSQL {page.viewport_size['width']} px. Foco no conteudo e cabecalho verificados.")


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


def open_demo_conversation(page, context, origin):
    lead = next(lead for lead in api(context, origin, "/board")["leads"] if lead["channel"] == "demo")
    path = f"/leads/{lead['id']}"
    page.locator("#nav-inbox").press("Enter")
    page.locator("#channel-filter").select_option("demo")
    page.locator("#chat-list").get_by_role("button", name=re.compile(re.escape(lead["name"]))).press("Enter")
    expect(page.locator("#lead-name")).to_have_text(lead["name"])
    return path


def retry_unconfirmed_send(page, context, origin):
    path = open_demo_conversation(page, context, origin)
    endpoint = origin + "/api" + path
    body = "Validação sintética de reconexão " + uuid4().hex[:8]
    reply = page.locator("#reply")
    send = page.locator("#send")
    replies = page.locator("#history")
    alert = page.locator("#conversation .error")
    post_keys = []
    accepted = []

    def lose_response(route):
        if route.request.method != "POST":
            route.continue_()
            return
        post_keys.append(route.request.headers.get("idempotency-key"))
        # Hold the original request while checking pending UI state.
        expect(send).to_be_disabled()
        expect(reply).to_have_value(body)
        response = route.fetch()
        accepted.append(response.status)
        route.abort("connectionreset")

    def refuse(route):
        if route.request.method != "POST":
            route.continue_()
            return
        route.fulfill(status=403, content_type="text/plain", body="Forbidden")

    reply.fill(body)
    page.route(endpoint, refuse)
    send.press("Enter")
    expect(alert).to_have_text("A solicitação foi recusada (HTTP 403).")
    expect(reply).to_have_value(body)
    expect(send).to_be_enabled()
    page.unroute(endpoint, refuse)

    context.set_offline(True)
    try:
        with page.expect_event("requestfailed", lambda request: request.url == endpoint and request.method == "POST") as failed:
            send.press("Enter")
        expect(alert).to_contain_text("A operação ficou sem confirmação.")
        expect(reply).to_have_value(body)
    finally:
        context.set_offline(False)

    messages = api(context, origin, path)["messages"]
    assert all(message["body"] != body for message in messages)
    page.route(endpoint, lose_response)
    send.press("Enter")
    expect(alert).to_contain_text("A operação ficou sem confirmação.")
    expect(reply).to_have_value(body)
    expect(send).to_be_enabled()
    assert accepted == [201]
    assert post_keys == [failed.value.headers["idempotency-key"]]
    expect(replies.get_by_text(body, exact=True)).to_have_count(1)

    page.unroute(endpoint, lose_response)
    with page.expect_response(lambda response: response.url == endpoint and response.request.method == "POST") as pending:
        send.press("Enter")
    response = pending.value
    assert response.status == 201
    assert response.request.headers["idempotency-key"] == post_keys[0]
    expect(reply).to_have_value("")
    expect(alert).to_be_hidden()
    expect(replies.get_by_text(body, exact=True)).to_have_count(1)
    messages = api(context, origin, path)["messages"]
    assert sum(message["body"] == body for message in messages) == 1


def send_library_attachment(page, context, origin, expected):
    path = open_demo_conversation(page, context, origin)
    caption = "Validação sintética de anexo " + uuid4().hex[:8]
    page.locator("#reply").fill(caption)

    def open_library_page():
        page.locator("#quick-menu").press("Enter")
        dialog = page.locator("#quick-dialog")
        dialog.get_by_role("button", name="Próxima página").press("Enter")
        return dialog.locator(".saved-row").filter(has_text=expected["file_title"]).get_by_role(
            "button", name="Anexar à resposta", exact=True)

    control = open_library_page()
    with page.expect_response(lambda response: "/api/quick-replies/" in response.url and response.url.endswith("/attachment")) as pending:
        control.press("Enter")
    assert pending.value.status == 200
    expect(page.locator("#quick-dialog")).to_be_hidden()
    expect(page.locator("#attachment-preview")).to_contain_text(expected["filename"])
    expect(page.locator("#reply")).to_have_value(caption)
    expect(page.locator("#reply")).to_be_focused()
    with page.expect_response(lambda response: response.request.method == "POST" and response.url.endswith("/api" + path)) as pending:
        page.locator("#send").press("Enter")
    assert pending.value.status == 201
    expect(page.locator("#history")).to_contain_text(caption)
    expect(page.locator("#attachment-preview").locator("li")).to_have_count(0)
    messages = [message for message in api(context, origin, path)["messages"] if message["body"] == caption]
    assert len(messages) == 1 and messages[0]["attachment"]["name"] == expected["filename"]
    download = context.request.get(origin + "/api/media/" + str(messages[0]["audio_id"]))
    assert download.status == 200 and download.body() == expected["bytes"]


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
    parser.add_argument("--brand-only", action="store_true", help="verifica marca e foco sem alterar dados")
    parser.add_argument("--send-synthetic-attachment", action="store_true")
    parser.add_argument("--simulate-connection-loss", action="store_true")
    args = parser.parse_args()
    origin, email, password = credentials(args.login_file)
    if args.simulate_connection_loss and (
        args.brand_only or urlsplit(origin).port in (None, 4211) or email != "demonstracao@crm.example.test"
    ):
        parser.error("A prova de reconexão exige uma prévia Compose sintética descartável e o modo de produto.")
    if args.send_synthetic_attachment and email != "demonstracao@crm.example.test":
        raise ValueError("O envio simulado exige a prévia sintética provisionada pelo Compose.")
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
                page = open_page(context, origin)
                check_brand(page)
                if args.brand_only:
                    continue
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
                    message_library(page, expected, library.get("writable", False))
                    workflow_preview(page, title, first["body"])
                    saved = api(context, origin, f"/workflows/{draft['id']}?drafts=1")["flow"]
                    assert saved["version"] == 1 and saved["enabled"] is False
                    if args.send_synthetic_attachment:
                        inbox_page = open_page(context, origin)
                        send_library_attachment(inbox_page, context, origin, expected)
                    if args.simulate_connection_loss:
                        retry_unconfirmed_send(open_page(context, origin), context, origin)
                finally:
                    api(context, origin, f"/workflows/{draft['id']}?drafts=1", "DELETE", {"version": 1})
        for width in (640, 320):
            with browser.new_context(viewport={"width": width, "height": 720}) as context:
                api(context, origin, "/auth/login", "POST", {"email": email, "password": password})
                check_compact_reflow(open_page(context, origin))
        if args.brand_only:
            return
        if args.roles_file:
            role_journeys(browser, origin, args.roles_file, expected)
            print("Atendimento, comercial e gerência passaram pelas permissões em desktop e celular.")
    print("Chromium 1440 px e 390 px. Biblioteca, teclado, download e prévia da automação passaram.")
    if args.simulate_connection_loss:
        print("Chromium desktop e celular. Modo offline, resposta perdida, rascunho preservado e repetição com um só efeito no PostgreSQL.")
    if args.send_synthetic_attachment:
        print("Anexo enviado pela conversa no transporte PostgreSQL simulado, com legenda preservada e bytes equivalentes.")


if __name__ == "__main__":
    main()
