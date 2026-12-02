"""Exercise live keyboard focus with a disposable PostgreSQL Compose preview."""

import argparse
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--login-file", type=Path, required=True)
    args = parser.parse_args()
    _, login, email, password = args.login_file.read_text(encoding="utf-8").splitlines()
    address = urlsplit(login)
    if (address.scheme, address.hostname, address.path, email) != (
        "http", "127.0.0.1", "/login", "demonstracao@crm.example.test"
    ) or address.port in (None, 4211):
        parser.error("Use uma previa PostgreSQL descartavel no loopback.")
    origin = f"http://{address.netloc}"

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        writer = playwright.request.new_context(base_url=origin, extra_http_headers={"Origin": origin})
        try:
            assert writer.post("/api/auth/login", data={"email": email, "password": password}).ok
            page = browser.new_page()

            def inbound(address, name, body):
                response = writer.post("/api/demo/inbound", data={"address": address, "name": name, "body": body})
                assert response.status == 201, response.status
                return response.json()["id"]

            page.goto(login)
            page.locator("#access-email").fill(email)
            page.locator("#access-password").fill(password)
            page.locator("#access-submit").press("Enter")
            page.wait_for_url(origin + "/")
            page.locator("#channel-filter").select_option("demo")

            for width in (390, 1440):
                page.set_viewport_size({"width": width, "height": 900})
                identity = "foco-" + uuid4().hex[:10]
                name = "Contato " + identity
                lead = inbound(identity, name, "Primeira mensagem")
                card = page.locator(f'#chat-list button[data-lead-id="{lead}"]')
                expect(card).to_be_visible()
                card.focus()
                inbound(identity, name, f"Atualizacao {width}")
                expect(card).to_contain_text(f"Atualizacao {width}")
                expect(card).to_be_focused()

            search = page.locator("#lead-search")
            search.fill(name)
            card.focus()
            reply = writer.patch(f"/api/leads/{lead}", data={"profile": {"name": "Contato renomeado"}})
            assert reply.ok, reply.status
            expect(card).to_have_count(0)
            expect(search).to_be_focused()

            search.fill("")
            inbound(identity, "Contato renomeado", "Mensagem durante a busca")
            expect(card).to_contain_text("Mensagem durante a busca")
            expect(search).to_be_focused()
            page.locator("#nav-board").press("Enter")
            pipeline_card = page.locator(f'#board button[data-lead-id="{lead}"]')
            expect(pipeline_card).to_be_visible()
            data = writer.get("/api/board").json()
            original = next(row["stage"] for row in data["leads"] if row["id"] == lead)
            stage = next(stage for stage, _ in data["stages"] if stage != original)
            pipeline_card.focus()
            reply = writer.patch(f"/api/leads/{lead}", data={"stage": stage})
            assert reply.ok, reply.status
            moved = page.locator(f'#board [data-stage="{stage}"] button[data-lead-id="{lead}"]')
            expect(moved).to_be_focused(timeout=10000)
            print("PostgreSQL: foco na caixa a 390 e 1440 px, busca e mudanca de etapa verificados.")
        finally:
            writer.dispose()
            browser.close()


if __name__ == "__main__":
    main()
