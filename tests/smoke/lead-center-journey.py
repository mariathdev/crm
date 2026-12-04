"""Falha parcial da mensagem inicial e limites de importação na Central de leads."""
import argparse
import json
import shutil
import subprocess
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]

def check(page, origin):
    fixture = json.loads((ROOT/'tests/fixtures/screens-api.json').read_text(encoding='utf-8'))
    writes = []
    errors = []
    delay_create = False
    pending_creates = []
    page.on('pageerror',lambda error:errors.append(str(error)))
    def serve(route):
        req = route.request
        url = urlparse(req.url)
        if url.hostname != '127.0.0.1':
            errors.append('Solicitação externa');return route.abort()
        if not url.path.startswith('/api/'):
            return route.continue_()
        if url.path=='/api/events':
            return route.fulfill(content_type='text/event-stream',body=': ok\n\n')
        if req.method=='GET':
            if url.path=='/api/channels':
                return route.fulfill(json={'channels':[{'id':'demo','state':'online','name':'Canal sintético'}],'defaultChannelId':'demo'})
            if url.path in fixture:
                return route.fulfill(json=fixture[url.path])
        if req.method=='POST':
            writes.append((url.path,req.post_data_json))
            if url.path=='/api/contact-tools':
                if delay_create:
                    pending_creates.append(route)
                    return
                return route.fulfill(json={'results':[{'id':35,'status':'criado'}]})
            if url.path=='/api/leads/35':
                if delay_create:
                    return route.fulfill(json={'ok':True})
                return route.fulfill(status=503,json={'error':'Canal de teste indisponível.'})
        errors.append(req.method+' '+url.path)
        return route.fulfill(status=404,json={'error':'Fora da simulação'})
    page.route('**/*',serve)
    page.goto(origin)
    page.locator('#open-contact-tools').click()
    dialog=page.locator('#contact-tools')
    expect(dialog.locator('[name=nome]')).to_be_focused()
    dialog.locator('[name=nome]').fill('Cliente sintético')
    dialog.locator('[name=telefone]').fill('552100000001')
    dialog.locator('#contact-message summary').press('Enter')
    dialog.locator('[name=mensagem]').fill('Mensagem sintética')
    expect(dialog.locator('[data-action=create]')).to_have_text('Salvar e enviar mensagem')
    dialog.locator('#contact-task').select_option('import')
    file=dialog.locator('input[type=file]')
    for label,content,message in [('grande.csv',b'a'*2000001,'2 MB'),
                                  ('registros.json',json.dumps([{}]*2001).encode(),'2.000 contatos')]:
        file.set_input_files({'name':label,'mimeType':'application/octet-stream','buffer':content})
        dialog.locator('[data-action=import]').click()
        expect(dialog.get_by_role('status')).to_contain_text(message)
    assert not writes
    dialog.locator('#contact-task').select_option('create')
    expect(dialog.locator('[name=mensagem]')).to_have_value('Mensagem sintética')
    dialog.get_by_role('button',name='Salvar e enviar mensagem').click()
    expect(dialog.get_by_role('status')).to_have_text('Lead salvo. Canal de teste indisponível.')
    assert writes==[('/api/contact-tools',{'rows':[{'nome':'Cliente sintético','telefone':'552100000001','email':''}]}),
                    ('/api/leads/35',{'body':'Mensagem sintética','channelId':'demo'})]
    dialog.locator('#contact-message summary').press('Enter')
    expect(dialog.locator('[data-action=create]')).to_have_text('Salvar lead')

    delay_create = True
    task = dialog.locator('#contact-task')
    name = dialog.locator('[name=nome]')
    for return_to_form in (False, True):
        name.fill('Cadastro pendente')
        if not dialog.locator('#contact-message').evaluate('el => el.open'):
            dialog.locator('#contact-message summary').press('Enter')
        with page.expect_request(lambda req: req.url.endswith('/api/contact-tools') and req.method == 'POST'):
            dialog.get_by_role('button',name='Salvar e enviar mensagem').click()
        task.select_option('import')
        file.set_input_files({'name':'proxima-lista.csv','mimeType':'text/csv','buffer':b'nome,email\nOficina,qa@example.test'})
        if return_to_form:
            task.select_option('create')
            name.fill('Novo rascunho')
        with page.expect_response(lambda response: response.url.endswith('/api/leads/35') and response.request.method == 'POST'):
            pending_creates.pop().fulfill(json={'results':[{'id':35,'status':'criado'}]})
        expect(dialog).to_be_visible()
        if not return_to_form:
            expect(task).to_have_value('import')
            assert file.evaluate('el => el.files[0].name') == 'proxima-lista.csv'
            expect(dialog.get_by_role('status')).to_be_empty()
            task.select_option('create')
        else:
            expect(name).to_have_value('Novo rascunho')
        expect(dialog.get_by_role('status')).to_contain_text('Lead salvo e mensagem enviada · Cadastro pendente')
        expect(page.locator('#conversation')).to_be_hidden()
    assert [path for path,body in writes] == ['/api/contact-tools','/api/leads/35'] * 3
    assert not errors, errors


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chromium',default=shutil.which('chromium'))
    args=parser.parse_args()
    server=subprocess.Popen(['node','tests/smoke/screens-web.mjs'],cwd=ROOT,stdout=subprocess.PIPE,text=True)
    try:
        port=int(server.stdout.readline().removeprefix('PORT='))
        with sync_playwright() as p:
            browser=p.chromium.launch(executable_path=args.chromium)
            check(browser.new_page(viewport={'width':1440,'height':900}),f'http://127.0.0.1:{port}')
            browser.close()
        print('Central de leads: limites locais, preservação do formulário e falha parcial confirmados.')
    finally:
        server.terminate();server.wait(timeout=10)
