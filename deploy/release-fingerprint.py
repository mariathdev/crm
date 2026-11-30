"""Identifica um candidato versionado sem consultar arquivos locais fora do Git."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[1]
ARTIFACT_INPUTS = (
    ".dockerignore", ".github/workflows/ci.yml", "Dockerfile", "package-lock.json", "compose.yaml",
    "deploy/vps.compose.yaml", "deploy/vps.postgres.compose.yaml", "deploy/vps.Caddyfile",
    "storage/migrations/apply.sql",
)
CI_REPOSITORY = "mariathdev/crm"
CI_PATH = ".github/workflows/ci.yml"
CI_JOB = "Regressões do CRM"
CI_STEPS = (
    "Encaminhamento e cópia oculta",
    "Testes Node em contêiner",
    "PostgreSQL e migração",
    "Recuperação pontual PostgreSQL",
    "Repositório cifrado PostgreSQL",
    "Transporte TLS do PostgreSQL",
    "Prévia PostgreSQL persistente no Compose",
    "Rotação de chaves OpenBao",
    "Preparar Chromium",
    "WebAuthn PostgreSQL por HTTPS",
    "Jornada integrada do CRM",
    "Convites e MFA",
)


def git(*args):
    return subprocess.run(("git", "--no-replace-objects", *args), cwd=ROOT, capture_output=True, check=True).stdout


def stream_fingerprint(stream):
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(chunk)
    return digest.hexdigest()


def archive_fingerprint(commit):
    with subprocess.Popen(("git", "--no-replace-objects", "-c", "tar.umask=0002", "archive", "--format=tar", commit),
                          cwd=ROOT, stdout=subprocess.PIPE) as archive:
        digest = stream_fingerprint(archive.stdout)
        if archive.wait():
            raise RuntimeError("O Git não conseguiu gerar o arquivo do candidato.")
    return digest


def verified_image(tag, commit, archive_hash):
    fields = ('{"id":{{json .Id}},"os":{{json .Os}},"architecture":{{json .Architecture}},'
              '"revision":{{json (index .Config.Labels "org.opencontainers.image.revision")}},'
              '"archive":{{json (index .Config.Labels "com.followleadz.crm.git-archive-sha256")}}}')
    result = subprocess.run(("docker", "image", "inspect", "--format", fields, "--", tag),
                            capture_output=True, check=True)
    image = json.loads(result.stdout)
    image_id = image.get("id")
    if (not isinstance(image_id, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", image_id) or
            image.get("revision") != commit or image.get("archive") != archive_hash):
        raise ValueError("A imagem diverge da revisão ou do TAR conferido.")
    return {"reference": tag, "image_id": image_id, "os": image.get("os"), "architecture": image.get("architecture")}


def github_api(endpoint):
    result = subprocess.run(("gh", "api", "--hostname", "github.com", "--method", "GET", endpoint), timeout=20, capture_output=True,
                            check=True, env={**os.environ, "GH_PROMPT_DISABLED": "1"})
    return json.loads(result.stdout)


def successful(record):
    return record.get("status") == "completed" and record.get("conclusion") == "success"


def repository_name(record):
    return record.get("full_name") if isinstance(record, dict) else None


def positive_id(value):
    return type(value) is int and value > 0


def verified_ci(run_id, commit, api=github_api):
    endpoint = f"repos/{CI_REPOSITORY}/actions/runs/{run_id}"
    run = api(endpoint)
    if not isinstance(run, dict):
        raise ValueError("O CI retornou metadados inválidos para a execução.")
    attempt = run.get("run_attempt")
    if (run.get("id") != run_id or run.get("head_sha") != commit or run.get("path") != CI_PATH
            or repository_name(run.get("repository")) != CI_REPOSITORY
            or repository_name(run.get("head_repository")) != CI_REPOSITORY or run.get("head_branch") != "main"
            or run.get("event") != "push" or not successful(run) or not positive_id(attempt)):
        raise ValueError("A tentativa de CI não aprovou o commit indicado na branch main.")
    result = api(f"{endpoint}/attempts/{attempt}/jobs?per_page=100")
    jobs = result.get("jobs") if isinstance(result, dict) else None
    if not isinstance(jobs, list) or not all(isinstance(job, dict) for job in jobs):
        raise ValueError("O CI retornou metadados inválidos para os jobs.")
    selected = [job for job in jobs if job.get("name") == CI_JOB]
    if len(jobs) != result.get("total_count") or len(selected) != 1:
        raise ValueError("A tentativa de CI não contém o job obrigatório de regressões.")
    job = selected[0]
    if (job.get("run_id") != run_id or job.get("run_attempt") != attempt or job.get("head_sha") != commit
            or not positive_id(job.get("id")) or not successful(job)):
        raise ValueError("O job de regressões não aprovou o commit na tentativa indicada.")
    steps = job.get("steps")
    if not isinstance(steps, list) or not all(isinstance(step, dict) for step in steps):
        raise ValueError("O CI retornou metadados inválidos para as etapas.")
    for expected in CI_STEPS:
        named = [step for step in steps if step.get("name") == expected]
        if len(named) != 1 or not successful(named[0]):
            raise ValueError(f"A tentativa de CI não aprovou a etapa obrigatória {expected}.")
    return {"repository": CI_REPOSITORY, "run_id": run_id, "attempt": attempt, "job_id": job["id"],
            "checks": list(CI_STEPS), "url": f"https://github.com/{CI_REPOSITORY}/actions/runs/{run_id}/attempts/{attempt}"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--revision", default="HEAD")
    parser.add_argument("--verify-archive", type=Path, help="compare o TAR recebido com o arquivo da revisão")
    parser.add_argument("--verify-image", help="confira a revisão e o SHA-256 do TAR nos metadados de uma imagem local")
    parser.add_argument("--verify-ci-run", type=int, help="confira uma execução do CI privado pelo número do run")
    parser.add_argument("--trusted-ci-sha256", help="SHA-256 do workflow revisado fora do candidato")
    args = parser.parse_args()
    if (args.verify_ci_run is None) != (args.trusted_ci_sha256 is None):
        parser.error("Informe juntos --verify-ci-run e --trusted-ci-sha256.")
    if args.verify_ci_run is not None and (args.verify_ci_run < 1 or not re.fullmatch(r"[0-9a-f]{64}", args.trusted_ci_sha256)):
        parser.error("Informe um número de execução e um hash SHA-256 válidos.")
    commit = git("rev-parse", "--verify", "--end-of-options", args.revision + "^{commit}").decode().strip()
    tree = git("rev-parse", commit + "^{tree}").decode().strip()
    migrations = git("show", f"{commit}:storage/migrations/apply.sql")
    versions = [int(value) for value in re.findall(rb"^  INSERT INTO crm\.schema_migrations \(version, name\) VALUES \((\d+),", migrations, re.M)]
    if not versions or versions != list(range(1, len(versions) + 1)):
        raise RuntimeError("O registro das migrações do candidato precisa ter versões contínuas.")
    archive_hash = archive_fingerprint(commit)
    if args.verify_archive is not None:
        try:
            with args.verify_archive.open("rb") as archive:
                actual_hash = stream_fingerprint(archive)
        except OSError as error:
            parser.exit(2, f"Não foi possível ler o TAR do candidato ({type(error).__name__}).\n")
        if archive_hash != actual_hash:
            parser.exit(1, "O TAR recebido diverge do arquivo da revisão indicada.\n")
    result = {
        "commit": commit,
        "tree": tree,
        "git_archive_sha256": archive_hash,
        "last_postgres_migration": versions[-1],
        "inputs_sha256": {path: hashlib.sha256(git("show", f"{commit}:{path}")).hexdigest() for path in ARTIFACT_INPUTS},
    }
    if args.verify_image is not None:
        try:
            result["image"] = verified_image(args.verify_image, commit, archive_hash)
        except ValueError:
            parser.exit(1, "A imagem diverge da revisão ou do TAR conferido.\n")
        except (OSError, subprocess.CalledProcessError):
            parser.exit(2, "Não foi possível consultar a imagem local do candidato.\n")
    if args.verify_ci_run is not None:
        if result["inputs_sha256"][CI_PATH] != args.trusted_ci_sha256:
            parser.exit(1, "O workflow do candidato diverge do arquivo de CI aprovado.\n")
        try:
            result["ci"] = {**verified_ci(args.verify_ci_run, commit), "workflow_sha256": args.trusted_ci_sha256}
        except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
            parser.exit(2, "Não foi possível consultar o CI privado do repositório.\n")
        except ValueError as error:
            parser.exit(1, str(error) + "\n")
    print(json.dumps(result, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
