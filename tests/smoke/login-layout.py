"""Regressão de layout e interação do login, com respostas HTTP sintéticas.

Uso: python tests/smoke/login-layout.py [--chromium CAMINHO_DO_CHROMIUM]
Requer Python com Playwright e um Chromium instalado. Não requer servidor, banco
ou credenciais. A autenticação real e o dispositivo WebAuthn têm smokes próprios.
"""
import argparse
import secrets
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


WEB = Path(__file__).resolve().parents[2] / 'web'
ORIGIN = 'https://crm.example.test'
MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
    '.woff': 'font/woff', '.webp': 'image/webp', '.png': 'image/png', '.ico': 'image/x-icon',
    '.webmanifest': 'application/manifest+json', '.avif': 'image/avif',
}


class AccessFixture:
    def __init__(self):
        self.initialized = True
        self.email_recovery = True
        self.requests = []
        self.unexpected = []

    def handle(self, route):
        path = urlsplit(route.request.url).path
        method = route.request.method
        if path == '/api/auth/status' and method == 'GET':
            route.fulfill(json={'initialized': self.initialized, 'emailRecoveryAvailable': self.email_recovery})
        elif path == '/api/auth/connected' and method == 'GET':
            route.fulfill(json={'accounts': []})
        elif path == '/api/auth/recovery/request' and method == 'POST':
            self.requests.append(route.request.post_data_json)
            route.fulfill(status=202, json={'accepted': True})
        elif path == '/api/auth/login' and method == 'POST':
            route.fulfill(status=202, json={'mfa': {'type': 'authenticate'}})
        else:
            target = (WEB / ('login.html' if path == '/login' else path.lstrip('/'))).resolve()
            if method == 'GET' and WEB in target.parents and target.is_file():
                route.fulfill(path=str(target), content_type=MIME.get(target.suffix, 'application/octet-stream'))
            else:
                self.unexpected.append((method, path))
                route.fulfill(status=404, body='')


def open_login(page, suffix=''):
    page.goto(ORIGIN + '/login' + suffix)
    expect(page.locator('#access-form')).to_be_visible()
    page.evaluate('document.fonts.ready')


def check_layout(page, width, height):
    page.set_viewport_size({'width': width, 'height': height})
    open_login(page)
    summary = page.locator('#recovery-help > summary')
    button = page.locator('#access-submit')
    primary = button.bounding_box()
    help_target = summary.bounding_box()
    assert help_target and primary
    assert help_target['y'] >= primary['y'] + primary['height'] - 1, (width, primary, help_target)
    assert min(help_target['height'], help_target['width']) >= 44, (width, help_target)
    primary_center = primary['x'] + primary['width'] / 2
    summary_center = help_target['x'] + help_target['width'] / 2
    assert abs(summary_center - primary_center) <= 1, (width, primary_center, summary_center)
    if (width, height) == (390, 844):
        assert help_target['y'] + help_target['height'] <= height
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
    visible_logo = page.locator('main img[src^="/brand/crm-logo"]:visible')
    expect(visible_logo).to_have_count(1)
    assert visible_logo.bounding_box()['width'] >= 220
    assert page.locator('main img:visible').evaluate_all('(images) => images.every(img => img.complete && img.naturalWidth > 0)')
    button.focus()
    page.keyboard.press('Tab')
    expect(summary).to_be_focused()


def check_email_recovery(page, fixture):
    open_login(page)
    first = 'atendimento@example.test'
    alternate = 'comercial@example.test'
    page.locator('#access-email').fill(first)
    summary = page.locator('#recovery-help > summary')
    field = page.locator('#recovery-email')
    summary.press('Enter')
    expect(field).to_be_visible()
    expect(field).to_have_value(first)
    expect(page.locator('#operator-recovery-help')).to_be_hidden()
    field.fill(alternate)
    summary.press('Space')
    expect(field).to_be_hidden()
    page.locator('#access-email').fill('outra@example.test')
    summary.press('Enter')
    expect(field).to_have_value(alternate)
    page.locator('#email-recovery-submit').press('Enter')
    expect(page.locator('#email-recovery-result')).to_contain_text('Se o e-mail estiver habilitado')
    assert fixture.requests == [{'email': alternate}]
    summary.press('Space')
    expect(field).to_be_hidden()


def check_operator_and_setup(page, fixture):
    fixture.email_recovery = False
    open_login(page)
    summary = page.locator('#recovery-help > summary')
    summary.press('Space')
    expect(page.locator('#operator-recovery-help')).to_be_visible()
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    expect(page.locator('#email-recovery-form')).to_be_hidden()
    fixture.initialized = False
    page.goto(ORIGIN + '/login')
    expect(page.locator('#first-access-note')).to_be_visible()
    expect(page.locator('#recovery-help')).to_be_hidden()
    open_login(page, '#setup=' + secrets.token_urlsafe(32))
    expect(page).to_have_url(ORIGIN + '/login')
    expect(page.locator('#access-email')).to_be_focused()
    expect(page.locator('#confirm-password')).to_be_visible()
    expect(page.locator('#access-description')).to_be_visible()
    expect(page.locator('#recovery-help')).to_be_hidden()
    assert len(fixture.requests) == 1


def check_mfa_prompt(page, fixture):
    fixture.initialized = True
    open_login(page)
    page.locator('#access-email').fill('atendimento@example.test')
    page.locator('#access-password').fill(secrets.token_urlsafe(24))
    page.locator('#access-submit').press('Enter')
    expect(page.get_by_role('button', name='Confirmar chave de acesso')).to_be_focused()
    expect(page.locator('#access-description')).to_be_visible()
    expect(page.locator('#access-form')).to_be_hidden()
    expect(page.locator('#recovery-help')).to_be_hidden()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chromium', help='Executável do Chromium. O padrão usa o instalado pelo Playwright.')
    args = parser.parse_args()
    fixture = AccessFixture()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium)
        try:
            page = browser.new_page()
            page.route('**/*', fixture.handle)
            for width, height in [(1440, 900), (834, 900), (390, 844), (320, 568), (844, 390)]:
                check_layout(page, width, height)
            page.set_viewport_size({'width': 390, 'height': 844})
            check_email_recovery(page, fixture)
            check_operator_and_setup(page, fixture)
            check_mfa_prompt(page, fixture)
            assert not fixture.unexpected, fixture.unexpected
        finally:
            browser.close()
    print('Login verificado em cinco tamanhos, com teclado, recuperação, primeiro acesso e foco na chave.')


if __name__ == '__main__':
    main()
