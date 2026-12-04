"""Campanhas, revisão do público e confirmação. Edge/Chromium com API e destinatários sintéticos."""
import argparse
import copy
import json
import shutil
import subprocess
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
BASE_DATA = json.loads((ROOT / 'tests/fixtures/screens-api.json').read_text(encoding='utf-8'))


def check_journey(browser, origin, draft):
    fixture = copy.deepcopy(BASE_DATA)
    fixture['/api/flows'] = []
    fixture['/api/campaigns'] = {'campaigns': [], 'native': draft, 'canManage': True} if draft else []
    leads = fixture['/api/board']['leads']
    template = leads[0]
    leads[:] = [{**template, 'id': i + 1, 'channel': 'demo' if draft else 'whatsapp', 'name': f'Pessoa {i:03d}'}
                for i in range(101)]
    posts, errors = [], []
    context = browser.new_context(service_workers='block', viewport={'width': 390, 'height': 844})
    page = context.new_page()
    page.on('pageerror', lambda error: errors.append(str(error)))

    def intercept(route):
        req, url = route.request, urlparse(route.request.url)
        if url.hostname != '127.0.0.1':
            errors.append('Tentativa de rede externa')
            return route.abort()
        if url.path == '/api/events':
            return route.fulfill(content_type='text/event-stream', body=': teste\n\n')
        if url.path == '/api/campaigns' and req.method == 'POST':
            posts.append((req.post_data_json, req.headers.get('idempotency-key')))
            if draft and len(posts) == 1:
                return route.fulfill(status=503, json={'error': 'Falha controlada'})
            return route.fulfill(status=201, json={'ok': True})
        if url.path.startswith('/api/'):
            if req.method == 'GET' and url.path in fixture:
                return route.fulfill(json=fixture[url.path])
            errors.append(f'{req.method} {url.path}')
            return route.fulfill(status=404, json={'error': 'Fora do cenário'})
        return route.continue_()

    page.route('**/*', intercept)
    try:
        page.goto(origin)
        page.locator('#nav-toggle').click()
        page.locator('#open-campaigns').click()
        form = page.locator('#campaign-form')
        expect(form).to_be_visible()
        assert page.locator('#campaign-warning').is_visible() == (not draft)
        page.locator('#campaign-name').fill('Campanha sintética')
        page.locator('#campaign-next').click()
        expect(page.locator('#campaign-status')).to_contain_text('Selecione pelo menos')
        page.locator('#campaign-select').click()
        expect(page.locator('#campaign-status')).to_contain_text('100 contatos')
        search = page.locator('#campaign-search')
        search.fill('Pessoa 000')
        page.locator('#campaign-select').click()
        search.fill('Pessoa 001')
        page.locator('#campaign-select').click()
        page.locator('#campaign-next').click()
        page.locator('#campaign-next').click()
        expect(page.locator('#campaign-text')).to_be_focused()
        page.locator('#campaign-text').fill('Somente teste local')
        page.locator('#campaign-next').click()
        expect(page.locator('#campaign-review')).to_contain_text('Pessoa 000, Pessoa 001')
        page.locator('#campaign-back').click()
        expect(page.locator('#campaign-text')).to_have_value('Somente teste local')
        page.locator('#campaign-next').click()
        page.locator('#campaign-consent').check()
        page.locator('#campaign-risk').check()
        leads[1]['optedOut'] = True
        page.evaluate("document.dispatchEvent(new Event('crm:data-updated'))")
        expect(page.locator('#campaign-review')).to_contain_text('Destinatários (1)')
        expect(page.locator('#campaign-consent')).not_to_be_checked()
        expect(page.locator('#campaign-risk')).not_to_be_checked()
        page.locator('#campaign-submit').click()
        assert not posts, 'Rascunho criado antes de confirmar'
        page.locator('#campaign-consent').check()
        page.locator('#campaign-risk').check()
        if draft:
            page.locator('#campaign-submit').click()
            expect(page.locator('#campaign-status')).to_contain_text('Falha controlada')
            assert len(posts) == 1
        page.locator('#campaign-submit').dblclick()
        expect(page.locator('#campaign-status')).to_contain_text('Rascunho salvo' if draft else 'Disparo enfileirado')
        assert len(posts) == (2 if draft else 1)
        assert posts[-1][0]['leads'] == [1] and posts[-1][0]['consent'] and posts[-1][0]['acceptRisk']
        if draft:
            assert posts[0][1] and posts[0] == posts[1]
        assert page.locator('#campaign-past').evaluate('el=>el.open')
        assert not errors, errors
    finally:
        context.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chromium', default=shutil.which('chromium'))
    args = parser.parse_args()
    server = subprocess.Popen(['node', 'tests/smoke/screens-web.mjs'], cwd=ROOT, stdout=subprocess.PIPE, text=True)
    try:
        port = int(server.stdout.readline().removeprefix('PORT='))
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=args.chromium)
            for draft in (True, False):
                check_journey(browser, f'http://127.0.0.1:{port}', draft)
            browser.close()
        print('Campanhas: modos demonstração e WhatsApp aprovados com transporte controlado.')
    finally:
        server.terminate()
        server.wait(timeout=10)
