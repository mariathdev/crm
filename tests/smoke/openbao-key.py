#!/usr/bin/env python3
"""Run OpenBao and PostgreSQL on a fresh private project using synthetic records."""

import os
import secrets
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


def verify():
    project = f"follow-leadz-openbao-{secrets.token_hex(4)}"
    compose = ["docker", "compose", "-p", project, "-f", "compose.yaml", "-f", "tests/fixtures/compose.openbao.yaml",
               "--profile", "test-postgres"]
    password = secrets.token_hex(32)
    custodian_password = secrets.token_hex(32)

    def run(*arguments, **options):
        return subprocess.run([*compose, *arguments], cwd=ROOT, check=True, **options)

    try:
        run("up", "-d", "--wait", "--wait-timeout", "40", "postgres-fixture")
        psql = ["exec", "-T", "--user", "postgres", "postgres-fixture", "psql", "-X", "-q",
                "-U", "postgres", "-d", "crm_fixture", "-v", "ON_ERROR_STOP=1", "--single-transaction"]
        run(*psql, "-c", "SET ROLE crm_migrator", "-f", "/migrations/apply.sql")
        try:
            run(*psql, "-f", "-", input=f"ALTER ROLE crm_runtime LOGIN PASSWORD '{password}';\n"
                f"CREATE ROLE crm_fixture_key_operator LOGIN PASSWORD '{custodian_password}';\n"
                "GRANT crm_transit_key_custodian TO crm_fixture_key_operator;\n",
                encoding="utf-8", capture_output=True)
        except subprocess.CalledProcessError:
            raise RuntimeError("Falha ao provisionar a credencial descartável de banco.") from None

        run("run", "--rm", "--build", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_CUSTODIAN_PASSWORD",
            "openbao-key-check", env={**os.environ, "CRM_TEST_PG_PASSWORD": password,
                                     "CRM_TEST_PG_CUSTODIAN_PASSWORD": custodian_password})
        dump_command = [
            "exec", "-T", "--user", "postgres", "postgres-fixture", "pg_dump", "--no-password",
            "--username=postgres", "--role=crm_backup", "--data-only", "--inserts",
            "--table=crm.contacts", "--table=crm.messages", "--table=crm.contact_identifiers",
            "--table=crm.workspace_transit_key_versions", "--table=crm.workspace_transit_key_heads",
            "--table=crm.import_batches", "--table=crm.campaign_archive_pins", "--table=crm.campaign_archives",
            "--table=crm.campaign_archive_steps", "--table=crm.campaign_archive_audiences",
        ]
        dump = run(*dump_command, "--dbname=crm_fixture", stdout=subprocess.PIPE).stdout
        markers = (b"dat06_pii_", b"antigo@example.test", b"novo@example.test", b"outra-empresa@example.test", b"campanha_transit_")
        if (dump.count(b"INSERT INTO crm.contacts ") != 3 or dump.count(b"INSERT INTO crm.messages ") != 3
                or dump.count(b"INSERT INTO crm.contact_identifiers ") != 4
                or dump.count(b"INSERT INTO crm.workspace_transit_key_versions ") != 29
                or dump.count(b"INSERT INTO crm.workspace_transit_key_heads ") != 15
                or dump.count(b"INSERT INTO crm.campaign_archive_steps ") != 2
                or any(dump.count(b"INSERT INTO crm." + table + b" ") != 3 for table in
                       (b"campaign_archive_pins", b"campaign_archives", b"campaign_archive_audiences"))
                or any(marker in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)
                or b"fixture-v1" not in dump or b"fixture-v2" not in dump):
            raise RuntimeError("A cópia cifrada contém conteúdo sintético legível ou registros insuficientes.")
        schema = run("exec", "-T", "--user", "postgres", "postgres-fixture", "pg_dump", "--no-password",
                     "--username=postgres", "--dbname=crm_fixture", "--schema-only", "--schema=crm",
                     stdout=subprocess.PIPE).stdout
        run(*psql[:-1], "-c", "CREATE DATABASE crm_key_restore TEMPLATE template0")
        restored_psql = ["crm_key_restore" if option == "crm_fixture" else option for option in psql]
        run(*restored_psql, "-f", "-", input=schema, stdout=subprocess.DEVNULL)
        run(*restored_psql, "-f", "-", input=dump, stdout=subprocess.DEVNULL)
        restored = run(*dump_command, "--dbname=crm_key_restore", stdout=subprocess.PIPE).stdout
        if sorted(line for line in restored.splitlines() if line.startswith(b"INSERT INTO ")) != sorted(
                line for line in dump.splitlines() if line.startswith(b"INSERT INTO ")):
            raise RuntimeError("O restauro PostgreSQL divergiu da cópia lógica cifrada.")
        print("PostgreSQL: restauro lógico conferiu três pares, quatro HMACs, 29 envelopes Transit, 15 versões ativas e três arquivos de campanha.")
    finally:
        run("down", "--rmi", "local")


if __name__ == "__main__":
    verify()
