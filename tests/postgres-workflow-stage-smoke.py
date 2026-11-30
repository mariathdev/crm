"""Verifica movimentação local pelo editor na prévia PostgreSQL sintética."""

import argparse
from pathlib import Path
from time import monotonic, sleep
from urllib.parse import urlsplit
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright


def verify_case(page, login, email, password, width, wait, condition):
    origin = login.rsplit("/", 1)[0]
    page.goto(login)
    headers = {"Origin": origin}
    auth = page.request.post(origin + "/api/auth/login", data={"email": email, "password": password}, headers=headers)
    assert auth.status == 200, f"Login sintético retornou {auth.status}."
    assert page.request.get(origin + "/health/postgres").status == 204
    label = f"Etapa-{width}-{uuid4().hex[:8]}"
    opened = page.request.post(origin + "/api/demo/inbound", headers=headers,
                               data={"name": label, "address": label, "body": "Entrada sintética."})
    assert opened.status == 201, f"Entrada sintética retornou {opened.status}."
    lead_id = opened.json()["id"]
    lead_url = origin + "/api/leads/" + str(lead_id)
    before = page.request.get(lead_url).json()["lead"]
    stage_id = next(stage for stage, _ in before["pipelineStages"] if stage != before["stage"])
    graph = {"start": "tag", "nodes": [
        {"id": "tag", "type": "tag", "label": label, "next": "stage"},
        {"id": "stage", "type": "stage", "pipelineId": before["pipeline_id"], "stageId": stage_id,
         "next": "stop", "x": 500, "y": 270},
        {"id": "stop", "type": "stop", "x": 780, "y": 340},
    ]}
    takes_stage = not condition or width >= 500
    expected_label = label
    if condition:
        graph["start"] = "condicao"
        graph["nodes"].insert(0, {"id": "condicao", "type": "condition", "field": "stage", "operator": "equals",
                                  "value": before["stage"] if takes_stage else stage_id, "yes": "tag", "no": "alternativa"})
        graph["nodes"].append({"id": "alternativa", "type": "tag", "label": label + "-alt", "next": "stop"})
        if not takes_stage:
            expected_label = label + "-alt"
    if wait:
        next_step = graph["start"]
        graph["start"] = "espera"
        graph["nodes"].insert(0, {"id": "espera", "type": "delay", "seconds": 5, "next": next_step})
    draft = page.request.post(origin + "/api/workflows",
                              data={"name": label, "trigger": {"type": "manual"}, "graph": graph},
                              headers={**headers, "Idempotency-Key": str(uuid4())})
    assert draft.status == 201, f"Rascunho retornou {draft.status}."
    flow_id = draft.json()["flow"]["id"]
    page.goto(origin)
    page.evaluate("() => window.openWorkflowStudio()")
    page.get_by_role("button", name="Rascunhos", exact=True).click()
    page.get_by_role("searchbox", name="Buscar automações").fill(label)
    expect(page.locator(".wf-flow-grid").get_by_text(label, exact=True)).to_be_visible()
    page.get_by_role("button", name="Abrir fluxo").click()
    page.get_by_role("button", name="Início manual").click()
    page.get_by_label("Conversa de demonstração").select_option(str(lead_id))
    commands = []

    def lose_first_response(route):
        if route.request.method != "POST":
            route.continue_()
            return
        commands.append(route.request.headers["idempotency-key"])
        if len(commands) == 1:
            assert route.fetch().status == (202 if wait else 200)
            route.abort()
        else:
            route.continue_()

    page.route(f"**/api/workflows/{flow_id}/run", lose_first_response)
    run = page.get_by_role("button", name="Agendar automação" if wait else "Executar fluxo")
    expect(run).to_be_enabled()
    run.press("Enter")
    expect(page.get_by_role("alert")).to_contain_text("Failed to fetch")
    expect(run).to_be_enabled()
    run.press("Enter")
    if wait:
        check = page.get_by_role("button", name="Conferir execução")
        expect(check).to_be_visible()
        deadline = monotonic() + 12
        while monotonic() < deadline:
            current = page.request.get(lead_url)
            if current.ok and expected_label in current.json()["lead"]["labels"]:
                break
            sleep(.25)
        else:
            raise AssertionError("Os efeitos não foram aplicados após o prazo da espera.")
        page.reload()
        page.evaluate("() => window.openWorkflowStudio()")
        page.get_by_role("button", name="Rascunhos", exact=True).click()
        page.get_by_role("searchbox", name="Buscar automações").fill(label)
        page.get_by_role("button", name="Abrir fluxo").click()
        page.get_by_role("button", name="Início manual").click()
        page.get_by_label("Conversa de demonstração").select_option(str(lead_id))
        check.press("Enter")
    feedback = ("A etapa foi atualizada. " if takes_stage else "") + "Um passo de etiqueta concluído."
    expect(page.get_by_text(feedback, exact=True)).to_be_visible()
    assert len(commands) == 2 and len(set(commands)) == 1
    lead = page.request.get(lead_url).json()["lead"]
    assert lead["stage"] == (stage_id if takes_stage else before["stage"])
    assert lead["labels"].count(expected_label) == 1
    if condition:
        assert (label + "-alt" if takes_stage else label) not in lead["labels"]
    mode = ("espera, " if wait else "") + ("condição, " if condition else "")
    print(f"{width}px, teclado, {mode}recibo reusado e efeitos confirmados.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--login-file", required=True, type=Path)
    parser.add_argument("--channel", help="canal Chromium disponível, por exemplo msedge no Windows")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--wait", action="store_true", help="inclui espera persistida antes da etapa e da etiqueta")
    mode.add_argument("--condition", action="store_true", help="escolhe caminhos distintos com base na etapa atual")
    mode.add_argument("--branch-wait", action="store_true", help="avalia a condição ao fim da espera")
    args = parser.parse_args()
    _, login, email, password = args.login_file.read_text(encoding="utf-8").splitlines()
    address = urlsplit(login)
    if (address.scheme, address.hostname, address.path, email) != (
        "http", "127.0.0.1", "/login", "demonstracao@crm.example.test"
    ):
        parser.error("Use o acesso sintético do Compose PostgreSQL no loopback.")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=args.channel)
        for width in (1440, 390):
            page = browser.new_page(viewport={"width": width, "height": 900}, is_mobile=width < 500, has_touch=width < 500)
            verify_case(page, login, email, password, width, args.wait or args.branch_wait,
                        args.condition or args.branch_wait)
            page.close()
        browser.close()


if __name__ == "__main__":
    main()
