"""Prepare a standalone mirror from committed source. Publish only a reviewed tree."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory

from public_source import (GROUPS, ORG, PINS, archive, checkout, public_env,
                           require, revision, run, verify_group, write_table)


def git(path, *args):
    return subprocess.check_output(["git", "-C", path, *args])


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def import_package(upstream, commit, directory, name):
    prefix = f"packages/{name}"
    package = directory / prefix
    manifest = package / "package.json"
    source = json.loads(git(upstream, "show", f"{commit}:{prefix}/package.json"))
    public = json.loads(manifest.read_text())
    require(source["name"] == public["name"] and source["license"] == "MIT", "Unexpected package")
    version = public["version"] = source["version"]
    path = archive(name, version)
    write_json(manifest, public)

    for folder in (["src", "tests"] if name == "app-origin" else ["src"]):
        target = package / folder
        shutil.rmtree(target)
        entries = git(upstream, "ls-tree", "-rz", commit, f"{prefix}/{folder}/")
        require(entries, f"Missing {name}/{folder}")
        for entry in entries.decode().rstrip("\0").split("\0"):
            meta, filename = entry.split("\t", 1)
            mode, kind, oid = meta.split()
            require(mode == "100644" and kind == "blob" and filename.endswith((".ts", ".json", ".expected.md")),
                    f"Review new source type: {filename}")
            dest = directory / filename
            dest.parent.mkdir(exist_ok=True, parents=True)
            dest.write_bytes(git(upstream, "cat-file", "blob", oid))
    return {"version": version, "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}


def prepare(args, group, directory, env):
    checkout(directory, args.repo, group["commit"], env)
    for name in args.packages:
        group["packages"][name] = import_package(args.upstream, args.source, directory, name)
    verifier = directory / "verify.sh"
    base = f"https://raw.githubusercontent.com/{ORG}/cf-opencode/{args.aboiteau}/tools/vendor"
    header = verifier.read_text().split("\ncompare ")[0]
    verifier.write_text(re.sub(r"(?m)^base=.*$", f"base={base}", header) + "\n" + "".join(
        f"compare {name} {pin['version']} {pin['sha256']}\n" for name, pin in group["packages"].items()))
    readme = directory / "README.md"
    title, _, body = readme.read_text().partition("## Build and compare")
    require(body, "Review mirror README format")
    lines = [title.splitlines()[0], ""]
    for name, pin in group["packages"].items():
        origin = f"CHS `{args.source}`" if name in args.packages else f"[previous snapshot](https://github.com/{ORG}/{args.repo}/tree/{group['commit']}/packages/{name})"
        lines.append(f"- [{name} {pin['version']}](packages/{name}/src) — {origin}")
    if args.repo == "vault":
        lines.extend(["", "PostgreSQL tests use the [public PGlite fixture](packages/vault/test/database.ts)."])
    body = re.sub(r"Aboiteau at \w+\]\(.+?/tools/vendor\)",
                  f"Aboiteau at {args.aboiteau[:8]}](https://github.com/{ORG}/cf-opencode/tree/{args.aboiteau}/tools/vendor)", body)
    readme.write_text("\n".join(lines) + "\n\n## Build and compare" + body)
    run(directory, env, "bun", "install", "--lockfile-only", "--ignore-scripts")
    git(directory, "add", "--", "README.md", "verify.sh", "bun.lock", *[f"packages/{n}" for n in args.packages])
    tree = git(directory, "write-tree").decode().strip()
    # Exercise exactly what Git would publish, including ignored-file semantics.
    with TemporaryDirectory() as clean:
        git(directory, "checkout-index", "--all", f"--prefix={clean}/")
        verify_group(Path(clean), args.repo, group, env)
        for step in ("verify", "typecheck", "test"):
            run(clean, env, "bun", "run", step)
    return tree


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", choices=sorted(set(GROUPS) - {"ratchet-strap"}))
    parser.add_argument("packages", nargs="+")
    parser.add_argument("--upstream", required=True, type=Path)
    parser.add_argument("--source", required=True, type=revision)
    parser.add_argument("--aboiteau", required=True, type=revision)
    parser.add_argument("--publish-tree", type=revision)
    args = parser.parse_args()
    require(set(args.packages) <= set(GROUPS[args.repo]), "Package outside mirror group")
    pins = json.loads(PINS.read_text())
    group = pins[args.repo]
    with TemporaryDirectory() as temp:
        directory = Path(temp) / args.repo
        directory.mkdir()
        tree = prepare(args, group, directory, public_env(temp))
        if not args.publish_tree:
            print(git(directory, "diff", "--cached", "--no-ext-diff").decode())
            print(f"Verified locally. To publish this exact snapshot repeat with --publish-tree {tree}")
            return
        require(tree == args.publish_tree, "Snapshot changed; review the new diff")
        tag = f"aboiteau-{args.aboiteau[:12]}"
        message = (f"Refresh {', '.join(args.packages)} for {tag}\n\n"
                   f"Searched: CHS {args.source} and Aboiteau {args.aboiteau}.\n"
                   "Used: upstream source and tests with the existing public build harness.\n"
                   "Not enough: the previous snapshot predates this archive update.")
        commit = git(directory, "commit-tree", tree, "-p", group["commit"], "-m", message).decode().strip()
        run(directory, None, "git", "push", "--atomic", f"https://github.com/{ORG}/{args.repo}.git",
            f"{commit}:refs/heads/main", f"{commit}:refs/tags/{tag}")
        group["commit"] = commit
        write_json(PINS, pins)
        write_table(pins)


if __name__ == "__main__":
    main()
