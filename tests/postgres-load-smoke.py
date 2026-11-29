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


ROUTES = (
    "/api/board",
    "/api/quick-replies",
    "/api/quick-replies?after=50",
    "/api/workflows",
    "/api/calendar-events",
    "/api/company-profile",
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


def worker(origin, cookie, rounds, worker_id):
    connection = HTTPConnection(origin.hostname, origin.port, timeout=10)
    samples = {route: [] for route in ROUTES}
    try:
        for offset in range(rounds * len(ROUTES)):
            route = ROUTES[(offset + worker_id) % len(ROUTES)]
            start = perf_counter()
            connection.request("GET", route, headers={"Cookie": cookie})
            response = connection.getresponse()
            size = len(response.read(2 * 1024 * 1024 + 1))
            elapsed = (perf_counter() - start) * 1000
            if size > 2 * 1024 * 1024:
                raise RuntimeError(f"Resposta de {route} ultrapassou o limite da fixture.")
            samples[route].append((response.status, elapsed, size))
    finally:
        connection.close()
    return samples


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--login-file", required=True, type=Path)
    parser.add_argument("--workers", type=int, default=6, choices=range(1, 13))
    parser.add_argument("--rounds", type=int, default=8, choices=range(1, 31))
    args = parser.parse_args()
    origin, email, password = identity(args.login_file)
    connection = HTTPConnection(origin.hostname, origin.port, timeout=10)
    try:
        cookie = sign_in(connection, origin, email, password)
    finally:
        connection.close()
    worker(origin, cookie, 1, 0)
    start = perf_counter()
    with ThreadPoolExecutor(max_workers=args.workers) as executor:
        futures = [executor.submit(worker, origin, cookie, args.rounds, index) for index in range(args.workers)]
        workers = [future.result() for future in futures]
    report = {"workers": args.workers, "duration_seconds": round(perf_counter() - start, 3), "routes": {}}
    for route in ROUTES:
        samples = [sample for result in workers for sample in result[route]]
        latencies = sorted(latency for _, latency, _ in samples)
        report["routes"][route] = {
            "requests": len(samples),
            "errors": sum(status != 200 for status, _, _ in samples),
            "median_ms": round(median(latencies), 2),
            "p95_ms": round(latencies[ceil(0.95 * len(latencies)) - 1], 2),
            "max_bytes": max(size for _, _, size in samples),
        }
    print(json.dumps(report, indent=2))
    if any(route["errors"] for route in report["routes"].values()):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
