"""Identifica um candidato versionado sem consultar arquivos locais fora do Git."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[1]
ARTIFACT_INPUTS = ("Dockerfile", "package-lock.json", "compose.yaml", "deploy/vps.compose.yaml",
                   "storage/migrations/apply.sql")


def git(*args):
    return subprocess.run(("git", *args), cwd=ROOT, capture_output=True, check=True).stdout


def archive_fingerprint(commit):
    digest = hashlib.sha256()
    with subprocess.Popen(("git", "-c", "tar.umask=0002", "archive", "--format=tar", commit),
                          cwd=ROOT, stdout=subprocess.PIPE) as archive:
        for chunk in iter(lambda: archive.stdout.read(1024 * 1024), b""):
            digest.update(chunk)
        if archive.wait():
            raise RuntimeError("O Git não conseguiu gerar o arquivo do candidato.")
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--revision", default="HEAD")
    args = parser.parse_args()
    commit = git("rev-parse", "--verify", "--end-of-options", args.revision + "^{commit}").decode().strip()
    tree = git("rev-parse", commit + "^{tree}").decode().strip()
    migrations = git("show", f"{commit}:storage/migrations/apply.sql")
    versions = [int(value) for value in re.findall(rb"^  INSERT INTO crm\.schema_migrations \(version, name\) VALUES \((\d+),", migrations, re.M)]
    if not versions or versions != list(range(1, len(versions) + 1)):
        raise RuntimeError("O registro das migrações do candidato precisa ter versões contínuas.")
    result = {
        "commit": commit,
        "tree": tree,
        "git_archive_sha256": archive_fingerprint(commit),
        "last_postgres_migration": versions[-1],
        "inputs_sha256": {path: hashlib.sha256(git("show", f"{commit}:{path}")).hexdigest() for path in ARTIFACT_INPUTS},
    }
    print(json.dumps(result, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
