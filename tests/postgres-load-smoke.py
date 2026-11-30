"""Mede carga sintética na prévia PostgreSQL local."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
import json
from math import ceil
from pathlib import Path
from queue import Empty, Queue
from socket import SHUT_RDWR
from statistics import median
from threading import Thread
from time import perf_counter
from urllib.parse import urlsplit
from uuid import uuid4


ROUTES = (
    "/api/board",
    "/api/quick-replies",
    "/api/quick-replies?after=50",
    "/api/workflows",
    "/api/calendar-events",
    "/api/company-profile",
)
MIXED_ROUTES = (
    "POST /api/demo/inbound",
    "POST /api/leads/:id",
    "POST /api/leads/:id (repetição)",
    "GET /api/leads/:id/metrics",
)


def identity(path):
    _, login, email, password = path.read_text(encoding="utf-8").splitlines()
    origin = urlsplit(login)
    if origin.scheme != "http" or origin.hostname != "127.0.0.1" or origin.path != "/login":
        raise ValueError("Use a prévia PostgreSQL no loopback.")
    if not email.endswith(("@example.test", ".example.test")):
        raise ValueError("Use uma conta sintética.")
    return origin, email, password


def setup_request(origin, method, path, *, cookie=None, data=None, workspace=None, expected=200):
    headers = {"Origin": f"{origin.scheme}://{origin.netloc}"}
    if cookie:
        headers["Cookie"] = cookie
    if workspace:
        headers["X-Workspace-Id"] = workspace
    if data is not None:
        headers["Content-Type"] = "application/json"
    connection = HTTPConnection(origin.hostname, origin.port, timeout=10)
    try:
        connection.request(method, path, json.dumps(data) if data is not None else None, headers)
        response = connection.getresponse()
        content = response.read(2 * 1024 * 1024 + 1)
        if response.status != expected or len(content) > 2 * 1024 * 1024:
            raise RuntimeError(f"{method} {path} retornou HTTP {response.status} ou excedeu o limite da fixture.")
        cookies = [value.split(";", 1)[0] for name, value in response.getheaders() if name.lower() == "set-cookie"]
        return (json.loads(content) if content else None), "; ".join(cookies)
    finally:
        connection.close()


def sign_in(origin, email, password):
    _, cookie = setup_request(origin, "POST", "/api/auth/login", data={"email": email, "password": password})
    if not cookie:
        raise RuntimeError("O login sintético precisa estabelecer uma sessão.")
    return cookie


class InboxStream:
    def __init__(self, origin, cookie):
        self.connection = HTTPConnection(origin.hostname, origin.port, timeout=25)
        self.connection.request("GET", "/api/events", headers={"Cookie": cookie})
        response = self.connection.getresponse()
        if response.status != 200 or response.getheader("Content-Type") != "text/event-stream":
            self.connection.close()
            raise RuntimeError("A prévia não abriu a assinatura da caixa.")
        self.socket = self.connection.sock
        self.events = Queue()
        self.thread = Thread(target=self.read, args=(response,), daemon=True)
        self.thread.start()

    def read(self, response):
        event = None
        try:
            for line in response:
                if line.startswith(b"event: "):
                    event = line.strip()[7:]
                elif line.startswith(b"data: ") and event == b"inbox":
                    self.events.put(line.strip()[6:])
                elif line in (b"\r\n", b"\n"):
                    event = None
        except OSError:
            pass
        finally:
            self.events.put(None)
            response.close()

    def expect(self, value, timeout=5):
        if self.events.get(timeout=timeout) != value:
            raise RuntimeError("A assinatura da caixa não recebeu o evento esperado.")

    def expect_quiet(self):
        try:
            self.events.get(timeout=0.65)
        except Empty:
            return
        raise RuntimeError("Uma gravação acordou a assinatura da empresa errada.")

    def close(self):
        try:
            self.socket.shutdown(SHUT_RDWR)
        except OSError:
            pass
        self.connection.close()
        self.thread.join(timeout=2)


def verify_separation(origin, main, peer, peer_id, main_events, peer_events):
    main_events.expect(b"ready")
    peer_events.expect(b"ready")
    markers = ["isolamento-" + uuid4().hex[:18] for _ in range(2)]
    for marker, cookie, own, other in ((markers[0], main, main_events, peer_events), (markers[1], peer, peer_events, main_events)):
        setup_request(origin, "POST", "/api/demo/inbound", cookie=cookie, expected=201,
                      data={"address": marker, "name": marker, "body": "Evento sintético de isolamento."})
        own.expect(b"updated")
        other.expect_quiet()
    for cookie, own, other in ((main, markers[0], markers[1]), (peer, markers[1], markers[0])):
        board, _ = setup_request(origin, "GET", "/api/board", cookie=cookie)
        check_board(board, own, other)
    setup_request(origin, "GET", "/api/board", cookie=main, workspace=peer_id, expected=409)
    return markers


def check_board(board, own, other):
    names = {lead["name"] for lead in board["leads"]}
    if own not in names or other in names:
        raise RuntimeError("Um quadro divergiu da carteira sintética da empresa.")


def worker(origin, cookie, rounds, worker_id, mixed=False, markers=None):
    connection = HTTPConnection(origin.hostname, origin.port, timeout=10)
    samples = {route: [] for route in ROUTES + (MIXED_ROUTES if mixed else ())}

    def exchange(method, route, *, data=None, command=None, sample=None):
        headers = {"Cookie": cookie}
        if data is not None:
            headers["Content-Type"] = "application/json"
            headers["Origin"] = f"{origin.scheme}://{origin.netloc}"
        if command is not None:
            headers["Idempotency-Key"] = command
        start = perf_counter()
        connection.request(method, route, body=json.dumps(data) if data is not None else None, headers=headers)
        response = connection.getresponse()
        content = response.read(2 * 1024 * 1024 + 1)
        elapsed = (perf_counter() - start) * 1000
        if len(content) > 2 * 1024 * 1024:
            raise RuntimeError(f"A resposta de {sample or route} ultrapassou o limite da fixture.")
        samples[sample or route].append((response.status, elapsed, len(content)))
        return response.status, content

    try:
        contact = "carga-" + uuid4().hex[:18]
        for iteration in range(rounds):
            if mixed:
                inbound, created = exchange("POST", "/api/demo/inbound", sample=MIXED_ROUTES[0],
                                            data={"address": contact, "name": "Conversa sintética de carga",
                                                  "body": f"Entrada sintética {iteration+1}."})
                if inbound != 201:
                    raise RuntimeError(f"O recebimento sintético retornou HTTP {inbound}.")
                path = "/api/leads/" + str(int(json.loads(created)["id"]))
                request = {"body": f"Resposta sintética {iteration+1}."}
                command = str(uuid4())
                sent, receipt = exchange("POST", path, data=request, command=command, sample=MIXED_ROUTES[1])
                retried, repeated = exchange("POST", path, data=request, command=command, sample=MIXED_ROUTES[2])
                if sent != 201 or retried != 201 or receipt != repeated:
                    raise RuntimeError("O recibo sintético de envio divergiu na repetição.")
                read, timing = exchange("GET", path + "/metrics", sample=MIXED_ROUTES[3])
                if read != 200 or json.loads(timing)["responseSamples"] != iteration + 1:
                    raise RuntimeError("O indicador divergiu das respostas sintéticas confirmadas.")
            for offset in range(len(ROUTES)):
                route = ROUTES[(offset + worker_id + iteration) % len(ROUTES)]
                status, content = exchange("GET", route)
                if route == "/api/board" and markers and status == 200:
                    check_board(json.loads(content), *markers)
    finally:
        connection.close()
    return samples


def summarize(workers):
    routes = {}
    for route in workers[0]:
        samples = [sample for result in workers for sample in result[route]]
        latencies = sorted(latency for _, latency, _ in samples)
        routes[route] = {
            "requests": len(samples),
            "errors": sum(status != (201 if route.startswith("POST ") else 200) for status, _, _ in samples),
            "median_ms": round(median(latencies), 2),
            "p95_ms": round(latencies[ceil(0.95 * len(latencies)) - 1], 2),
            "max_bytes": max(size for _, _, size in samples),
        }
    return routes


def run_load(origin, groups, mixed):
    start = perf_counter()
    with ThreadPoolExecutor(max_workers=sum(size for _, size, _, _ in groups.values())) as executor:
        futures = {name: [executor.submit(worker, origin, cookie, rounds, index, mixed, markers) for index in range(size)]
                   for name, (cookie, size, rounds, markers) in groups.items()}
        reports = {name: {"workers": len(items), "routes": summarize([item.result() for item in items])}
                   for name, items in futures.items()}
    return reports, round(perf_counter() - start, 3)


def asymmetric_load(origin, email, password, primary, args):
    setup_request(origin, "GET", "/health/postgres", expected=204)
    created, _ = setup_request(origin, "POST", "/api/accounts", cookie=primary, expected=201,
                               data={"name": "Empresa sintética de carga " + uuid4().hex[:8]})
    peer_id = created["workspace"]["id"]
    extra = sign_in(origin, email, password)
    switched, peer = setup_request(origin, "POST", "/api/accounts/switch", cookie=extra, data={"workspaceId": peer_id})
    if switched["user"]["workspaceId"] != peer_id or not peer:
        raise RuntimeError("Não foi possível selecionar a segunda empresa sintética.")
    streams = []
    try:
        streams.append(InboxStream(origin, primary))
        streams.append(InboxStream(origin, peer))
        own, other = verify_separation(origin, primary, peer, peer_id, *streams)
        groups = {"principal": (primary, args.workers, args.rounds, (own, other)),
                  "secundaria": (peer, args.peer_workers, args.peer_rounds, (other, own))}
        reports, seconds = run_load(origin, groups, True)
        for stream in streams:
            stream.expect(b"updated")
        return {"workspaces": reports, "duration_seconds": seconds, "stream_isolation": True}
    finally:
        for stream in streams:
            stream.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--login-file", required=True, type=Path)
    parser.add_argument("--workers", type=int, default=6, choices=range(1, 13))
    parser.add_argument("--rounds", type=int, default=8, choices=range(1, 31))
    parser.add_argument("--mixed", action="store_true", help="inclui recebimentos e envios sintéticos com idempotência")
    parser.add_argument("--peer-workers", type=int, choices=range(1, 5), help="cria uma segunda empresa na prévia descartável")
    parser.add_argument("--peer-rounds", type=int, default=3, choices=range(1, 11))
    args = parser.parse_args()
    origin, email, password = identity(args.login_file)
    if args.mixed and email != "demonstracao@crm.example.test":
        raise ValueError("A carga mista exige o acesso sintético do Compose PostgreSQL.")
    if args.peer_workers and (not args.mixed or origin.port == 4211):
        parser.error("Use --mixed e uma porta de prévia descartável com --peer-workers.")
    cookie = sign_in(origin, email, password)
    if args.peer_workers:
        report = asymmetric_load(origin, email, password, cookie, args)
        groups = report["workspaces"].values()
    else:
        worker(origin, cookie, 1, 0)
        reports, seconds = run_load(origin, {"principal": (cookie, args.workers, args.rounds, None)}, args.mixed)
        report = {**reports["principal"], "duration_seconds": seconds}
        groups = [report]
    print(json.dumps(report, indent=2))
    if any(route["errors"] for group in groups for route in group["routes"].values()):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
