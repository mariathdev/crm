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
FIXTURE.setdefault('/api/flows', [])
FIXTURE.setdefault('/api/leads/3/scheduled', [])
FIXTURE.setdefault('/api/ai/agents', [])
FIXTURE.setdefault('/api/ai/providers', [])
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
    ('open-help', '#help-dialog', 'Primeiros passos'),
]
# Escritas aceitas pela simulação: (método, caminho) -> corpo da resposta. Cada chamada fica em `writes` para conferência.
WRITES = {
    ('POST', '/api/leads/3'): {'ok': True},
    ('POST', '/api/leads/3/scheduled'): {'ok': True},
    ('POST', '/api/quick-replies'): {'ok': True},
    ('POST', '/api/flows'): {'ok': True},
    ('DELETE', '/api/quick-replies/1'): {'ok': True},
    ('PUT', '/api/pipelines/default/stages'): {'ok': True},
    ('PATCH', '/api/leads/3'): {'optedOut': True},
}
# Telas pesadas que só baixam o JS ao serem abertas (web/lazy.js): item do menu -> módulo
LAZY = {'nav-dashboard': '/dashboard.js', 'nav-email': '/email.js', 'nav-ai': '/agents.js',
        'nav-ads-conversions': '/ads-conversions.js', 'nav-integrations': '/integration-connect.js'}
VIEWPORTS = {'desktop': {'width': 1440, 'height': 900}, 'celular': {'width': 390, 'height': 844}}
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--chromium', default=shutil.which('chromium'))
parser.add_argument('--screenshots', type=Path)
args = parser.parse_args()
failures, modules_by_screen, boot_modules, boot_api = [], {}, {}, {}


def check(condition, message):
    if not condition:
        failures.append(message)
        print('FALHA:', message, flush=True)


def visible_in_window(page, selector):
    """Confere a caixa inteira, inclusive se um painel ancestral recorta seu conteúdo."""
    return page.locator(selector).first.evaluate("""element => {
        const rect = element.getBoundingClientRect();
        if (!rect.width || !rect.height || rect.top < -1 || rect.left < -1 ||
            rect.bottom > innerHeight + 1 || rect.right > innerWidth + 1) return false;
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent), box = parent.getBoundingClientRect();
            if (['auto','scroll','hidden','clip'].includes(style.overflowY) &&
                (rect.top < box.top - 1 || rect.bottom > box.bottom + 1)) return false;
        }
        return true;
    }""")


def check_double_zoom_layout(page, target, viewport, where):
    """Simula o viewport CSS resultante de ampliar a janela de 1440 × 900 a 200%."""
    page.set_viewport_size({'width': 720, 'height': 450})
    try:
        check(page.evaluate('innerWidth === 720 && innerHeight === 450 && document.documentElement.scrollWidth <= innerWidth'),
              f'{where}: refluxo a 200% em 720 × 450 CSS px')
        check(target.is_visible() and target.bounding_box()['width'] <= 720,
              f'{where}: área identificada por nome acessível cabe na largura ampliada')
        if args.screenshots:
            args.screenshots.mkdir(parents=True, exist_ok=True)
            slug = re.sub(r'[^\w-]+', '-', where.lower()).strip('-')
            page.screenshot(path=str(args.screenshots / f'refluxo-720x450-{slug}.png'))
    finally:
        page.set_viewport_size(viewport)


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
            problems, loaded, unmocked, writes, api_calls = [], set(), [], [], []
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
                    api_calls.append(request.method + ' ' + url.path)
                    if request.method == 'GET' and url.path in FIXTURE:
                        body = FIXTURE[url.path]
                        if url.path == '/api/leads/3' and any(w['method'] == 'PATCH' for w in writes):
                            # Como o servidor real: depois da oposição registrada, toda leitura do contato já vem bloqueada.
                            body = {**body, 'lead': {**body['lead'], 'optedOut': True}}
                        return request_route.fulfill(status=200, content_type='application/json', body=json.dumps(body))
                    if (request.method, url.path) in WRITES:
                        writes.append({'method': request.method, 'path': url.path, 'body': request.post_data or '', 'key': request.headers.get('idempotency-key')})
                        return request_route.fulfill(status=200, content_type='application/json', body=json.dumps(WRITES[(request.method, url.path)]))
                    unmocked.append(f'{request.method} {url.path}')
                    return request_route.fulfill(status=404, content_type='application/json', body='{"error":"Fora da simulação."}')
                if url.path.endswith('.js'):
                    loaded.add(url.path)
                return request_route.continue_()
            page.route('**/*', route)
            # Salto de layout na carga: deve ficar abaixo do limite "bom" do navegador (0,1) com folga
            page.add_init_script("window.__cls=0;new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput)window.__cls+=e.value}).observe({type:'layout-shift',buffered:true});")
            page.goto(base + '/', wait_until='networkidle')
            page.wait_for_timeout(500)
            cls = page.evaluate('window.__cls')
            check(cls < 0.01, f'{label}: salto de layout na carga abaixo de 0,01 ({cls:.4f})')
            boot_modules[label] = sorted(loaded)
            boot_api[label] = sorted(set(api_calls))
            # Sem salto de layout: a barra do funil vem no HTML, então o resumo fica no mesmo lugar antes e depois do JS
            top_with_js = page.locator('#queue-options > summary').bounding_box()['y']
            plain = context.new_page()
            plain.route('**/*.js', lambda r: r.abort())
            plain.route('**/api/**', lambda r: r.fulfill(status=401, content_type='application/json', body='{}'))
            plain.goto(base + '/', wait_until='load')
            top_without_js = plain.locator('#queue-options > summary').bounding_box()['y']
            check(plain.locator('#pipeline-context').count() == 1, f'{label}: a barra do funil existe no HTML sem JS')
            check(abs(top_with_js - top_without_js) <= 1, f'{label}: o resumo não muda de lugar quando o JS chega ({top_without_js} -> {top_with_js})')
            plain.close()
            check(page.get_by_text('Ambiente local', exact=True).count() == 0,
                  f'{label}: cabeçalho sem rótulo de ambiente')
            if label == 'desktop':
                toggle = page.locator('#nav-toggle')
                initial_width = page.locator('#main-content').bounding_box()['width']
                check(toggle.get_attribute('aria-expanded') == 'true', 'desktop: menu começa aberto')
                toggle.press('Enter')
                check(not page.locator('#sidebar').is_visible() and toggle.get_attribute('aria-expanded') == 'false'
                      and page.locator('#main-content').bounding_box()['width'] > initial_width,
                      'desktop: teclado recolhe a lateral e amplia o conteúdo')
                page.reload(wait_until='networkidle')
                check(not page.locator('#sidebar').is_visible(), 'desktop: preferência continua após recarregar')
                page.set_viewport_size({'width': 390, 'height': 844})
                toggle.press('Enter')
                check(page.locator('#sidebar').is_visible() and toggle.get_attribute('aria-expanded') == 'true',
                      'desktop → celular: gaveta abre mesmo com lateral desktop recolhida')
                page.keyboard.press('Escape')
                check(toggle.evaluate('element => document.activeElement === element'),
                      'celular: Escape devolve foco ao acionador')
                page.set_viewport_size(viewport)
                toggle.press('Space')
                check(page.locator('#sidebar').is_visible() and toggle.get_attribute('aria-expanded') == 'true',
                      'celular → desktop: teclado reabre a lateral')
                check(page.locator('#workspace-menu').evaluate("""button => {
                    const chevron = button.lastElementChild.getBoundingClientRect();
                    return chevron.width >= 14 && chevron.right < button.getBoundingClientRect().right;
                }"""), 'desktop: seletor de empresa conserva o ícone completo')
            for item, area, title in SCREENS:
                if label == 'celular':
                    page.click('#nav-toggle')
                    check(page.get_attribute('#nav-toggle', 'aria-expanded') == 'true', f'{label} {item}: o menu abre')
                loaded_before = set(loaded)
                if label == 'celular':
                    page.locator('#' + item).press('Enter')
                else:
                    page.click('#' + item)
                page.wait_for_timeout(700)
                where = f'{label} {item}'
                check(page.is_visible(area), f'{where}: área principal {area} visível')
                check(page.is_visible(title) and page.inner_text(title).strip() != '', f'{where}: título {title} visível')
                check(page.get_attribute('#' + item, 'aria-current') == 'page', f'{where}: item do menu marcado como atual')
                check(page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth') <= 0, f'{where}: sem rolagem horizontal')
                if label == 'celular':
                    check(page.get_attribute('#nav-toggle', 'aria-expanded') == 'false', f'{where}: o menu fecha ao escolher o item')
                    check(page.locator(title).evaluate('node => node === document.activeElement'),
                          f'{where}: o foco do teclado chega ao título do destino')
                if item == 'nav-email':
                    check(page.locator('.em-stat').count() == 2 and not page.is_visible('.em-thread-list')
                          and page.is_visible('.em-reader > .em-empty'),
                          f'{where}: indicadores e estado vazio sem duplicação')
                    if label == 'celular':
                        account = page.locator('#email-account-filter').bounding_box()
                        direction = page.locator('#email-direction-filter').bounding_box()
                        check(abs(account['y'] - direction['y']) <= 1, f'{where}: seletores na mesma linha')
                if item == 'nav-integrations':
                    guide = page.locator('.ic-guide > summary')
                    check(not page.is_visible('.ic-journey'), f'{where}: guia começa recolhido')
                    guide.press('Enter')
                    check(page.is_visible('.ic-journey') and page.locator('.ic-journey article').count() == 3,
                          f'{where}: três passos acessíveis por teclado')
                    guide.press('Space')
                    check(not page.is_visible('.ic-journey'), f'{where}: teclado recolhe o guia')
                if item == 'nav-ai':
                    check(page.is_visible('.agent-empty-studio') and not page.is_visible('.agents-rail'),
                          f'{where}: o estado inicial ocupa a largura do painel')
                    check(not page.is_visible('#agents-feedback'), f'{where}: a lista vazia não gera erro')
                if item == 'nav-tasks':
                    check(page.is_visible('#task-result-count') and not page.locator('#task-date-filters').evaluate('(node)=>node.open'),
                          f'{where}: quantidade junto da lista e prazo disponível sob demanda')
                if item == 'nav-dashboard':
                    kpi = page.locator('.dash-kpi').first
                    check(kpi.bounding_box()['y'] <= 360, f'{where}: primeiro KPI na primeira janela')
                    definitions = page.get_by_role('button', name='Como calculamos', exact=True)
                    check(definitions.count() == 1 and not page.locator('.dash-methodology').count(),
                          f'{where}: uma única entrada para a metodologia')
                    definitions.press('Enter')
                    dialog = page.get_by_role('dialog', name='Como calculamos os indicadores')
                    check(dialog.is_visible() and dialog.get_by_role('heading', name='Cobertura dos dados').is_visible(),
                          f'{where}: contexto da cobertura disponível no diálogo')
                    page.keyboard.press('Escape')
                    check(definitions.evaluate('element => document.activeElement === element'),
                          f'{where}: diálogo devolve foco ao botão')
                if item in ('nav-inbox','nav-board','nav-dashboard'):
                    selector = {'nav-inbox':'#chat-list .card','nav-board':'#board .card','nav-dashboard':'.dash-kpi'}[item]
                    if item != 'nav-dashboard':
                        page.select_option('#channel-filter','demo')
                    page.locator(selector).first.wait_for()
                    sizes = [viewport, {'width':320,'height':640}] if label == 'celular' else [viewport]
                    for size in sizes:
                        page.set_viewport_size(size)
                        page.evaluate('window.scrollTo(0,0)')
                        first_y = page.locator(selector).first.bounding_box()['y']
                        limit = 360 if item == 'nav-dashboard' else 380 if label == 'celular' else 320
                        check(first_y <= limit and visible_in_window(page,selector),
                              f'{item} {size["width"]}: primeiro registro inteiro, y={first_y:.0f}, meta {limit}')
                    page.set_viewport_size(viewport)
                    if item != 'nav-dashboard':
                        page.select_option('#channel-filter','whatsapp')
                if label == 'celular':
                    if item == 'nav-dashboard':
                        page.locator('#dash-advanced > summary').press('Enter')
                        first = page.locator('#dash-pipeline').bounding_box()
                        second = page.locator('#dash-channel').bounding_box()
                        check(abs(first['y'] - second['y']) <= 1, f'{where}: filtros lado a lado')
                        page.locator('#dash-advanced > summary').press('Enter')
                    if item == 'nav-tasks':
                        status = page.get_by_role('combobox', name='Status das tarefas').bounding_box()
                        search = page.get_by_role('searchbox', name='Buscar tarefas').bounding_box()
                        check(status['width'] >= search['width'] - 1, f'{where}: status ocupa a largura do filtro')
                    if item == 'nav-team':
                        select = page.locator('.tc-filters select').bounding_box()
                        search = page.locator('.tc-search input').bounding_box()
                        check(abs(select['width'] - search['width']) <= 1, f'{where}: busca e status usam a largura disponível')
                    page.set_viewport_size({'width': 320, 'height': 640})
                    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth'),
                          f'{where}: sem rolagem horizontal a 320 px')
                    page.set_viewport_size(viewport)
                else:
                    page.set_viewport_size({'width': 1024, 'height': 768})
                    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth'),
                          f'{where}: sem rolagem horizontal a 1024 px')
                    heading = page.get_by_role('heading', name=page.inner_text(title).strip(), exact=True).first
                    check_double_zoom_layout(page, heading, viewport, where)
                modules_by_screen.setdefault(item, {})[label] = sorted(loaded - loaded_before)
                if item in LAZY:
                    check(LAZY[item] not in boot_modules[label], f'{where}: {LAZY[item]} não carrega no início')
                    check(LAZY[item] in loaded, f'{where}: {LAZY[item]} carrega ao abrir a tela')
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
                box = page.locator(dialog).bounding_box()
                check(abs(box['x'] + box['width'] / 2 - viewport['width'] / 2) <= 2,
                      f'{where}: diálogo centralizado na horizontal')
                if label == 'celular':
                    page.set_viewport_size({'width': 320, 'height': 640})
                    check(page.evaluate("""(selector) => {
                        const dialog = document.querySelector(selector);
                        const box = dialog.getBoundingClientRect();
                        return box.left >= 0 && box.right <= innerWidth
                            && dialog.scrollWidth <= dialog.clientWidth + 1;
                    }""", dialog), f'{where}: conteúdo do diálogo cabe a 320 px')
                    if opener == 'nav-accounts':
                        check(page.evaluate("""() => {
                            const tabs = document.querySelector('.ac-tabs');
                            return tabs.scrollWidth <= tabs.clientWidth + 1;
                        }"""), f'{where}: todas as abas cabem sem rolagem lateral')
                    if opener == 'open-campaigns':
                        check(page.evaluate("""() => {
                            const filters = document.querySelector('.campaign-filters');
                            return [...filters.querySelectorAll(':is(input, select)')]
                                .filter(control => control.getClientRects().length)
                                .every(control => control.getBoundingClientRect().width > 90);
                        }"""), f'{where}: busca e filtros legíveis a 320 px')
                    page.set_viewport_size(viewport)
                else:
                    named_dialog = page.get_by_role('dialog', name=re.compile(re.escape(heading), re.IGNORECASE))
                    check_double_zoom_layout(page, named_dialog, viewport, where)
                if args.screenshots:
                    page.screenshot(path=str(args.screenshots / f'{label}-{opener}.png'))
                page.keyboard.press('Escape')
                page.wait_for_timeout(300)
                check(not page.is_visible(dialog + '[open]'), f'{where}: Esc fecha o diálogo')
                if label == 'celular':
                    check(page.locator('#nav-toggle').evaluate('node => node === document.activeElement'),
                          f'{where}: fechar o diálogo retorna ao botão visível da gaveta')
            page.click('#nav-toggle') if label == 'celular' else None
            page.click('#open-automation')
            page.wait_for_timeout(900)
            check(page.is_visible('#workflows-workspace'), f'{label} open-automation: estúdio de automações visível')
            check(page.get_attribute('#open-automation', 'aria-current') == 'page', f'{label} open-automation: item atual')
            check(page.evaluate('document.documentElement.scrollWidth <= innerWidth'),
                  f'{label} open-automation: sem rolagem horizontal')
            if label == 'desktop':
                title = page.locator('#workflows-workspace h1').inner_text()
                check_double_zoom_layout(page, page.get_by_role('heading', name=title, exact=True), viewport, 'Automações')
            if args.screenshots:
                page.screenshot(path=str(args.screenshots / f'{label}-open-automation.png'))
            if label == 'celular':
                page.click('#nav-toggle')
            page.click('#nav-inbox')
            page.wait_for_timeout(500)
            check(not page.is_visible('#workflows-workspace'), f'{label}: sair do estúdio volta à caixa de entrada')
            # Editor de etapas do funil: abre pelo quadro, acrescenta uma etapa e grava a lista inteira
            page.click('#nav-toggle') if label == 'celular' else None
            page.click('#nav-board')
            page.wait_for_timeout(500)
            page.click('#queue-options > summary')
            page.click('#edit-pipeline')
            check(page.is_visible('#pipeline-editor[open]'), f'{label} etapas: o editor abre')
            if label == 'desktop':
                check_double_zoom_layout(page, page.get_by_role('dialog', name='Editar etapas do funil'),
                                         viewport, 'Editor de etapas')
            before = page.locator('#stage-rows > *').count()
            check(before >= 2, f'{label} etapas: lista as etapas do funil ({before})')
            page.click('#add-stage')
            check(page.locator('#stage-rows > *').count() == before + 1, f'{label} etapas: adicionar cria uma linha')
            check(page.evaluate('document.activeElement.closest("#stage-rows") !== null'), f'{label} etapas: o foco vai para a nova etapa')
            page.keyboard.type('Etapa de teste')
            page.click('#pipeline-form [type=submit]')
            page.wait_for_timeout(600)
            put = [w for w in writes if w['method'] == 'PUT']
            check(len(put) == 1 and 'Etapa de teste' in put[0]['body'] and put[0]['body'].count('"name"') == before + 1, f'{label} etapas: grava todas as etapas ({put})')
            check(not page.is_visible('#pipeline-editor[open]'), f'{label} etapas: o editor fecha depois de gravar')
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
            check(visible_in_window(page,'#reply') and visible_in_window(page,'#send'),
                  f'{label} conversa: resposta e envio cabem por inteiro ao abrir')
            check(page.inner_text('#lead-name').strip() != '', f'{label} conversa: nome do contato visível')
            if label == 'celular':
                check(page.evaluate('document.activeElement.id') == 'lead-name',
                      f'{label} conversa: o foco acompanha a abertura')
            check(page.evaluate("""() => Boolean(document.querySelector('#reply')
                .compareDocumentPosition(document.querySelector('#lead-operations-panel'))
                & Node.DOCUMENT_POSITION_FOLLOWING)"""),
                  f'{label} conversa: atividades ficam depois da resposta')
            page.focus('#reply')
            page.keyboard.press('Tab')
            check(page.evaluate("document.activeElement.matches('#composer-options > summary')"),
                  f'{label} conversa: o teclado alcança as ferramentas da resposta')
            if label == 'celular':
                page.set_viewport_size({'width': 320, 'height': 640})
                check(page.evaluate("""() => {
                    const reply = document.querySelector('#reply').getBoundingClientRect();
                    const submit = document.querySelector('#send').getBoundingClientRect();
                    return document.documentElement.scrollWidth <= innerWidth
                        && submit.top >= reply.bottom && submit.right <= innerWidth && submit.height >= 44;
                }"""), f'{label} conversa: envio visível e sem sobreposição a 320 px')
                check(visible_in_window(page,'#reply') and visible_in_window(page,'#send'),
                      f'{label} conversa: campo e envio inteiros em 320 × 640')
                page.set_viewport_size(viewport)
                # Reduz só a altura disponível. O teclado físico do Edge conduz foco e digitação.
                conversation = page.get_by_role('region', name=page.inner_text('#lead-name'), exact=True)
                reply = conversation.get_by_role('textbox', name='Resposta', exact=True)
                send = conversation.get_by_role('button', name='Enviar simulação', exact=True)
                before_keyboard = len(writes)
                reply.focus()
                page.set_viewport_size({'width': 390, 'height': 450})
                check(reply.evaluate('node => node === document.activeElement'), 'Teclado móvel: foco mantido ao reduzir a área disponível')
                draft = 'Rascunho com teclado aberto'
                page.keyboard.type(draft)
                check(reply.input_value() == draft, 'Teclado móvel: campo Resposta aceita a digitação')
                page.keyboard.press('Tab')
                page.keyboard.press('Tab')
                check(send.evaluate('node => node === document.activeElement') and visible_in_window(page, '#send'),
                      'Teclado móvel: Tab alcança o botão Enviar visível em 390 × 450')
                if args.screenshots:
                    page.screenshot(path=str(args.screenshots / 'celular-chat-teclado-390x450.png'))
                page.set_viewport_size(viewport)
                check(reply.input_value() == draft and len(writes) == before_keyboard,
                      'Teclado móvel: restaurar a altura mantém o rascunho e não envia nenhuma requisição de escrita')
                reply.fill('')
            if args.screenshots:
                page.screenshot(path=str(args.screenshots / f'{label}-chat-aberto.png'), full_page=True)
            page.fill('#reply', 'Mensagem de teste')
            page.wait_for_timeout(200)
            check(not page.is_disabled('#send'), f'{label} conversa: envio habilitado com texto')
            page.fill('#reply', '')
            # Anexo: escolher um arquivo mostra o rascunho e permite remover
            page.locator('#composer-options > summary').press('Enter')
            page.select_option('#attachment-mode', 'document')
            page.set_input_files('#chat-file', files=[{'name': 'proposta.txt', 'mimeType': 'text/plain', 'buffer': b'Proposta sintetica'}])
            page.wait_for_timeout(300)
            check(page.is_visible('#audio-draft') and 'proposta.txt' in page.inner_text('#attachment-preview'), f'{label} anexo: arquivo aparece no rascunho')
            page.click('#attachment-preview button')
            check(not page.is_visible('#audio-draft'), f'{label} anexo: remover esvazia o rascunho')
            # Envio: grava um comando idempotente e limpa o campo
            page.fill('#reply', 'Mensagem de teste')
            page.click('#send')
            page.wait_for_timeout(800)
            sent = [w for w in writes if w['path'] == '/api/leads/3']
            check(len(sent) == 1 and 'Mensagem de teste' in sent[0]['body'] and sent[0]['key'], f'{label} envio: uma chamada com o texto e chave de idempotência ({sent})')
            check(page.input_value('#reply') == '', f'{label} envio: o campo é limpo depois da confirmação')
            # Mensagens salvas (a prévia PostgreSQL responde no modo arquivado): lista, cópia para a resposta e criação
            page.evaluate("document.querySelector('#quick-menu').click()")
            page.wait_for_selector('#quick-list .saved-row')
            check(page.locator('#quick-list .saved-row').count() >= 3, f'{label} salvas: lista as mensagens')
            page.get_by_role('button', name='Copiar para a resposta').first.click()
            page.wait_for_timeout(300)
            check(not page.is_visible('#quick-dialog[open]'), f'{label} salvas: copiar fecha o diálogo')
            check(page.input_value('#reply') == FIXTURE['/api/quick-replies']['replies'][0]['body'], f'{label} salvas: o texto vai para a resposta')
            page.fill('#reply', '')
            page.evaluate("document.querySelector('#quick-menu').click()")
            page.wait_for_selector('#quick-list .saved-row')
            page.locator('#quick-create > summary').press('Enter')
            page.fill('#quick-name', 'Boas-vindas de teste')
            page.fill('#quick-text', 'Olá, tudo bem?')
            page.click('#quick-form [type=submit]')
            page.wait_for_timeout(500)
            created = [w for w in writes if w['path'] == '/api/quick-replies']
            check(len(created) == 1 and 'Boas-vindas de teste' in created[0]['body'], f'{label} salvas: cria a mensagem salva ({created})')
            # Roteiros: abre a partir das mensagens salvas e cria um roteiro com dois passos
            page.click('#open-flows')
            page.wait_for_selector('#flow-dialog[open] #flow-steps > *')
            check(page.locator('#flow-steps > *').count() == 2, f'{label} roteiros: começa com dois passos')
            page.fill('#flow-name', 'Roteiro de teste')
            for position, box in enumerate(page.locator('#flow-steps .flow-body').all()):
                box.fill(f'Passo {position + 1}')
            page.click('#flow-form [type=submit]')
            page.wait_for_timeout(500)
            flows = [w for w in writes if w['path'] == '/api/flows']
            check(len(flows) == 1 and 'Roteiro de teste' in flows[0]['body'] and 'Passo 2' in flows[0]['body'], f'{label} roteiros: cria o roteiro ({flows})')
            page.keyboard.press('Escape')
            page.wait_for_timeout(200)
            if page.is_visible('#quick-dialog[open]'):
                page.keyboard.press('Escape')
            # Excluir mensagem salva: recusar a confirmação não apaga; aceitar envia um DELETE idempotente
            page.evaluate("document.querySelector('#quick-menu').click()")
            page.wait_for_selector('#quick-list .saved-row')
            page.once('dialog', lambda d: d.dismiss())
            page.get_by_role('button', name='Excluir Modelo sintético 01').click()
            page.wait_for_timeout(300)
            check(not [w for w in writes if w['method'] == 'DELETE'], f'{label} salvas: recusar a confirmação não exclui')
            page.once('dialog', lambda d: d.accept())
            page.get_by_role('button', name='Excluir Modelo sintético 01').click()
            page.wait_for_timeout(500)
            deleted = [w for w in writes if w['method'] == 'DELETE']
            check(len(deleted) == 1 and deleted[0]['path'] == '/api/quick-replies/1' and deleted[0]['key'], f'{label} salvas: exclui com chave de idempotência ({deleted})')
            page.keyboard.press('Escape')
            # Salvar a mensagem do chat: pede um nome, grava o texto e abre a biblioteca
            page.fill('#reply', '')
            page.click('#save-composer')
            check(not page.is_visible('#save-draft-dialog[open]'), f'{label} rascunho: sem texto não abre o diálogo')
            page.fill('#reply', 'Texto para reutilizar')
            page.click('#save-composer')
            check(page.is_visible('#save-draft-dialog[open]'), f'{label} rascunho: o diálogo de nome abre')
            before_saved = len([w for w in writes if w['path'] == '/api/quick-replies'])
            page.fill('#save-draft-name', 'Rascunho do chat')
            page.click('#save-draft-form [type=submit]')
            page.wait_for_timeout(600)
            saved_draft = [w for w in writes if w['path'] == '/api/quick-replies'][before_saved:]
            check(len(saved_draft) == 1 and 'Rascunho do chat' in saved_draft[0]['body'] and 'Texto para reutilizar' in saved_draft[0]['body'], f'{label} rascunho: grava nome e texto ({saved_draft})')
            check(not page.is_visible('#save-draft-dialog[open]') and page.is_visible('#quick-dialog[open]'), f'{label} rascunho: fecha o diálogo e abre a biblioteca')
            page.keyboard.press('Escape')
            # Agendamento: usa o texto da resposta e envia a data escolhida
            page.fill('#reply', 'Mensagem agendada')
            page.evaluate("document.querySelector('#open-schedules').click()")
            page.wait_for_selector('#schedule-dialog[open]')
            check(page.input_value('#schedule-text') == 'Mensagem agendada', f'{label} agendamento: leva o texto da resposta')
            page.fill('#schedule-date', '2031-01-15T10:30')
            page.click('#schedule-form [type=submit]')
            page.wait_for_timeout(500)
            scheduled = [w for w in writes if w['path'] == '/api/leads/3/scheduled']
            check(len(scheduled) == 1 and 'Mensagem agendada' in scheduled[0]['body'] and 'dueAt' in scheduled[0]['body'], f'{label} agendamento: cria o agendamento ({scheduled})')
            page.keyboard.press('Escape')
            # Oposição do contato: cancelar não grava; confirmar bloqueia os envios
            page.click('#lead-profile summary')
            page.get_by_role('button', name='Registrar oposição').click()
            check(page.is_visible('#contact-opposition-dialog[open]'), f'{label} oposição: o diálogo abre')
            page.click('#cancel-contact-opposition')
            check(not page.is_visible('#contact-opposition-dialog[open]') and not [w for w in writes if w['method'] == 'PATCH'], f'{label} oposição: cancelar não grava')
            page.get_by_role('button', name='Registrar oposição').click()
            page.click('#contact-opposition-dialog [type=submit]')
            page.wait_for_timeout(600)
            patch = [w for w in writes if w['method'] == 'PATCH']
            check(len(patch) == 1 and '"opposition":true' in patch[0]['body'].replace(' ', ''), f'{label} oposição: confirma a oposição ({patch})')
            check(page.is_visible('#lead-opposition-status'), f'{label} oposição: o estado de bloqueio aparece')
            check(page.is_disabled('#send'), f'{label} oposição: o envio fica bloqueado')
            page.locator('#close-chat').press('Enter')
            check(not page.is_visible('#conversation'), f'{label} conversa: fechar retorna à lista')
            check(page.evaluate("document.activeElement.matches('#chat-list button[data-lead-id]')"),
                  f'{label} conversa: o foco retorna ao cartão')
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
print(json.dumps({'telas': len(SCREENS), 'dialogos': len(DIALOGS) + 1, 'falhas': len(failures), 'modulosNoInicio': {k: len(v) for k, v in boot_modules.items()}, 'apiNoInicio': boot_api, 'modulosCarregadosDepoisDoInicio': {k: v for k, v in modules_by_screen.items() if any(v.values())}}, ensure_ascii=False)[:6000])
sys.exit(1 if failures else 0)
