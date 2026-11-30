"""Identifica um candidato versionado sem consultar arquivos locais fora do Git."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[1]
ARTIFACT_INPUTS = (
    ".dockerignore", ".github/workflows/ci.yml", "Dockerfile", "package-lock.json", "compose.yaml",
    "deploy/vps.compose.yaml", "deploy/vps.postgres.compose.yaml", "deploy/vps.Caddyfile",
    "storage/migrations/apply.sql",
)


def git(*args):
    return subprocess.run(("git", *args), cwd=ROOT, capture_output=True, check=True).stdout


def stream_fingerprint(stream):
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(chunk)
    return digest.hexdigest()


def archive_fingerprint(commit):
    with subprocess.Popen(("git", "-c", "tar.umask=0002", "archive", "--format=tar", commit),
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--revision", default="HEAD")
    parser.add_argument("--verify-archive", type=Path, help="compare o TAR recebido com o arquivo da revisão")
    parser.add_argument("--verify-image", help="confira a revisão e o SHA-256 do TAR nos metadados de uma imagem local")
    args = parser.parse_args()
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
    print(json.dumps(result, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
