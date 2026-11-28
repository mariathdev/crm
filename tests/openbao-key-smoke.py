#!/usr/bin/env python3
"""Run OpenBao and PostgreSQL on a fresh private project using synthetic records."""

import os
import secrets
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def verify():
    project = f"follow-leadz-openbao-{secrets.token_hex(4)}"
    compose = ["docker", "compose", "-p", project, "-f", "compose.yaml", "-f", "tests/compose.openbao.yaml",
               "--profile", "test-postgres"]
    password = secrets.token_hex(32)

    def run(*arguments, **options):
        return subprocess.run([*compose, *arguments], cwd=ROOT, check=True, **options)

    try:
        run("up", "-d", "--wait", "--wait-timeout", "40", "postgres-fixture")
        psql = ["exec", "-T", "--user", "postgres", "postgres-fixture", "psql", "-X", "-q",
                "-U", "postgres", "-d", "crm_fixture", "-v", "ON_ERROR_STOP=1", "--single-transaction"]
        run(*psql, "-c", "SET ROLE crm_migrator", "-f", "/migrations/apply.sql")
        try:
            run(*psql, "-f", "-", input=f"ALTER ROLE crm_runtime LOGIN PASSWORD '{password}';\n",
                encoding="utf-8", capture_output=True)
        except subprocess.CalledProcessError:
            raise RuntimeError("Falha ao provisionar a credencial descartável de banco.") from None

        run("run", "--rm", "--build", "-e", "CRM_TEST_PG_PASSWORD", "openbao-key-check",
            env={**os.environ, "CRM_TEST_PG_PASSWORD": password})
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture", "pg_dump", "--no-password",
            "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture", "--data-only", "--inserts",
            "--table=crm.contacts", "--table=crm.messages", "--table=crm.contact_identifiers", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"dat06_pii_", b"antigo@example.test", b"novo@example.test", b"outra-empresa@example.test")
        if (dump.count(b"INSERT INTO crm.contacts ") != 3 or dump.count(b"INSERT INTO crm.messages ") != 3
                or dump.count(b"INSERT INTO crm.contact_identifiers ") != 4
                or any(marker in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)
                or b"fixture-v1" not in dump or b"fixture-v2" not in dump):
            raise RuntimeError("A cópia cifrada contém conteúdo sintético legível ou registros insuficientes.")
        print("PostgreSQL: cópia lógica contém três pares, quatro HMACs e ambas as versões, sem os campos protegidos.")
    finally:
        run("down", "--rmi", "local")


if __name__ == "__main__":
    verify()
