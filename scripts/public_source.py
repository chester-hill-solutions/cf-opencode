"""Check Aboiteau's actual vendor archives against anonymous, immutable builds."""
import argparse
import hashlib
import shutil
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import tarfile
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
VENDOR = ROOT / "tools/vendor"
# The maintained OpenCode fork is consumed as a local tarball, not a CHS public
# source. Pin its exact bytes so the exception cannot authorize another archive.
FORK_CORE = "runtime/opencode/vendor/opencode-core-2.6.4-aboiteau.tgz"
FORK_CORE_SPEC = "@opencode/core@./vendor/opencode-core-2.6.4-aboiteau.tgz"
FORK_CORE_SHA256 = "ed3b86d860f6660e6216093ffe407649783891f9ce5c9a178f8fb539c72f92d2"
PINS = VENDOR / "sources.json"
DOC = VENDOR / "PROVENANCE.md"
ORG = "chester-hill-solutions"
GROUPS = {
    "vault": ("vault", "credential-catalog", "credential-broker"),
    "auth": ("app-origin", "auth", "auth-d1"),
    "chs-foundations": ("encoding", "telemetry"),
    "ratchet-strap": ("ratchet-strap",),
}
FIELDS = ("name", "version", "license", "type", "main", "module", "types", "exports", "bin")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def revision(value):
    require(re.fullmatch("[0-9a-f]{40}", value), f"Expected full commit ID: {value}")
    return value


def archive(name, version):
    require(re.fullmatch(r"\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?", version), "Invalid version")
    return VENDOR / f"{ORG}-{name}-{version}.tgz"


def public_env(home):
    return dict(PATH=os.environ["PATH"], HOME=str(home), GIT_CONFIG_NOSYSTEM="1",
                GIT_TERMINAL_PROMPT="0", CI="true")


def run(directory, env, *args):
    subprocess.run(args, cwd=directory, env=env, check=True)


def checkout(directory, repo, commit, env):
    require(repo in GROUPS, "Unrecognized source repository")
    url = f"https://github.com/{ORG}/{repo}.git"
    run(directory, env, "git", "init", "-q")
    run(directory, env, "git", "fetch", "-q", "--depth=1", "--no-tags", url, revision(commit))
    run(directory, env, "git", "checkout", "-q", "--detach", commit)


def package_dir(directory, name):
    return directory if name == "ratchet-strap" else directory / "packages" / name


def table(pins):
    rows = ["| Public source | Package | Version | Archive SHA-256 |", "|---|---|---|---|"]
    require(pins.keys() == GROUPS.keys(), "Unexpected or missing source repository")
    for repo, names in GROUPS.items():
        group = pins[repo]
        commit = revision(group["commit"])
        require(group["packages"].keys() == set(names), f"{repo}: package list changed")
        for name in names:
            pin = group["packages"][name]
            suffix = "" if name == repo == "ratchet-strap" else f"/packages/{name}"
            url = f"https://github.com/{ORG}/{repo}/tree/{commit}{suffix}"
            rows.append(f"| [{repo} @ {commit[:8]}]({url}) | `@{ORG}/{name}` | {pin['version']} | `{pin['sha256']}` |")
    return "\n".join(rows) + "\n"


def inventory(pins, manifest, files):
    expected = {}
    for group in pins.values():
        for name, pin in group["packages"].items():
            path = archive(name, pin["version"])
            require(not path.is_symlink() and hashlib.sha256(path.read_bytes()).hexdigest() == pin["sha256"],
                    f"{path.name}: archive digest mismatch")
            expected[f"@{ORG}/{name}"] = "./" + path.relative_to(ROOT).as_posix()
    require(set(files) == set(expected.values()), "Missing or unregistered vendor archive")
    found = set()
    for section in ("dependencies", "devDependencies", "optionalDependencies", "overrides"):
        for key, spec in manifest.get(section, {}).items():
            if key.startswith(f"@{ORG}/") or "tools/vendor/" in spec:
                require(expected.get(key) == spec.removeprefix("file:"), f"Unverified {section}: {key}")
                if section != "overrides":
                    found.add(key)
    require(found == expected.keys(), "Unreferenced archive")
    return {f"{key}@{value}" for key, value in expected.items()}


def compare(package, path):
    source = json.loads((package / "package.json").read_text())
    require(source["license"] == "MIT", f"{path}: license review required")
    require(any((package / "src").rglob("*.ts")), f"{path}: missing TypeScript")
    built = {f.relative_to(package).as_posix() for f in (package / "dist").rglob("*") if f.is_file()}
    require(built, f"{path}: no built output")
    seen = set()
    with tarfile.open(path, "r:gz") as tar:
        for member in tar:
            if member.isdir():
                continue
            rel = PurePosixPath(member.name).relative_to("package").as_posix()
            require(member.isfile() and ".." not in rel.split("/") and rel not in seen,
                    f"{path}: unexpected archive entry {rel}")
            seen.add(rel)
            data = tar.extractfile(member).read()
            if rel == "package.json":
                shipped = json.loads(data)
                for field in FIELDS:
                    require(source.get(field) == shipped.get(field), f"{path}: {field} differs")
                for hook in ("preinstall", "install", "postinstall"):
                    require(hook not in shipped.get("scripts", {}), f"{path}: unexpected {hook}")
            elif rel.startswith("dist/") or (rel != "LICENSE" and not rel.endswith((".md", ".png"))):
                require((package / rel).read_bytes() == data, f"{path}: different {rel}")
    require("package.json" in seen and built == {f for f in seen if f.startswith("dist/")},
            f"{path}: shipped file list differs from build")
    print(f"Verified {path.name}: {len(built)} dist files", flush=True)


def verify_group(directory, repo, group, env):
    require((directory / "LICENSE").read_bytes() == (ROOT / "LICENSE").read_bytes(),
            f"{repo}: expected CHS MIT license and attribution")
    for name in GROUPS[repo]:
        require(not (package_dir(directory, name) / "dist").exists(), f"{name}: expected clean source")
    run(directory, env, "bun", "install", "--frozen-lockfile", "--ignore-scripts")
    run(directory, env, "bun", "run", "build")
    for name, pin in group["packages"].items():
        package = package_dir(directory, name)
        require(json.loads((package / "package.json").read_text())["name"] == f"@{ORG}/{name}",
                f"{repo}: wrong source package")
        require(json.loads((package / "package.json").read_text())["version"] == pin["version"],
                f"{name}: wrong source version")
        compare(package, archive(name, pin["version"]))


def public_locks(env, expected):
    tracked = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0")
    for path in tracked:
        require(Path(path).name not in (".npmrc", "bunfig.toml"), f"Review registry configuration: {path}")
    locks = [path for path in tracked if Path(path).name == "bun.lock"]
    require("bun.lock" in locks, "Missing root lock")
    sandbox = Path(env["HOME"]) / "install"
    for path in tracked:
        if Path(path).name in ("bun.lock", "package.json") or path == FORK_CORE or path.startswith("tools/vendor/") and path.endswith(".tgz"):
            dest = sandbox / path
            dest.parent.mkdir(exist_ok=True, parents=True)
            shutil.copyfile(ROOT / path, dest)
    # Let Bun parse its own JSONC format, including trailing commas.
    parse = """for (const path of process.argv.slice(1)) {
      const lock = Bun.JSONC.parse(await Bun.file(path).text())
      console.log(JSON.stringify(Object.values(lock.packages).map(r => [r[0], r[1] === "" && /^sha(256|384|512)-/.test(r.at(-1))])))
    }"""
    output = subprocess.check_output(["bun", "--no-env-file", "-e", parse, *locks], cwd=ROOT, env=env)
    require(len(output.splitlines()) == len(locks), "Could not parse frozen locks")
    for path, line in zip(locks, output.splitlines()):
        local = set()
        for spec, registry in json.loads(line):
            if registry and re.fullmatch(r"(?:@[\w.-]+/)?[\w.-]+@\d+\.\d+\.\d+[-+.\w]*", spec):
                continue
            if path == "bun.lock" and spec == "@aboiteau/ui@workspace:packages/ui":
                continue
            if path == "runtime/opencode/bun.lock" and spec == FORK_CORE_SPEC:
                require(hashlib.sha256((ROOT / FORK_CORE).read_bytes()).hexdigest() == FORK_CORE_SHA256,
                        "Fork core archive digest mismatch")
                continue
            require(path == "bun.lock" and spec in expected, f"{path}: unverified dependency {spec}")
            local.add(spec)
        if path == "bun.lock":
            require(local == expected, "Lock does not use the verified archives")
        print(f"Anonymous install: {path}", flush=True)
        run((sandbox / path).parent, env, "bun", "--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts")


def write_table(pins):
    DOC.write_text(DOC.read_text().split("| Public source |")[0] + table(pins))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write-table", action="store_true")
    pins = json.loads(PINS.read_text())
    if parser.parse_args().write_table:
        write_table(pins)
        return
    require(DOC.read_text().endswith(table(pins)), "Regenerate public source links in PROVENANCE.md")
    expected = inventory(pins, json.loads((ROOT / "package.json").read_text()),
              ["./" + p.relative_to(ROOT).as_posix() for p in VENDOR.rglob("*.tgz")])
    with TemporaryDirectory() as temp:
        env = public_env(temp)
        public_locks(env, expected)
        for repo, group in pins.items():
            directory = Path(temp) / repo
            directory.mkdir()
            checkout(directory, repo, group["commit"], env)
            verify_group(directory, repo, group, env)


if __name__ == "__main__":
    main()
