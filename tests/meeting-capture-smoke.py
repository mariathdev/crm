#!/usr/bin/env python3
"""Exercise meeting capture with simulated browser media and HTTP responses.

Run from the project root:
  python tests/meeting-capture-smoke.py --screenshots /tmp/follow-meeting-capture-qa

Requires Python Playwright and Chromium. Every media stream, AudioContext and
provider response is a fixture. No microphone, screen, meeting, AI provider or
external network endpoint is accessed. Uploaded WAV files contain generated PCM
samples only. The temporary loopback HTTP server is stopped on exit.
"""
import argparse
import base64
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import struct
import threading
import uuid

from playwright.sync_api import sync_playwright, expect


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--screenshots', type=Path)
parser.add_argument('--chromium', default='/usr/bin/chromium')
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
if args.screenshots:
    args.screenshots.mkdir(parents=True, exist_ok=True)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *values, **kwargs):
        super().__init__(*values, directory=str(root), **kwargs)

    def log_message(self, *values):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
origin = f'http://127.0.0.1:{server.server_port}'
checks = []
errors = []
records = []
scenario = {}
current_case = ''


def check(label, condition=True):
    if not condition:
        raise AssertionError(label)
    checks.append(label)
    print(f'{len(checks):02}. {label}', flush=True)


def matching(suffix):
    return [item for item in records if item['case'] == current_case and item['path'].endswith(suffix)]


def wav_info(payload):
    value = base64.b64decode(payload['data'], validate=True)
    assert value[:4] == b'RIFF' and value[8:12] == b'WAVE'
    assert value[12:16] == b'fmt ' and value[36:40] == b'data'
    assert struct.unpack_from('<I', value, 4)[0] == len(value) - 8
    assert struct.unpack_from('<I', value, 40)[0] == len(value) - 44
    assert struct.unpack_from('<H', value, 20)[0] == 1
    assert struct.unpack_from('<H', value, 22)[0] == 1
    assert struct.unpack_from('<I', value, 24)[0] == 16000
    assert struct.unpack_from('<H', value, 34)[0] == 16
    return value


fake_browser = r"""
window.fake = {
  config:{display:'ok',mic:'ok',hangClose:false},
  displayCalls:[],micCalls:[],streams:[],contexts:[],processors:[],opens:[],updates:[],
  beforeUnload:new Set(),offset:0,
  set(config){Object.assign(this.config,config)},
  tracks(){return this.streams.flatMap(stream=>stream.getTracks())},
  stopped(){return this.tracks().every(track=>track.stopped)},
  emit(seconds){
    let remaining=Math.round(seconds*48000);
    while(remaining>0){
      const length=Math.min(4096,remaining),values=new Float32Array(length);
      for(let index=0;index<length;index++)values[index]=Math.sin(index/25)*0.1;
      this.offset+=length/48;
      for(const processor of this.processors)if(!processor.disconnected)processor.onaudioprocess?.({inputBuffer:{getChannelData:()=>values}});
      remaining-=length;
    }
  }
};
const realNow=Date.now.bind(Date);Date.now=()=>realNow()+fake.offset;
const realAdd=window.addEventListener.bind(window),realRemove=window.removeEventListener.bind(window);
window.addEventListener=(name,handler,...rest)=>{if(name==='beforeunload')fake.beforeUnload.add(handler);return realAdd(name,handler,...rest)};
window.removeEventListener=(name,handler,...rest)=>{if(name==='beforeunload')fake.beforeUnload.delete(handler);return realRemove(name,handler,...rest)};
class FixtureTrack extends EventTarget{
  constructor(kind){super();this.kind=kind;this.stopped=false;this.readyState='live';}
  stop(){if(this.stopped)return;this.stopped=true;this.readyState='ended';this.dispatchEvent(new Event('ended'));}
}
class FixtureStream{
  constructor(tracks=[]){this.tracks=tracks;}
  getTracks(){return this.tracks;}
  getAudioTracks(){return this.tracks.filter(track=>track.kind==='audio');}
}
class FixtureNode{
  constructor(){this.disconnected=false;this.connections=[];this.gain={value:1};}
  connect(target){this.connections.push(target);return target;}
  disconnect(){this.disconnected=true;}
}
class FixtureAudioContext{
  constructor(){this.sampleRate=48000;this.destination=new FixtureNode();this.sources=[];fake.contexts.push(this);}
  resume(){this.resumed=true;return Promise.resolve();}
  createGain(){this.mixer=new FixtureNode();return this.mixer;}
  createMediaStreamSource(stream){const source=new FixtureNode();source.stream=stream;this.sources.push(source);return source;}
  createScriptProcessor(){const processor=new FixtureNode();fake.processors.push(processor);return processor;}
  close(){this.closeCalled=true;if(fake.config.hangClose)return new Promise(resolve=>{fake.releaseClose=()=>{this.closed=true;resolve()}});this.closed=true;return Promise.resolve();}
}
function displayStream(){const tracks=[new FixtureTrack('video')];if(fake.config.display!=='noaudio')tracks.push(new FixtureTrack('audio'));const stream=new FixtureStream(tracks);fake.streams.push(stream);return stream;}
Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
  async getDisplayMedia(options){fake.displayCalls.push(options);if(fake.config.display==='denied')throw new DOMException('fixture denial','NotAllowedError');if(fake.config.display==='pending')return new Promise(resolve=>{fake.releaseDisplay=()=>resolve(displayStream())});return displayStream();},
  async getUserMedia(options){fake.micCalls.push(options);if(fake.config.mic==='denied')throw new DOMException('fixture mic denial','NotAllowedError');const stream=new FixtureStream([new FixtureTrack('audio')]);fake.streams.push(stream);return stream;}
}});
window.AudioContext=FixtureAudioContext;window.MediaStream=FixtureStream;
window.open=(...values)=>{fake.opens.push(values);return null};
window.permissions=['meetings.transcribe'];
window.crmAccess={can:permission=>permissions.includes(permission)};
document.addEventListener('crm:meeting-updated',event=>fake.updates.push(event.detail));
"""

meeting = {'id': '11111111-1111-4111-8111-111111111111', 'leadId': 7,
           'title': 'Reunião de demonstração · B2B',
           'meetingUrl': 'https://meeting.example.test/sala'}


def route_api(route):
    request = route.request
    path = re.sub(r'^https?://[^/]+', '', request.url).split('?')[0]
    body = request.post_data_json if request.post_data else None
    record = {'case': current_case, 'path': path, 'method': request.method, 'body': body}
    records.append(record)

    def reply(value, status=200):
        route.fulfill(status=status, content_type='application/json', body=json.dumps(value))

    if path == '/api/meeting-settings':
        if scenario.get('settingsError'):
            return reply({'error': 'Configuração indisponível.'}, 503)
        return reply({'transcription': {'configured': scenario.get('configured', True),
                      'defaultProvider': 'openai', 'providers': [
                          {'id': 'openai', 'name': 'OpenAI'}, {'id': 'gemini', 'name': 'Gemini'}]}})
    if path.endswith('/sessions'):
        return reply({'transcript': {'id': str(uuid.uuid4()), 'eventId': meeting['id'], 'leadId': 7}}, 201)
    if path.endswith('/transcribe'):
        if body['sequence'] in scenario.get('failSequences', []) and not body.get('retry'):
            return reply({'error': 'Trecho sem confirmação. Revise antes de tentar novamente.'}, 502)
        return reply({'transcript': {'id': body['sessionId'], 'text': 'Texto de demonstração do trecho ' + str(body['sequence'] + 1)}})
    if path.endswith('/finish'):
        if len(matching('/finish')) <= scenario.get('finishFailures', 0):
            return reply({'error': 'A finalização não foi confirmada. Tente finalizar novamente.'}, 503)
        return reply({'transcript': {'id': path.split('/')[-2], 'status': body['status']}})
    return reply({'error': 'Unexpected fixture route: ' + path}, 404)


try:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium, headless=True, args=['--no-sandbox'])
        context = browser.new_context(viewport={'width': 1250, 'height': 950})
        context.route('**/api/**', route_api)
        page = None

        def fresh(name, api_config=None, media_config=None):
            global page, scenario, current_case
            if page:
                page.close()
            current_case, scenario = name, api_config or {}
            page = context.new_page()
            page.on('pageerror', lambda error: errors.append(str(error)))
            html = '''<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
              <link rel="stylesheet" href="/public/style.css"><link rel="stylesheet" href="/public/meeting-capture.css">
              <style>body{display:block}main{padding:25px}</style></head><body><main><h1>Reuniões</h1>
              <p>Ambiente de teste com áudio e provedores simulados.</p></main><script>''' + fake_browser + '''</script>
              <script type="module">import * as capture from '/public/meeting-capture.js';window.capture=capture;window.fixtureReady=true;</script></body></html>'''
            page.route(origin + '/', lambda route: route.fulfill(status=200, content_type='text/html', body=html))
            page.goto(origin + '/')
            page.wait_for_function('window.fixtureReady===true')
            if media_config:
                page.evaluate('config=>fake.set(config)', media_config)
            return page

        def prepare():
            page.evaluate('event=>window.startMeetingCapture({event})', meeting)
            expect(page.locator('.meeting-capture-setup')).to_be_visible()

        def start():
            prepare()
            page.get_by_role('button', name='Ativar transcrição', exact=True).click()
            expect(page.locator('#meeting-recording-panel')).to_be_visible()

        fresh('wav encoder')
        encoded = page.evaluate('''()=>Array.from(capture.encodeMeetingWav([new Float32Array(48000).fill(.25)],48000))''')
        payload = {'data': base64.b64encode(bytes(encoded)).decode()}
        wav = wav_info(payload)
        check('WAV encoder produces an independent mono16kHz PCM file', len(wav) == 32044)

        fresh('provider missing', {'configured': False})
        prepare()
        expect(page.get_by_role('button', name='Ativar transcrição', exact=True)).to_be_disabled()
        expect(page.locator('.mc-feedback')).to_contain_text('Configure OpenAI ou Gemini')
        check('Capture requires a configured transcription provider', not matching('/sessions') and not matching('/transcribe'))

        fresh('settings unavailable', {'settingsError': True})
        prepare()
        expect(page.get_by_role('button', name='Ativar transcrição', exact=True)).to_be_disabled()
        expect(page.locator('.mc-feedback')).to_contain_text('indisponível')
        check('A settings failure never enables capture blindly', not page.evaluate('fake.displayCalls.length'))

        fresh('display audio missing', media_config={'display': 'noaudio'})
        prepare()
        page.get_by_role('button', name='Ativar transcrição', exact=True).click()
        expect(page.locator('.mc-feedback')).to_contain_text('Nenhum áudio')
        check('Sharing a tab without audio stops all tracks and creates no session', page.evaluate('fake.stopped()') and not matching('/sessions') and not matching('/transcribe'))

        fresh('display permission denied', media_config={'display': 'denied'})
        prepare()
        page.get_by_role('button', name='Ativar transcrição', exact=True).click()
        expect(page.locator('.mc-feedback')).to_contain_text('não foi autorizada')
        check('Denied display permission sends no audio or session data', not matching('/sessions') and not matching('/transcribe'))

        fresh('microphone denied', media_config={'mic': 'denied'})
        prepare()
        page.get_by_role('button', name='Ativar transcrição', exact=True).click()
        expect(page.locator('.mc-feedback')).to_contain_text('não foi autorizada')
        check('Denied microphone permission also stops the already shared tab', page.evaluate('fake.stopped()') and not matching('/sessions'))

        fresh('cancel pending display', media_config={'display': 'pending'})
        prepare()
        page.get_by_role('button', name='Ativar transcrição', exact=True).click()
        page.get_by_role('button', name='Fechar preparação', exact=True).click()
        page.evaluate('fake.releaseDisplay()')
        page.wait_for_function('fake.stopped()')
        check('Cancelling pending display permission never requests microphone or uploads', page.evaluate('fake.micCalls.length===0') and not matching('/sessions'))

        fresh('complete recording')
        prepare()
        page.get_by_role('button', name='Abrir reunião', exact=True).click()
        check('Meeting link opens safely without navigating the CRM', page.evaluate("fake.opens[0][0]==='https://meeting.example.test/sala'&&fake.opens[0][2]==='noopener,noreferrer'"))
        page.get_by_role('button', name='Ativar transcrição', exact=True).click()
        expect(page.locator('#meeting-recording-panel')).to_be_visible()
        check('Tab and microphone are mixed into one local audio context', page.evaluate('fake.contexts[0].sources.length===2'))
        check('No audio is uploaded merely by starting capture', len(matching('/sessions')) == 1 and not matching('/transcribe'))
        page.evaluate('fake.emit(30)')
        expect(page.locator('.mc-recorder-body')).to_contain_text('1 trechos arquivados')
        chunk = matching('/transcribe')[0]['body']
        check('Thirty seconds creates one valid standalone WAV chunk', len(wav_info(chunk)) == 960044 and chunk['sequence'] == 0 and chunk['mime'] == 'audio/wav')
        check('Chunk upload contains audio only, never video', chunk['name'].endswith('.wav') and not any(key in chunk for key in ['video', 'videoData', 'frames']))
        check('Archived chunk notifies the same meeting and lead', page.evaluate('fake.updates.some(value=>value.leadId===7&&value.eventId===' + json.dumps(meeting['id']) + ')'))
        page.evaluate('fake.emit(5)')
        page.get_by_role('button', name='Finalizar transcrição', exact=True).click()
        expect(page.locator('.mc-recorder-body')).to_contain_text('2 trechos arquivados')
        page.wait_for_function('fake.beforeUnload.size===0')
        chunks = matching('/transcribe')
        check('Finalization uploads the remaining audio as another independent WAV', [item['body']['sequence'] for item in chunks] == [0, 1] and len(wav_info(chunks[1]['body'])) == 160044)
        check('Session finishes only after successful chunks and releases all media', matching('/finish')[-1]['body']['status'] == 'complete' and page.evaluate('fake.stopped()&&fake.contexts[0].closed'))
        check('Successful completion removes the unsaved-recording navigation guard', page.evaluate('fake.beforeUnload.size===0'))
        if args.screenshots:
            page.screenshot(path=str(args.screenshots / 'recorder-desktop.png'))
        page.locator('#meeting-recording-panel').get_by_role('button', name='Fechar', exact=True).click()
        expect(page.locator('#meeting-recording-panel')).to_have_count(0)

        fresh('finalization explicit retry', {'finishFailures': 1})
        start()
        page.evaluate('fake.emit(3)')
        page.get_by_role('button', name='Finalizar transcrição', exact=True).click()
        expect(page.get_by_role('button', name='Tentar finalizar novamente', exact=True)).to_be_visible()
        expect(page.locator('.mc-transcript-preview')).to_contain_text('finalização não foi confirmada')
        check('Finalization failure offers an explicit retry without repeating audio', len(matching('/finish')) == 1 and len(matching('/transcribe')) == 1)
        uploaded = matching('/transcribe')[0]['body']['data']
        page.evaluate("""()=>{const retry=[...document.querySelectorAll('#meeting-recording-panel button')].find(button=>button.textContent==='Tentar finalizar novamente');retry.click();retry.click();}""")
        page.wait_for_function('fake.beforeUnload.size===0')
        expect(page.get_by_role('button', name='Tentar finalizar novamente', exact=True)).to_be_hidden()
        check('Finalization retry sends only finish metadata and no duplicate provider upload', len(matching('/transcribe')) == 1 and matching('/transcribe')[0]['body']['data'] == uploaded)
        check('Concurrent finalization clicks create only one retry request', len(matching('/finish')) == 2 and matching('/finish')[-1]['body']['status'] == 'complete')

        fresh('failed chunk explicit retry', {'failSequences': [0]})
        start()
        page.evaluate('fake.emit(30)')
        expect(page.locator('.mc-failed-row')).to_have_count(1)
        page.get_by_role('button', name='Finalizar transcrição', exact=True).click()
        expect(page.locator('.mc-recorder-body')).to_contain_text('Revise ou baixe')
        check('Failed chunks are not retried or marked complete automatically', len(matching('/transcribe')) == 1 and not matching('/finish'))
        original = matching('/transcribe')[0]['body']['data']
        page.locator('.mc-failed-row').get_by_role('button', name='Tentar novamente', exact=True).click()
        expect(page.locator('.mc-failed-row')).to_have_count(0)
        page.wait_for_function('fake.beforeUnload.size===0')
        retry = matching('/transcribe')[1]['body']
        check('Explicit retry resends the same WAV and sequence with retry:true', retry['retry'] is True and retry['sequence'] == 0 and retry['data'] == original)
        check('Retry success allows final completion exactly afterward', matching('/finish')[-1]['body']['status'] == 'complete')

        fresh('failed chunk discard', {'failSequences': [0]})
        start()
        page.evaluate('fake.emit(30)')
        expect(page.locator('.mc-failed-row')).to_have_count(1)
        page.get_by_role('button', name='Finalizar transcrição', exact=True).click()
        expect(page.locator('.mc-recorder-body')).to_contain_text('Revise ou baixe')
        page.evaluate('event=>window.startMeetingCapture({event})', {**meeting, 'id': '22222222-2222-4222-8222-222222222222'})
        check('Unresolved failed audio prevents a second recorder and duplicate panel', page.locator('#meeting-recording-panel').count() == 1 and not page.locator('.meeting-capture-setup').count() and len(matching('/sessions')) == 1)
        page.once('dialog', lambda dialog: dialog.dismiss())
        page.locator('#meeting-recording-panel').get_by_role('button', name='Fechar', exact=True).click()
        expect(page.locator('#meeting-recording-panel')).to_be_visible()
        check('Dismissing discard confirmation preserves failed audio for review', page.locator('.mc-failed-row').count() == 1)
        page.once('dialog', lambda dialog: dialog.accept())
        page.locator('#meeting-recording-panel').get_by_role('button', name='Fechar', exact=True).click()
        expect(page.locator('#meeting-recording-panel')).to_have_count(0)
        page.wait_for_function('fake.beforeUnload.size===0')
        check('Explicit discard marks the session failed and clears navigation guard', matching('/finish')[-1]['body']['status'] == 'failed')

        fresh('permission revocation', media_config={'hangClose': True})
        start()
        page.evaluate('fake.emit(2)')
        page.evaluate("permissions=[];document.dispatchEvent(new CustomEvent('crm:permissions-changed',{detail:{user:{permissions:[]}}}))")
        expect(page.locator('#meeting-recording-panel')).to_have_count(0)
        check('Revocation stops all media immediately even while AudioContext.close waits', page.evaluate('fake.stopped()&&fake.contexts[0].closeCalled'))
        check('Revocation discards unsent private audio without a new upload', not matching('/transcribe') and page.evaluate('fake.beforeUnload.size===0'))
        page.evaluate('fake.releaseClose()')
        check('Revocation removes the private recorder panel', page.locator('.meeting-recorder').count() == 0)

        fresh('role denied')
        result = page.evaluate('''async event=>{permissions=[];try{await startMeetingCapture({event});return '';}catch(error){return error.message;}}''', meeting)
        check('An unprivileged user cannot open capture setup', 'não permite' in result and not page.locator('.meeting-capture-setup').count())

        fresh('mobile setup')
        page.set_viewport_size({'width': 390, 'height': 900})
        prepare()
        check('Capture preparation fits a 390px mobile viewport', page.evaluate('document.documentElement.scrollWidth<=innerWidth'))
        if args.screenshots:
            page.screenshot(path=str(args.screenshots / 'setup-mobile.png'))
        page.get_by_role('button', name='Ativar transcrição', exact=True).click()
        expect(page.locator('#meeting-recording-panel')).to_be_visible()
        check('Floating recorder fits a 390px mobile viewport', page.evaluate('document.documentElement.scrollWidth<=innerWidth'))
        page.evaluate('fake.emit(1)')
        page.get_by_role('button', name='Finalizar transcrição', exact=True).click()
        page.wait_for_function('fake.beforeUnload.size===0')
        if args.screenshots:
            page.screenshot(path=str(args.screenshots / 'recorder-mobile.png'))
        check('No unhandled browser JavaScript errors occurred', not errors)
        browser.close()
finally:
    server.shutdown()

print(json.dumps({'passed': len(checks), 'pageErrors': errors, 'liveMedia': False, 'liveExternalCalls': False}))
