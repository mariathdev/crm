"""Exercita jornadas de produto na prévia PostgreSQL com massa exclusivamente sintética."""

import argparse
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from secrets import token_urlsafe
import subprocess
from time import monotonic
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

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
    response = context.request.fetch(
        origin + "/api" + path, method=method, headers=headers, data=data, max_redirects=0,
    )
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
    # Em tela estreita o menu é uma gaveta: a assinatura só aparece com ela aberta, e na versão completa.
    compact = width <= 960
    if compact:
        page.locator("#nav-toggle").click()
    brand = page.get_by_role("link", name="Follow Leadz CRM, início")
    full, mark = brand.locator(".brand-full"), brand.locator(".brand-mark")
    expect(brand).to_be_visible()
    if width >= 1200 or compact:
        expect(full).to_be_visible()
        expect(mark).to_be_hidden()
        assert full.bounding_box()["width"] >= (220 if width >= 1200 else 180)
    else:
        expect(full).to_be_hidden()
        expect(mark).to_be_visible()
        assert mark.bounding_box()["width"] >= 36
    selected_asset = full if width >= 1200 or compact else mark
    assert selected_asset.evaluate("(image) => image.complete && image.naturalWidth > 0")
    assert "/brand/crm-favicon.ico" in page.locator('link[rel="icon"]').evaluate_all("(links) => links.map((link) => link.getAttribute('href'))")

    if compact:
        brand.focus()
    else:
        skip = page.get_by_role("link", name="Ir para o conteúdo")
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
    if compact:
        page.keyboard.press("Escape")
        expect(page.locator("#nav-toggle")).to_be_focused()


def check_access_brand(page, origin):
    for path in ("/login", "/invite/default"):
        page.goto(origin + path, wait_until="load")
        assert "/brand/crm-favicon.ico" in page.locator('link[rel="icon"]').evaluate_all("(links) => links.map((link) => link.getAttribute('href'))")
        # A assinatura aparece uma vez por tela: a versão clara no cartão (celular, convite) ou a escura no painel (login no desktop).
        logo = page.locator('main img[src^="/brand/crm-logo"]:visible').first
        expect(logo).to_be_visible()
        assert logo.evaluate("(image) => image.complete && image.naturalWidth > 0")
        assert logo.bounding_box()["width"] >= 220
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
    icon = page.request.get(origin + "/brand/crm-favicon.ico")
    assert icon.ok and icon.headers["content-type"] == "image/x-icon"
    assert icon.body().startswith(b"\x00\x00\x01\x00")
    print(f"Login e convite a {page.viewport_size['width']} px. Assinatura SVG e favicon ICO verificados.")
    page.close()


def open_nav(page, selector):
    """Aciona um item do menu; no celular o menu é uma gaveta que precisa ser aberta antes."""
    toggle = page.locator("#nav-toggle")
    if toggle.is_visible() and toggle.get_attribute("aria-expanded") != "true":
        toggle.click()
    page.locator(selector).press("Enter")


def check_compact_reflow(page):
    skip = page.locator(".skip-link")
    skip.focus()
    skip.press("Enter")
    expect(page.locator("#main-content")).to_be_focused()
    page.keyboard.press("Tab")
    assert page.evaluate("document.querySelector('main').contains(document.activeElement)")
    for selector, title in (("#nav-board", "Pipeline comercial"), ("#nav-inbox", "Caixa de entrada")):
        # O menu é uma gaveta: abre pelo botão do cabeçalho e fecha sozinho ao escolher um item.
        page.locator("#nav-toggle").click()
        expect(page.locator("#nav-toggle")).to_have_attribute("aria-expanded", "true")
        page.locator(selector).press("Enter")
        expect(page.locator("#nav-toggle")).to_have_attribute("aria-expanded", "false")
        expect(page.locator("#section-name")).to_have_text(title)
        overflow = page.evaluate("document.documentElement.scrollWidth - innerWidth")
        if overflow > 0:
            culprits = page.evaluate("""() => {
                const scrolls = (e) => { for (let n = e.parentElement; n && n !== document.body; n = n.parentElement) { const o = getComputedStyle(n).overflowX; if (o !== 'visible') return true; } return false; };
                return [...document.querySelectorAll('body *')].filter(e => e.getClientRects().length && e.getBoundingClientRect().right > innerWidth + 1 && !scrolls(e)).slice(0, 8).map(e => e.tagName + '#' + e.id + '.' + e.className + ' ' + Math.round(e.getBoundingClientRect().right) + ' w=' + innerWidth);
            }""")
            raise AssertionError(f"Transbordamento horizontal de {overflow}px em {selector}: {culprits}")
        for control in ("#focus-search", "#logout", "#user-menu"):
            bounds = page.locator(control).bounding_box()
            assert bounds and bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= page.viewport_size["width"]
    print(f"Refluxo PostgreSQL {page.viewport_size['width']} px. Foco no conteudo e cabecalho verificados.")


def message_library(page, expected, writable):
    if writable:
        if page.viewport_size["width"] <= 960:
            page.locator("#nav-toggle").click()
        page.locator("#nav-resources").press("Enter")
    else:
        if not page.locator("#quick-menu").is_visible():
            page.locator("#composer-options > summary").press("Enter")
        page.locator("#quick-menu").press("Enter")
    dialog = page.locator("#quick-dialog")
    expect(dialog.get_by_text(expected["first_title"], exact=True)).to_be_visible()
    if writable:
        dialog.locator("#quick-create > summary").press("Enter")
        expect(dialog.locator("#quick-form")).to_be_visible()
        dialog.locator("#quick-create > summary").press("Enter")
    else:
        expect(dialog.locator("#quick-create")).to_be_hidden()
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
    open_nav(page, "#nav-inbox")
    page.locator("#channel-filter").select_option("demo")
    page.locator(f'#chat-list button[data-lead-id="{lead["id"]}"]').press("Enter")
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
        if not page.locator("#quick-menu").is_visible():
            page.locator("#composer-options > summary").press("Enter")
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


def role_accounts(roles_file):
    labels = {"atendimento", "comercial", "gerencia"}
    roles = {}
    for account in json.loads(roles_file.read_text(encoding="utf-8")):
        email = account["email"]
        label, _, host = email.partition("@")
        if label not in labels or label in roles or not host.endswith(".example.test"):
            raise ValueError("O arquivo precisa conter apenas os três papéis sintéticos.")
        roles[label] = account
    if set(roles) != labels:
        raise ValueError("Faltam contas sintéticas no ensaio de papéis.")
    return roles


def docker_output(args):
    env = None
    if args[0] == "--host":
        env = {key: value for key, value in os.environ.items() if key not in {
            "DOCKER_CONTEXT", "DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH",
        }}
    return subprocess.run(
        ["docker", *args], check=True, capture_output=True, text=True, timeout=10, env=env,
    ).stdout.strip()


def disposable_compose(origin):
    endpoint = None if os.environ.get("DOCKER_CONTEXT") else os.environ.get("DOCKER_HOST")
    if not endpoint:
        endpoint = docker_output(["context", "inspect", "--format", '{{ (index .Endpoints "docker").Host }}'])
    pattern = r"npipe:////\./pipe/[\w.-]+" if os.name == "nt" else r"unix:///[\w./-]+"
    if not re.fullmatch(pattern, endpoint, re.IGNORECASE):
        raise ValueError("Selecione um contexto Docker com socket local.")
    docker = ["--host", endpoint]
    port = urlsplit(origin).port
    project = f"follow-leadz-local-postgres-{port}"
    checkout = Path(__file__).resolve().parents[2] / "ops"
    network = f"{project}_data"

    def inspect(service, volume=None, destination=None):
        fields = (".Id", ".Config.Labels", ".Config.Cmd", ".Mounts", ".NetworkSettings.Networks")
        template = "\n".join("{{json " + field + "}}" for field in fields)
        identity, labels, command, mounts, networks = map(json.loads, docker_output([
            *docker, "inspect", "--type", "container", "--format", template, f"{project}-{service}-1",
        ]).splitlines())
        if (labels.get("com.docker.compose.project") != project
                or labels.get("com.docker.compose.service") != service
                or Path(labels.get("com.docker.compose.project.working_dir", "")).resolve() != checkout
                or network not in networks):
            raise ValueError("Suba a prévia descartável a partir deste checkout.")
        if volume:
            mounted = next((mount for mount in mounts if mount["Destination"] == destination), {})
            volume_name = f"{project}_{volume}"
            volume_labels = json.loads(docker_output([
                *docker, "volume", "inspect", "--format", "{{json .Labels}}", volume_name,
            ]))
            if (not volume_labels or mounted.get("Type") != "volume" or mounted.get("Name") != volume_name
                    or volume_labels.get("com.docker.compose.project") != project
                    or volume_labels.get("com.docker.compose.volume") != volume):
                raise ValueError("Os volumes sintéticos precisam pertencer a este Compose.")
        return identity, command, networks[network]["NetworkID"]

    app, command, app_network = inspect("app", "app-data", "/var/lib/follow-leadz")
    _, _, db_network = inspect("postgres-preview", "postgres-data", "/var/lib/postgresql")
    loopback, _, loopback_network = inspect("loopback")
    if command != ["node", "ops/local-postgres-app.mjs"] or len({app_network, db_network, loopback_network}) != 1:
        raise ValueError("A prova exige o aplicativo sintético e o banco do Compose descartável.")
    starter = "ops/local-postgres-app.mjs"
    digest = docker_output([*docker, "exec", app, "sha256sum", starter]).split()[0]
    if digest != sha256((checkout / Path(starter).name).read_bytes()).hexdigest():
        raise ValueError("O iniciador sintético do contêiner difere deste checkout.")
    published = docker_output([*docker, "port", loopback, "4184/tcp"])
    if published != f"127.0.0.1:{port}":
        raise ValueError("A porta publicada precisa pertencer à prévia local descartável.")
    return [*docker, "exec", app]


def provision_roles(browser, origin, owner_login, container_exec):
    role_specs = {
        "atendimento": ("atendente", (
            "inbox.view", "inbox.reply", "leads.view", "leads.view_unassigned", "tasks.view", "tasks.create",
        )),
        "comercial": ("comercial", ("leads.view", "leads.view_unassigned")),
        "gerencia": ("gerente", (
            "inbox.view", "leads.view", "leads.view_all", "automations.view", "quickReplies.manage",
            "tasks.view", "tasks.manage", "calendar.view", "dashboard.view_team",
        )),
    }
    roles = {}
    suffix = uuid4().hex
    with browser.new_context() as owner:
        api(owner, origin, "/auth/login", "POST", owner_login)
        assert api(owner, origin, "/auth/me")["user"]["workspaceId"] == "default", (
            "O proprietário sintético precisa entrar na empresa inicial."
        )
        for label, (role, permissions) in role_specs.items():
            email = f"{label}@{suffix}.example.test"
            password = token_urlsafe(24)
            invitation = api(owner, origin, "/team/invitations", "POST", {
                "name": label.title(), "email": email, "jobRole": role, "permissions": permissions,
            }, status=201)["invitation"]
            identifier = str(UUID(invitation["id"]))
            link = docker_output([
                *container_exec, "cat", f"/var/lib/follow-leadz/synthetic-invitations/{identifier}.txt",
            ])
            address = urlsplit(link)
            token = parse_qs(address.fragment).get("token", [])
            if address.scheme or address.netloc or address.path != "/invite/default" or len(token) != 1:
                raise ValueError("O convite capturado precisa pertencer à empresa sintética inicial.")
            with browser.new_context() as guest:
                api(guest, origin, "/invitations/accept", "POST", {
                    "workspaceId": "default", "token": token[0], "password": password, "name": label.title(),
                })
            roles[label] = {"email": email, "password": password}

        member = next(item for item in api(owner, origin, "/team")["members"]
                      if item["email"] == roles["atendimento"]["email"])
        lead = api(owner, origin, "/demo/inbound", "POST", {
            "address": f"role-{suffix}", "name": "Contato sintético", "body": "Acesso de atendimento",
        }, status=201)
        api(owner, origin, f"/leads/{lead['id']}", "PATCH", {"assignment": {"userId": member["id"]}})

        peer = api(owner, origin, "/accounts", "POST", {
            "name": "Empresa isolada QA " + suffix[:8],
        }, status=201)["workspace"]["id"]
        api(owner, origin, "/accounts/switch", "POST", {"workspaceId": peer})
        contact = api(owner, origin, "/demo/inbound", "POST", {
            "address": f"peer-{suffix}", "name": "Contato de outra empresa", "body": "Somente na segunda empresa",
        }, status=201)
        contact_path = f"/leads/{contact['id']}"
        peer_contact = api(owner, origin, contact_path)
        assert peer_contact["lead"]["name"] == "Contato de outra empresa"
        assert any(message["body"] == "Somente na segunda empresa" for message in peer_contact["messages"])
        api(owner, origin, "/accounts/switch", "POST", {"workspaceId": "default"})
        local_contact = api(owner, origin, contact_path)
        assert local_contact["lead"]["name"] != peer_contact["lead"]["name"], (
            "O ensaio exige dois registros distintos com o mesmo ID de contato."
        )
        for label, login in roles.items():
            with browser.new_context() as actor:
                api(actor, origin, "/auth/login", "POST", login)
                api(actor, origin, "/accounts/switch", "POST", {"workspaceId": peer}, status=403)
                response = actor.request.get(origin + "/api" + contact_path, max_redirects=0)
                assert response.status in ((200,) if label == "gerencia" else (200, 404))
                if response.ok:
                    visible = response.json()
                    assert visible["lead"]["name"] == local_contact["lead"]["name"]
                    assert all(message["body"] != "Somente na segunda empresa" for message in visible["messages"])
                assert api(actor, origin, "/auth/me")["user"]["workspaceId"] == "default"
    print("Três papéis sintéticos provisionados. Troca de empresa recusada e leitura limitada à empresa da sessão no PostgreSQL.")
    return roles


def role_journeys(browser, origin, roles, expected):
    cases = {
        "atendimento": (True, True, False, False),
        "comercial": (False, True, False, False),
        "gerencia": (True, True, True, True),
    }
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
                    if not manage_library:
                        open_demo_conversation(page, context, origin)
                    message_library(page, expected, manage_library)
                if automations:
                    page.evaluate("window.openWorkflowStudio()")
                    expect(page.get_by_role("heading", name="Automações arquivadas")).to_be_visible()


def task_and_appointment(owner, attendant, origin):
    attendant_user = api(attendant, origin, "/auth/me")["user"]
    suffix = uuid4().hex[:8]
    lead = api(owner, origin, "/demo/inbound", "POST", {
        "address": "operacao-" + suffix, "name": "Operação " + suffix, "body": "Entrada sintética",
    }, status=201)
    lead_path = f"/leads/{lead['id']}"
    api(owner, origin, lead_path, "PATCH", {"assignment": {"userId": attendant_user["id"]}})

    title = "Retomar conversa " + suffix
    due = datetime.now(timezone.utc) - timedelta(minutes=5)
    task = api(owner, origin, "/tasks", "POST", {
        "title": title, "dueAt": due.isoformat(), "priority": "high",
        "assigneeId": attendant_user["id"], "leadId": lead["id"],
    }, status=201)["task"]
    task_path = f"/tasks/{task['id']}"
    page = open_page(attendant, origin)
    deadline = monotonic() + 12
    while monotonic() < deadline:
        alerts = api(attendant, origin, "/task-alerts")["alerts"]
        if any(alert["taskId"] == task["id"] and alert["type"] == "overdue" for alert in alerts):
            break
        page.wait_for_timeout(250)
    else:
        raise AssertionError("Alerta de atraso da tarefa delegada não encontrado.")
    open_nav(page, "#nav-tasks")
    page.get_by_role("combobox", name="Status das tarefas").select_option("overdue")
    row = page.locator(".ops-task-row").filter(has_text=title)
    expect(row).to_have_attribute("data-overdue", "true")
    page.get_by_role("button", name="Alertas", exact=True).press("Enter")
    dialog = page.locator(".ops-alert-dialog")
    expect(dialog.locator(".ops-alert-row").filter(has_text=title)).to_contain_text("Prazo vencido")
    page.keyboard.press("Escape")

    management = open_page(owner, origin)
    open_nav(management, "#nav-tasks")
    management.get_by_role("button", name=title, exact=True).press("Enter")
    editor = management.locator(".ops-task-dialog")
    new_due = (datetime.now().astimezone() + timedelta(days=2)).replace(second=0, microsecond=0)
    editor.locator("#task-due").fill(new_due.strftime("%Y-%m-%dT%H:%M"))
    editor.get_by_role("button", name="Salvar tarefa", exact=True).press("Enter")
    expect(editor).to_be_hidden()
    rescheduled = api(owner, origin, task_path)["task"]
    assert datetime.fromisoformat(rescheduled["dueAt"]) == new_due
    assert rescheduled["leadId"] == lead["id"] and rescheduled["assigneeId"] == attendant_user["id"]

    page.reload(wait_until="load")
    open_nav(page, "#nav-tasks")
    page.get_by_role("combobox", name="Status das tarefas").select_option("open")
    row.get_by_role("checkbox", name="Concluir tarefa " + title).press("Space")
    page.get_by_role("combobox", name="Status das tarefas").select_option("done")
    expect(row.get_by_role("checkbox", name="Reabrir tarefa " + title)).to_be_checked()
    assert api(owner, origin, task_path)["task"]["status"] == "done"

    calendar = api(owner, origin, "/calendars", "POST", {"name": "Agenda sintética " + suffix}, status=201)["calendar"]
    open_nav(management, "#nav-calendar")
    management.get_by_role("combobox", name="Selecionar agenda").select_option(calendar["id"])
    management.get_by_role("button", name="Nova reunião", exact=True).press("Enter")
    event = management.locator(".ops-event-dialog")
    event_title = "Diagnóstico " + suffix
    event.locator("#event-title").fill(event_title)
    event.locator("#event-calendar").select_option(calendar["id"])
    event.locator("#event-lead").select_option(str(lead["id"]))
    event.locator("#event-description").fill("Pauta sintética para o contato.")
    path = origin + "/api/calendar-events"
    with management.expect_response(lambda response: response.url == path and response.request.method == "POST") as pending:
        event.get_by_role("button", name="Agendar reunião", exact=True).press("Enter")
    response = pending.value
    assert response.status == 201
    expect(event).to_be_hidden()
    stored = response.json()["event"]
    saved = api(owner, origin, f"/calendar-events/{stored['id']}")["event"]
    assert saved["leadId"] == lead["id"] and saved["title"] == event_title and saved["calendarId"] == calendar["id"]
    management.get_by_role("button", name="Lista", exact=True).press("Enter")
    management.locator(".ops-event-list").get_by_role("button", name=event_title, exact=True).press("Enter")
    expect(management.locator(".ops-meeting-dialog")).to_contain_text("Pauta sintética para o contato.")
    print(f"Chromium {page.viewport_size['width']} px. Alerta de atraso, reagendamento, conclusão e reunião no PostgreSQL.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--login-file", required=True, type=Path)
    parser.add_argument("--chromium")
    role_sources = parser.add_mutually_exclusive_group()
    role_sources.add_argument("--roles-file", type=Path)
    role_sources.add_argument("--provision-synthetic-roles", action="store_true",
                              help="cria papéis e verifica isolamento em um Compose local descartável")
    parser.add_argument("--brand-only", action="store_true", help="verifica marca e foco sem alterar dados")
    parser.add_argument("--send-synthetic-attachment", action="store_true")
    parser.add_argument("--simulate-connection-loss", action="store_true")
    parser.add_argument("--simulate-operations", action="store_true")
    args = parser.parse_args()
    origin, email, password = credentials(args.login_file)
    if (args.simulate_connection_loss or args.simulate_operations or args.provision_synthetic_roles) and (
        args.brand_only or urlsplit(origin).port in (None, 4211) or email != "demonstracao@crm.example.test"
    ):
        parser.error("A prova de efeitos exige uma prévia Compose sintética descartável e o modo de produto.")
    if args.simulate_operations and not (args.roles_file or args.provision_synthetic_roles):
        parser.error("A jornada de operação exige as contas sintéticas dos papéis.")
    container_exec = disposable_compose(origin) if args.provision_synthetic_roles else None
    roles = role_accounts(args.roles_file) if args.roles_file else {}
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
        if container_exec:
            roles = provision_roles(browser, origin, {"email": email, "password": password}, container_exec)
        for width, height in [(1440, 900), (390, 844)]:
            with browser.new_context(viewport={"width": width, "height": height}, accept_downloads=True) as context:
                check_access_brand(context.new_page(), origin)
                api(context, origin, "/auth/login", "POST", {"email": email, "password": password})
                page = open_page(context, origin)
                check_brand(page)
                if args.brand_only:
                    continue
                if args.simulate_operations:
                    with browser.new_context(viewport={"width": width, "height": height}) as attendant:
                        api(attendant, origin, "/auth/login", "POST", roles["atendimento"])
                        task_and_appointment(context, attendant, origin)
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
        if roles:
            role_journeys(browser, origin, roles, expected)
            print("Atendimento, comercial e gerência passaram pelas permissões em desktop e celular.")
    print("Chromium 1440 px e 390 px. Biblioteca, teclado, download e prévia da automação passaram.")
    if args.simulate_connection_loss:
        print("Chromium desktop e celular. Modo offline, resposta perdida, rascunho preservado e repetição com um só efeito no PostgreSQL.")
    if args.send_synthetic_attachment:
        print("Anexo enviado pela conversa no transporte PostgreSQL simulado, com legenda preservada e bytes equivalentes.")


if __name__ == "__main__":
    main()
