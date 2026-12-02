# /// script
# requires-python = ">=3.10"
# dependencies = ["markdown-it-py==4.0.0"]
# ///
"""Visualizador de planejamento. Na pasta do CRM, execute `uv run ops/acompanhar.py`.

Abra http://127.0.0.1:4182/ no navegador. Ctrl+C encerra o processo.
Para reiniciar, execute o mesmo comando. O uv mantém o leitor Markdown em um
ambiente próprio e reutiliza a dependência no cache após a primeira execução.
"""

import hashlib
import json
import posixpath
import re
from datetime import datetime
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

from markdown_it import MarkdownIt


ROOT = Path(__file__).resolve().parents[1]
HOST, PORT = "127.0.0.1", 4182

# Paths are explicit so links in a document cannot widen what the reader serves.
GROUPS = {
    "Acompanhamento": [
        ("/", "Estado atual", ".planning/STATE.md"),
        ("/roteiro", "Roteiro de fases", ".planning/ROADMAP.md"),
        ("/diario", "Diário de progresso", ".planning/progress.txt"),
        ("/backlog", "Backlog Ralph", ".planning/prd.json"),
    ],
    "Projeto": [
        ("/produto", "Visão do produto", ".planning/PROJECT.md"),
        ("/requisitos", "Requisitos e aceite", ".planning/REQUIREMENTS.md"),
        ("/arquitetura", "Arquitetura", ".planning/ARCHITECTURE.md"),
        ("/seguranca", "Segurança", ".planning/SECURITY.md"),
        ("/primeiro-plano", "Plano da fase 1", ".planning/phases/01-baseline/01-01-PLAN.md"),
        ("/regras", "Regras de execução", "AGENTS.md"),
    ],
    "Documentos de origem": [
        ("/repasse.pdf", "PRD da versão 1.8.1", "docs/prd.pdf"),
        ("/marca.pdf", "Manual da marca", "docs/manual-marca.pdf"),
    ],
}
DOCUMENTS = {url: (label, path) for group in GROUPS.values() for url, label, path in group}
DOCUMENT_URLS = {path: url for url, (_, path) in DOCUMENTS.items()}
ASSETS = {
    "/leitor.css": ("ops/acompanhar.css", "text/css; charset=utf-8"),
    "/marca/assinatura.svg": ("web/brand/crm-logo-dark.svg", "image/svg+xml"),
    "/marca/icone.svg": ("web/brand/crm-mark.svg", "image/svg+xml"),
    "/marca/regular.woff": ("web/brand/noto-sans-regular.woff", "font/woff"),
    "/marca/negrito.woff": ("web/brand/noto-sans-bold.woff", "font/woff"),
}
WATCH = b"""const revision = document.documentElement.dataset.revision;
setInterval(async () => {
  if (document.hidden) return;
  try {
    const response = await fetch(location.pathname, {method: 'HEAD', cache: 'no-store'});
    if (response.ok && response.headers.get('ETag') !== '"' + revision + '"') location.reload();
  } catch {
    // Retry after a temporary interruption.
  }
}, 10000);
"""


def read_allowed(relative):
    path = ROOT / relative
    if path.resolve() != path:
        raise FileNotFoundError(relative)
    return path.read_bytes(), path.stat().st_mtime


def document_link(href, source):
    target = urlsplit(href)
    if target.scheme in ("http", "https") and target.netloc:
        return href
    if target.scheme or target.netloc:
        return None
    if not target.path:
        return f"#{target.fragment}" if target.fragment else None
    relative = posixpath.normpath(posixpath.join(posixpath.dirname(source), unquote(target.path)))
    route = DOCUMENT_URLS.get(relative)
    if route and target.fragment:
        route += "#" + target.fragment
    return route


def readable_plan(source, relative):
    # Only the structural tags in the native GSD plan have presentation semantics.
    headings = {
        "objective": "## Objetivo", "context": "## Documentos de contexto", "tasks": "## Tarefas",
        "task": "", "name": "### ", "files": "**Arquivos**", "action": "**Ação**",
        "verify": "**Como verificar**", "done": "**Condição de conclusão**",
        "verification": "## Verificação da fase", "success_criteria": "## Critérios de conclusão",
        "output": "## Registro da execução",
    }

    def tag(match):
        name = match.group("name")
        if name not in headings:
            return match.group()
        if match.group("close"):
            return "\n\n"
        return "\n\n" + headings[name] + ("" if name == "name" else "\n\n")

    def reference(match):
        path = match.group(1).strip()
        if path not in DOCUMENT_URLS:
            return f"- `{path}`"
        target = posixpath.relpath(path, posixpath.dirname(relative))
        return f"- [{path}]({target})"

    source = re.sub(r"<(?P<close>/)?(?P<name>[a-z_]+)(?:\s+[^<>\n]*)?>", tag, source)
    return re.sub(r"^@([^\n]+)$", reference, source, flags=re.M)


def render_markdown(source, relative, title):
    parser = MarkdownIt("commonmark", {"html": False, "breaks": relative == ".planning/progress.txt"})
    parser.enable(["table", "strikethrough"]).disable("image")
    metadata = re.match(r"\A---\r?\n(.*?)\r?\n---(?:\r?\n|$)", source, flags=re.S)
    if metadata:
        source = source[metadata.end():]
    if relative.endswith("-PLAN.md"):
        source = readable_plan(source, relative)
    tokens = parser.parse(source)
    used_ids = set()
    for index, token in enumerate(tokens):
        if token.type == "heading_open":
            heading = tokens[index + 1].content.lower()
            base = re.sub(r"[^\w -]", "", heading).strip().replace(" ", "-")
            anchor = base
            suffix = 0
            while anchor in used_ids:
                suffix += 1
                anchor = f"{base}-{suffix}"
            token.attrSet("id", anchor)
            used_ids.add(anchor)
        link_tag = "a"
        for child in token.children or []:
            if child.type == "link_open":
                original = child.attrGet("href") or ""
                href = document_link(original, relative)
                link_tag = "a" if href else "span"
                child.tag = link_tag
                child.attrs = {"href": href} if href else {"class": "source-ref", "title": original}
                if href and href.startswith(("http://", "https://")):
                    child.attrs.update({"rel": "noreferrer noopener", "target": "_blank"})
            elif child.type == "link_close":
                child.tag = link_tag
    body = parser.renderer.render(tokens, parser.options, {})
    body = body.replace("<table>", '<div class="table-scroll" tabindex="0" aria-label="Tabela"><table>')
    body = body.replace("</table>", "</table></div>")
    if not any(token.type == "heading_open" and token.tag == "h1" for token in tokens):
        body = f"<h1>{escape(title)}</h1>" + body
    if metadata:
        properties = metadata.group(1)
        if relative == ".planning/STATE.md":
            numbers = dict(re.findall(r"^\s+(\w+):\s*(\d+)\s*$", properties, flags=re.M))
            totals = []
            for name, key in [("Fases concluídas", "phases"), ("Planos concluídos", "plans")]:
                if f"completed_{key}" in numbers and f"total_{key}" in numbers:
                    totals.append(f'<div><dt>{name}</dt><dd>{numbers["completed_" + key]} / {numbers["total_" + key]}</dd></div>')
            if totals:
                body = body.replace("</h1>", '</h1><dl class="totals">' + "".join(totals) + "</dl>", 1)
        body += '<details class="metadata"><summary>Metadados do GSD</summary><pre>' + escape(properties) + '</pre></details>'
    return body


def render_backlog(source):
    stories = json.loads(source)["userStories"]
    complete = sum(story.get("passes") is True for story in stories)
    parts = [f"<h1>Backlog Ralph</h1><p>{complete} de {len(stories)} histórias aprovadas.</p>"]
    for story in stories:
        identifier = escape(str(story.get("id", "")))
        title = escape(str(story.get("title", "")))
        status = "Aprovada" if story.get("passes") is True else "Pendente"
        parts.append(f'<details class="story"><summary><span><small>{identifier}</small> {title}</span>'
                     f'<strong class="story-state">{status}</strong></summary>')
        if story.get("description"):
            parts.append(f"<p>{escape(str(story['description']))}</p>")
        criteria = story.get("acceptanceCriteria", [])
        if criteria:
            parts.append("<h3>Critérios de aceite</h3><ul>")
            parts.extend(f"<li>{escape(str(item))}</li>" for item in criteria)
            parts.append("</ul>")
        if story.get("notes"):
            parts.append(f"<p>{escape(str(story['notes']))}</p>")
        parts.append("</details>")
    return "".join(parts)


def navigation(active):
    groups = []
    for title, entries in GROUPS.items():
        links = []
        for url, label, _ in entries:
            selected = ' aria-current="page"' if url == active else ""
            extra = ' target="_blank" rel="noopener"' if url.endswith(".pdf") else ""
            links.append(f'<a href="{url}"{selected}{extra}>{label}</a>')
        groups.append(f'<section><h2>{title}</h2>{"".join(links)}</section>')
    return '<nav aria-label="Documentos de planejamento">' + "".join(groups) + "</nav>"


def page(active, title, body, modified, revision):
    menu = navigation(active)
    timestamp = ""
    if modified is not None:
        local = datetime.fromtimestamp(modified).astimezone()
        timestamp = f'<time datetime="{local.isoformat()}">Atualizado em {local:%d/%m/%Y às %H:%M}</time>'
    quick = ('<div class="quick"><a href="/roteiro">Abrir roteiro de fases <span aria-hidden="true">→</span></a>'
             ' <a href="/diario">Ver diário de progresso</a></div>') if active == "/" else ""
    return f'''<!doctype html><html lang="pt-BR" data-revision="{revision}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{title} · Planejamento do CRM</title>
<link rel="icon" href="/marca/icone.svg"><link rel="stylesheet" href="/leitor.css"><script defer src="/atualizar.js"></script>
</head><body><a class="skip" href="#conteudo">Ir para o conteúdo</a><aside>
<a class="brand" href="/" aria-label="Follow Leadz CRM, estado atual"><picture>
<source media="(max-width: 760px)" srcset="/marca/icone.svg"><img src="/marca/assinatura.svg" alt="Follow Leadz CRM" width="220" height="50"></picture></a>
<div class="desktop-menu">{menu}</div><details class="mobile-menu"><summary>Documentos</summary>{menu}</details></aside>
<main id="conteudo"><header><strong>Planejamento</strong>{timestamp}</header>{quick}<article>{body}</article></main></body></html>'''.encode()


class Reader(BaseHTTPRequestHandler):
    def do_GET(self):
        self.respond(include_body=True)

    def do_HEAD(self):
        self.respond(include_body=False)

    def respond(self, include_body):
        if self.headers.get("Host") not in {f"{HOST}:{PORT}", f"localhost:{PORT}"}:
            self.send_error(421)
            return
        route = urlsplit(self.path).path
        etag = None
        try:
            if route in ASSETS:
                relative, mime = ASSETS[route]
                data, _ = read_allowed(relative)
            elif route == "/atualizar.js":
                data, mime = WATCH, "text/javascript; charset=utf-8"
            elif route in DOCUMENTS:
                label, relative = DOCUMENTS[route]
                if route.endswith(".pdf"):
                    data, _ = read_allowed(relative)
                    mime = "application/pdf"
                else:
                    try:
                        source, modified = read_allowed(relative)
                    except FileNotFoundError:
                        source, modified = b"", None
                    etag = hashlib.sha256(source).hexdigest()
                    body = ""
                    if include_body:
                        if modified is None:
                            body = f"<h1>{label}</h1><p>Aguardando a gravação de <code>{relative}</code>.</p>"
                        else:
                            text = source.decode("utf-8-sig")
                            body = render_backlog(text) if route == "/backlog" else render_markdown(text, relative, label)
                    data = page(route, label, body, modified, etag)
                    mime = "text/html; charset=utf-8"
            else:
                self.send_error(404)
                return
        except (UnicodeError, KeyError, ValueError):
            self.send_error(503, "Documento em atualizacao")
            return
        except OSError:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", mime)
        # Document HEAD requests are change checks and skip Markdown rendering.
        if include_body or not etag:
            self.send_header("Content-Length", str(len(data)))
        if etag:
            self.send_header("ETag", f'"{etag}"')
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; "
                         "font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'")
        self.end_headers()
        if include_body:
            self.wfile.write(data)

    def log_request(self, code="-", size="-"):
        # Routine refreshes run throughout a planning session.
        if isinstance(code, int) and code >= 500:
            super().log_request(code, size)


if __name__ == "__main__":
    with ThreadingHTTPServer((HOST, PORT), Reader) as server:
        print(f"Planejamento do CRM em http://{HOST}:{PORT}/. Ctrl+C encerra o visualizador.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
