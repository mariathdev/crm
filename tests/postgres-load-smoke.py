"""Mede uma carga sintética de leitura na prévia PostgreSQL local."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
import json
from math import ceil
from pathlib import Path
from statistics import median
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


def sign_in(connection, origin, email, password):
    connection.request("POST", "/api/auth/login", json.dumps({"email": email, "password": password}),
                       {"Content-Type": "application/json", "Origin": f"{origin.scheme}://{origin.netloc}"})
    response = connection.getresponse()
    if response.status != 200:
        response.read()
        raise RuntimeError(f"Login sintético retornou HTTP {response.status}.")
    cookies = [value.split(";", 1)[0] for name, value in response.getheaders() if name.lower() == "set-cookie"]
    response.read()
    if not cookies:
        raise RuntimeError("O login sintético precisa estabelecer uma sessão.")
    return "; ".join(cookies)


def worker(origin, cookie, rounds, worker_id, mixed=False):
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
                exchange("GET", ROUTES[(offset + worker_id + iteration) % len(ROUTES)])
    finally:
        connection.close()
    return samples


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--login-file", required=True, type=Path)
    parser.add_argument("--workers", type=int, default=6, choices=range(1, 13))
    parser.add_argument("--rounds", type=int, default=8, choices=range(1, 31))
    parser.add_argument("--mixed", action="store_true", help="inclui recebimentos e envios sintéticos com idempotência")
    args = parser.parse_args()
    origin, email, password = identity(args.login_file)
    if args.mixed and email != "demonstracao@crm.example.test":
        raise ValueError("A carga mista exige o acesso sintético do Compose PostgreSQL.")
    connection = HTTPConnection(origin.hostname, origin.port, timeout=10)
    try:
        cookie = sign_in(connection, origin, email, password)
    finally:
        connection.close()
    worker(origin, cookie, 1, 0)
    start = perf_counter()
    with ThreadPoolExecutor(max_workers=args.workers) as executor:
        futures = [executor.submit(worker, origin, cookie, args.rounds, index, args.mixed) for index in range(args.workers)]
        workers = [future.result() for future in futures]
    report = {"workers": args.workers, "duration_seconds": round(perf_counter() - start, 3), "routes": {}}
    for route in workers[0]:
        samples = [sample for result in workers for sample in result[route]]
        latencies = sorted(latency for _, latency, _ in samples)
        report["routes"][route] = {
            "requests": len(samples),
            "errors": sum(status != (201 if route.startswith("POST ") else 200) for status, _, _ in samples),
            "median_ms": round(median(latencies), 2),
            "p95_ms": round(latencies[ceil(0.95 * len(latencies)) - 1], 2),
            "max_bytes": max(size for _, _, size in samples),
        }
    print(json.dumps(report, indent=2))
    if any(route["errors"] for route in report["routes"].values()):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
