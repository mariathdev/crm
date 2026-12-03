#!/usr/bin/env python3
"""Navegação por tela do CRM com API simulada, em desktop e celular.

Cada tela precisa abrir pelo menu, mostrar sua área principal, marcar o item atual, não gerar erro de console nem
rolagem horizontal e usar só as rotas da API simuladas. A lista de módulos JS carregados é registrada por tela para
orientar o carregamento sob demanda. Sem rede externa e só com dados sintéticos de tests/fixtures/screens-api.json.
Uso: python tests/smoke/screens.py [--chromium CAMINHO] [--screenshots PASTA]
"""
import argparse
import json
import re
import shutil
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = json.loads((ROOT / 'tests/fixtures/screens-api.json').read_text(encoding='utf-8'))
# Respostas que a prévia PostgreSQL recusa por ser um ensaio de escrita; aqui entram vazias e válidas.
FIXTURE.setdefault('/api/ai/agents', {'agents': []})
FIXTURE.setdefault('/api/ai/providers', {'providers': []})
FIXTURE.setdefault('/api/ai/actions', {'actions': []})
FIXTURE.setdefault('/api/integration-oauth', {'apps': [], 'connections': [], 'providers': []})
# (item do menu, área principal, título visível)
SCREENS = [
    ('nav-dashboard', '#dashboard-workspace', '#dash-title'),
    ('nav-inbox', '#inbox', '#page-title'),
    ('nav-board', '#board', '#page-title'),
    ('nav-native', '#board', '#page-title'),
    ('nav-email', '#email-workspace', '#email-title'),
    ('nav-calendar', '#calendar-workspace', '#calendar-title'),
    ('nav-tasks', '#tasks-workspace', '#tasks-title'),
    ('nav-company', '#company-workspace', '#company-title'),
    ('nav-ai', '#agents-workspace', '#agents-title'),
    ('nav-ads-conversions', '#ads-conversions-workspace', '#ads-conversions-title'),
    ('nav-team', '#team-workspace', '#team-title'),
    ('nav-integrations', '#integration-connect-workspace', '#ic-title'),
]
# Itens do menu e atalhos que abrem um diálogo: (botão, diálogo, parte do título)
DIALOGS = [
    ('open-contact-tools', '#contact-tools', 'Central de leads'),
    ('open-campaigns', '#campaign-dialog', 'Campanhas'),
    ('nav-accounts', '#account-center', 'Contas de trabalho'),
    ('nav-resources', '#quick-dialog', 'Mensagens salvas'),
    ('open-help', '#help-dialog', 'Pronto para sua próxima conexão'),
]
VIEWPORTS = {'desktop': {'width': 1440, 'height': 900}, 'celular': {'width': 390, 'height': 844}}
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--chromium', default=shutil.which('chromium'))
parser.add_argument('--screenshots', type=Path)
args = parser.parse_args()
failures, modules_by_screen, boot_modules = [], {}, {}


def check(condition, message):
    if not condition:
        failures.append(message)
        print('FALHA:', message, flush=True)


server = subprocess.Popen(['node', str(ROOT / 'tests/smoke/screens-web.mjs')], cwd=ROOT, stdout=subprocess.PIPE, text=True)
try:
    match = re.match(r'PORT=(\d+)', server.stdout.readline())
    if not match:
        sys.exit('O servidor estático não iniciou.')
    base = f'http://127.0.0.1:{match.group(1)}'
    with sync_playwright() as p:
        scratch = tempfile.mkdtemp(prefix='crm-screens-')
        # O contêiner tem sistema de arquivos somente leitura: configuração e cache do navegador vão para a pasta temporária.
        launch = {'headless': True, 'args': ['--no-sandbox'],
                  'env': {**os.environ, 'XDG_CONFIG_HOME': scratch + '/config', 'XDG_CACHE_HOME': scratch + '/cache'}}
        if args.chromium:
            launch['executable_path'] = args.chromium
        browser = p.chromium.launch(**launch)
        for label, viewport in VIEWPORTS.items():
            context = browser.new_context(viewport=viewport, service_workers='block', is_mobile=label == 'celular', has_touch=label == 'celular')
            page = context.new_page()
            problems, loaded, unmocked = [], set(), []
            page.on('console', lambda m: problems.append(m.text) if m.type == 'error' else None)
            page.on('pageerror', lambda e: problems.append(str(e)))

            def route(request_route):
                request = request_route.request
                url = urlparse(request.url)
                if url.hostname != '127.0.0.1':
                    unmocked.append(request.url)
                    return request_route.abort()
                if url.path == '/api/events':
                    return request_route.fulfill(status=200, content_type='text/event-stream', body='retry: 600000'+chr(10)*2)
                if url.path.startswith('/api/'):
                    if request.method == 'GET' and url.path in FIXTURE:
                        return request_route.fulfill(status=200, content_type='application/json', body=json.dumps(FIXTURE[url.path]))
                    unmocked.append(f'{request.method} {url.path}')
                    return request_route.fulfill(status=404, content_type='application/json', body='{"error":"Fora da simulação."}')
                if url.path.endswith('.js'):
                    loaded.add(url.path)
                return request_route.continue_()
            page.route('**/*', route)
            page.goto(base + '/', wait_until='networkidle')
            page.wait_for_timeout(500)
            boot_modules[label] = sorted(loaded)
            for item, area, title in SCREENS:
                if label == 'celular':
                    page.click('#nav-toggle')
                    check(page.get_attribute('#nav-toggle', 'aria-expanded') == 'true', f'{label} {item}: o menu abre')
                loaded_before = set(loaded)
                page.click('#' + item)
                page.wait_for_timeout(700)
                where = f'{label} {item}'
                check(page.is_visible(area), f'{where}: área principal {area} visível')
                check(page.is_visible(title) and page.inner_text(title).strip() != '', f'{where}: título {title} visível')
                check(page.get_attribute('#' + item, 'aria-current') == 'page', f'{where}: item do menu marcado como atual')
                check(page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth') <= 0, f'{where}: sem rolagem horizontal')
                if label == 'celular':
                    check(page.get_attribute('#nav-toggle', 'aria-expanded') == 'false', f'{where}: o menu fecha ao escolher o item')
                modules_by_screen.setdefault(item, {})[label] = sorted(loaded - loaded_before)
                if args.screenshots:
                    args.screenshots.mkdir(parents=True, exist_ok=True)
                    page.screenshot(path=str(args.screenshots / f'{label}-{item}.png'))
            for opener, dialog, heading in DIALOGS:
                page.click('#nav-inbox' if label == 'desktop' else '#nav-toggle')
                if label == 'celular':
                    page.click('#nav-inbox')
                page.wait_for_timeout(300)
                if label == 'celular':
                    page.click('#nav-toggle')
                where = f'{label} {opener}'
                page.click('#' + opener)
                page.wait_for_timeout(700)
                check(page.is_visible(dialog + '[open]'), f'{where}: diálogo {dialog} aberto')
                check(heading in page.inner_text(dialog), f'{where}: diálogo mostra "{heading}"')
                check(page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth') <= 0, f'{where}: sem rolagem horizontal')
                check(page.evaluate('(d)=>{const r=document.querySelector(d).getBoundingClientRect();return r.left>=0&&r.right<=innerWidth}', dialog), f'{where}: diálogo cabe na largura da tela')
                page.keyboard.press('Escape')
                page.wait_for_timeout(300)
                check(not page.is_visible(dialog + '[open]'), f'{where}: Esc fecha o diálogo')
            page.click('#nav-toggle') if label == 'celular' else None
            page.click('#open-automation')
            page.wait_for_timeout(900)
            check(page.is_visible('#workflows-workspace'), f'{label} open-automation: estúdio de automações visível')
            check(page.get_attribute('#open-automation', 'aria-current') == 'page', f'{label} open-automation: item atual')
            if label == 'celular':
                page.click('#nav-toggle')
            page.click('#nav-inbox')
            page.wait_for_timeout(500)
            check(not page.is_visible('#workflows-workspace'), f'{label}: sair do estúdio volta à caixa de entrada')
            # Conversa: filtro do ambiente de teste, abertura do lead, composição e envio habilitado
            page.click('#nav-inbox' if label == 'desktop' else '#nav-toggle')
            if label == 'celular':
                page.click('#nav-inbox')
            page.select_option('#channel-filter', 'demo')
            page.wait_for_timeout(500)
            check(page.locator('.card').count() >= 1, f'{label} conversa: cartões do ambiente de teste aparecem')
            page.locator('.card').first.click()
            page.wait_for_timeout(1000)
            check(page.is_visible('#conversation'), f'{label} conversa: a conversa abre')
            check(page.inner_text('#lead-name').strip() != '', f'{label} conversa: nome do contato visível')
            page.fill('#reply', 'Mensagem de teste')
            page.wait_for_timeout(200)
            check(not page.is_disabled('#send'), f'{label} conversa: envio habilitado com texto')
            page.fill('#reply', '')
            check(not problems, f'{label}: sem erros de console ({problems[:3]})')
            check(not unmocked, f'{label}: só rotas simuladas e locais ({sorted(set(unmocked))[:5]})')
            if label == 'celular':
                page.click('#nav-toggle')
                page.keyboard.press('Escape')
                check(page.get_attribute('#nav-toggle', 'aria-expanded') == 'false', 'celular: Esc fecha o menu')
                check(page.evaluate('document.activeElement.id') == 'nav-toggle', 'celular: o foco volta ao botão do menu')
            context.close()
        browser.close()
finally:
    server.terminate()
    server.wait(timeout=5)
print(json.dumps({'telas': len(SCREENS), 'dialogos': len(DIALOGS) + 1, 'falhas': len(failures), 'modulosNoInicio': {k: len(v) for k, v in boot_modules.items()}, 'modulosCarregadosDepoisDoInicio': {k: v for k, v in modules_by_screen.items() if any(v.values())}}, ensure_ascii=False)[:1500])
sys.exit(1 if failures else 0)
