#!/usr/bin/env python3
"""Exercise 21 UI workflows against an isolated, offline Inbox instance.

Optional tools (outside package.json): Python Playwright and Chromium.
  python -m pip install playwright
  CRM_OWNER_EMAIL=proprietario@example.test WHATSAPP_ENABLED=0 CRM_LEGACY_SQLITE_CHARACTERIZATION=1 DATA_DIR=/tmp/follow-leadz-ui-test PORT=3000 node src/server.js
  python tests/smoke/ui.py

Use --url for another local port, --chromium for a browser executable, and
--screenshots /tmp/follow-leadz-screenshots to save review images. This script
refuses a server whose channel is not explicitly in disabled/demo mode. It
creates simulated conversations, saved replies, and schedules in that test
database. No WhatsApp messages or AI requests are sent. The final four checks
mock only /api/automation to verify connected-account payloads and legacy data.
"""

import argparse
from datetime import datetime, timedelta
import json
from pathlib import Path
import re
import shutil
import time
from urllib.parse import urlparse
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--url', default='http://127.0.0.1:3000')
parser.add_argument('--chromium', default=shutil.which('chromium'))
parser.add_argument('--screenshots', type=Path)
args = parser.parse_args()
base = args.url.rstrip('/')
parsed = urlparse(base)
if parsed.scheme != 'http' or parsed.hostname not in ('localhost', '127.0.0.1'):
    parser.error('--url must point to a local HTTP server')
if not args.chromium:
    parser.error('Chromium was not found; pass --chromium /path/to/chromium')
with urlopen(base + '/api/channel', timeout=5) as response:
    if json.load(response).get('state') != 'demo':
        parser.error('Use an isolated server started with WHATSAPP_ENABLED=0')
if args.screenshots:
    args.screenshots.mkdir(parents=True, exist_ok=True)

checks = []
page_errors = []
stamp = str(time.time_ns())
address = 'qa-marina-' + stamp


def passed(name):
    checks.append(name)
    print(f'{len(checks):02d}. {name}', flush=True)


def screenshot(page, name):
    if args.screenshots:
        page.screenshot(path=str(args.screenshots / (name + '.png')), full_page=True)


def new_page(browser):
    page = browser.new_page(viewport={'width': 1512, 'height': 982}, device_scale_factor=1)
    page.set_default_timeout(10000)
    page.on('pageerror', lambda error: page_errors.append(str(error)))
    return page


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(
        executable_path=args.chromium, headless=True, args=['--no-sandbox']
    )
    try:
        page = new_page(browser)
        page.goto(base, wait_until='domcontentloaded')
        expect(page.locator('#page-title')).to_have_text(re.compile('Caixa de entrada'))
        screenshot(page, 'inbox-initial')
        passed('Initial inbox renders')

        page.select_option('#channel-filter', 'demo')
        page.locator('#queue-options > summary').click()
        page.locator('#demo-button').click()
        page.locator('#demo-form [name=name]').fill('Marina Ribeiro')
        page.locator('#demo-form [name=address]').fill(address)
        page.locator('#demo-form [name=body]').fill('Olá! Quero conhecer os serviços.')
        page.locator('#demo-form [type=submit]').click()
        expect(page.locator('#lead-name')).to_have_text('Marina Ribeiro')
        expect(page.locator('#history')).to_contain_text('Olá! Quero conhecer os serviços.')
        passed('Create simulated conversation and read inbound message')

        page.locator('#reply').fill('Olá, Marina! Vamos ajudar você.')
        page.locator('#send').click()
        expect(page.locator('#history')).to_contain_text('Olá, Marina! Vamos ajudar você.')
        passed('Send simulated reply')

        page.locator('.contact-details summary').click()
        page.locator('#label-value').fill('QA VIP')
        page.locator('#label-form [type=submit]').click()
        expect(page.locator('#lead-labels')).to_contain_text('QA VIP')
        passed('Add CRM tag')

        page.locator('#handoff').click()
        expect(page.locator('#handoff')).to_have_text('Retomar regras')
        passed('Take over conversation')

        page.select_option('#lead-stage', 'proposta')
        expect(page.locator('#lead-stage')).to_have_value('proposta')
        passed('Change pipeline stage')

        page.locator('#reply').fill('Modelo de resposta de QA')
        page.locator('#composer-options > summary').click()
        page.locator('#save-composer').click()
        page.locator('#save-draft-name').fill('Boas-vindas QA ' + stamp)
        page.locator('#save-draft-form [type=submit]').click()
        expect(page.locator('#save-draft-dialog')).not_to_be_visible()
        if not page.locator('#quick-dialog').is_visible():
            page.locator('#quick-menu').click()
        expect(page.locator('#quick-list')).to_contain_text('Boas-vindas QA ' + stamp)
        passed('Save reusable reply')
        page.locator('#quick-dialog .close').click()

        page.locator('#open-schedules').click()
        page.locator('#schedule-text').fill('Retorno agendado de QA')
        tomorrow = (datetime.now() + timedelta(days=1)).replace(second=0, microsecond=0)
        page.locator('#schedule-date').fill(tomorrow.strftime('%Y-%m-%dT%H:%M'))
        page.locator('#schedule-form [type=submit]').click()
        expect(page.locator('#schedule-list')).to_contain_text('Retorno agendado de QA')
        passed('Schedule simulated message')
        page.locator('#schedule-dialog .close').click()

        page.locator('#nav-board').click()
        expect(page.locator('#board')).to_be_visible()
        expect(page.locator('.column[data-stage=proposta]')).to_contain_text('Marina Ribeiro')
        passed('Pipeline displays updated stage')

        if not page.locator('#edit-pipeline').is_visible():
            page.locator('#queue-options > summary').click()
        page.locator('#edit-pipeline').click()
        stage = page.locator('#stage-rows .stage-row').first.locator('input')
        original_stage_name = stage.input_value()
        stage.fill('Novos contatos QA')
        page.locator('#pipeline-form [type=submit]').click()
        expect(page.locator('#board')).to_contain_text('Novos contatos QA')
        if not page.locator('#edit-pipeline').is_visible():
            page.locator('#queue-options > summary').click()
        page.locator('#edit-pipeline').click()
        page.locator('#stage-rows .stage-row').first.locator('input').fill(original_stage_name)
        page.locator('#pipeline-form [type=submit]').click()
        expect(page.locator('#pipeline-editor')).not_to_be_visible()
        passed('Edit pipeline and restore original stage name')

        page.locator('#nav-inbox').click()
        page.locator('#lead-search').fill('no-such-contact-' + stamp)
        expect(page.locator('#board-count')).to_have_text('0')
        page.locator('#lead-search').fill('')
        passed('Search filters conversations')
        screenshot(page, 'inbox-conversation')

        page.reload(wait_until='domcontentloaded')
        page.select_option('#channel-filter', 'demo')
        page.locator('#lead-search').fill(address)
        page.locator('#chat-list .card').first.click()
        expect(page.locator('#lead-labels')).to_contain_text('QA VIP')
        expect(page.locator('#lead-stage')).to_have_value('proposta')
        expect(page.locator('#handoff')).to_have_text('Retomar regras')
        passed('Conversation changes persist after reload')
        page.close()

        page = new_page(browser)
        page.goto(base, wait_until='domcontentloaded')
        page.locator('#open-automation').click()
        expect(page.locator('#auto-account-notice')).to_contain_text('Explore e prepare sua automação')
        page.locator('.graph-toolbox button').filter(has_text='Qualificar lead').click()
        expect(page.locator('#graph-canvas .graph-card')).to_have_count(3)
        page.locator('#graph-test').click()
        expect(page.locator('#graph-transcript')).to_contain_text('Como podemos ajudar?')
        page.locator('#graph-preview-text').fill('1')
        page.locator('#graph-preview-send').click()
        expect(page.locator('#graph-transcript')).to_contain_text('Conte um pouco')
        passed('Offline qualification template and branch simulator')
        screenshot(page, 'automation')

        page.locator('[data-auto-tab=ai-section]').click()
        page.locator('#ai-identity').fill('Você é a Lia, assistente da Follow Leadz. Use tom próximo e objetivo.')
        page.locator('.ai-training-tabs button').filter(has_text='Conhecimento').click()
        page.locator('#ai-knowledge').fill('Oferecemos atendimento comercial, automação e CRM.')
        page.locator('#ai-instructions').fill('Não invente preços ou prazos.')
        page.locator('.ai-training-tabs button').filter(has_text='Limites').click()
        page.locator('#ai-rules').fill('Atendemos de segunda a sexta, das 9h às 18h.')
        page.locator('#ai-transfer').fill('Transfira quando o cliente pedir ou faltar informação.')
        page.locator('#auto-form [type=submit]').click()
        expect(page.locator('#auto-status')).to_contain_text('Rascunho guardado nesta sessão')
        passed('Guided AI training saves clearly labeled offline draft')
        screenshot(page, 'ai-training')

        page.locator('#automation-dialog .close').click()
        page.locator('#open-automation').click()
        expect(page.locator('#auto-save-state')).to_contain_text('Modo de preparação')
        page.locator('[data-auto-tab=ai-section]').click()
        page.locator('.ai-training-tabs button').filter(has_text='Conhecimento').click()
        expect(page.locator('#ai-knowledge')).to_have_value('Oferecemos atendimento comercial, automação e CRM.')
        expect(page.locator('#ai-instructions')).to_have_value('Não invente preços ou prazos.')
        passed('Guided training roundtrip in session draft')

        page.locator('#ai-knowledge').fill('x' * 4000)
        page.locator('#auto-form [type=submit]').click()
        expect(page.locator('#auto-status')).to_contain_text('ultrapassa 4.000 caracteres')
        passed('Combined 4000 character training budget validated')

        page.locator('#automation-dialog .close').click()
        page.locator('#nav-integrations').click()
        expect(page.locator('#integrations-dialog')).to_be_visible()
        page.locator('#integration-connect').click()
        expect(page.locator('#channel')).to_be_visible()
        page.locator('#channel .close').click()
        passed('Integrations opens WhatsApp pairing panel')
        page.set_viewport_size({'width': 390, 'height': 844})
        assert page.evaluate('document.documentElement.scrollWidth') == 390
        screenshot(page, 'inbox-mobile')
        page.close()

        config = {
            'welcome': '', 'welcomeEnabled': False, 'graph': None, 'graphEnabled': False,
            'ai': {'enabled': False, 'provider': 'openai', 'model': '',
                   'instructions': 'Treinamento legado que deve ser preservado.', 'attachmentIds': []}
        }
        saves = []

        def automation(route):
            if route.request.method == 'PUT':
                config.clear()
                config.update(route.request.post_data_json)
                saves.append(dict(config))
            route.fulfill(status=200, content_type='application/json', body=json.dumps(config))

        page = new_page(browser)
        page.route('**/api/automation', automation)
        page.goto(base, wait_until='domcontentloaded')
        page.locator('#open-automation').click()
        expect(page.locator('#auto-save-state')).to_contain_text('Configurações da conta carregadas')
        page.locator('.graph-toolbox button').filter(has_text='Qualificar lead').click()
        page.locator('.graph-toolbox button').filter(has_text='Boas-vindas').click()
        expect(page.locator('#graph-canvas .graph-card')).to_have_count(5)
        page.locator('#auto-form [type=submit]').click()
        expect(page.locator('#auto-status')).to_contain_text('Configurações salvas com sucesso')
        assert saves and len(config['graph']['nodes']) == 5
        passed('Mocked connected-account API receives configuration payload')

        graph = config['graph']
        by_id = {node['id']: node for node in graph['nodes']}
        visited = set()
        visiting = set()

        def visit(node_id):
            if not node_id or node_id in visited:
                return
            assert node_id in by_id, 'Graph points to a missing node'
            assert node_id not in visiting, 'Graph has a cycle'
            visiting.add(node_id)
            node = by_id[node_id]
            visit(node.get('next'))
            for branch in node['options']:
                visit(branch.get('next'))
            visiting.remove(node_id)
            visited.add(node_id)

        visit(graph['start'])
        assert len(visited) == 5, 'Appended template left an unreachable node'
        passed('Appended templates form a reachable acyclic graph')

        assert config['ai']['instructions'] == 'Treinamento legado que deve ser preservado.'
        page.locator('#automation-dialog .close').click()
        page.locator('#nav-ai').click()
        expect(page.locator('#ai-instructions')).to_have_value('Treinamento legado que deve ser preservado.')
        passed('Legacy AI instructions survive save and reopen')
        expect(page.locator('#ai-section')).to_be_visible()
        passed('AI navigation opens the correct panel')

        page.set_viewport_size({'width': 390, 'height': 844})
        for tab, image in [('ai-section', 'ai-mobile'), ('graph-section', 'automation-mobile')]:
            page.locator(f'[data-auto-tab={tab}]').click()
            widths = page.locator('#automation-dialog').evaluate(
                '(dialog) => [dialog.clientWidth, dialog.scrollWidth]'
            )
            assert widths[0] == widths[1], f'{tab} overflows horizontally'
            screenshot(page, image)
        assert not page_errors, f'Unexpected JavaScript errors: {page_errors}'
        assert len(checks) == 21
        print(json.dumps({'passed': len(checks), 'pageErrors': page_errors}, indent=2))
    finally:
        browser.close()
