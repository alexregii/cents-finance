"""Generate packaged notices on Linux after npm ci and cargo fetch."""
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
texts = {}
packages = {}


def record(name, package, license_id, folder):
    notices = sorted(f for f in folder.iterdir() if f.is_file() and
                     f.name.lower().startswith(("licen", "copying", "notice")))
    if not notices:
        if license_id == "MPL-2.0":
            notices = [Path("/usr/share/common-licenses/MPL-2.0")]
        elif "Apache-2.0" in license_id:
            notices = [Path("/usr/share/common-licenses/Apache-2.0")]
        else:
            raise ValueError(f"No notice for {name}")
    refs = []
    for path in notices:
        text = "\n".join(line.rstrip() for line in path.read_text().splitlines()).strip()
        if text:
            refs.append(texts.setdefault(text, len(texts) + 1))
    packages[name] = f"{name} · {license_id} · {package} · {', '.join(map(str, sorted(set(refs))))}"


for platform in ("x86_64", "aarch64"):
    metadata = json.loads(subprocess.check_output(
        ["cargo", "metadata", "--locked", "--format-version=1", "--filter-platform",
         f"{platform}-unknown-linux-musl"], cwd=ROOT / "backend-rust"))
    for pkg in sorted(metadata["packages"], key=lambda p: p["id"]):
        if pkg["source"]:
            name, version = pkg["name"], pkg["version"]
            record(f"Rust {name} {version}", f"https://crates.io/crates/{name}/{version}",
                   pkg["license"], Path(pkg["manifest_path"]).parent)

frontend = ROOT / "frontend-react"
for path, lock in sorted(json.loads((frontend / "package-lock.json").read_text())["packages"].items()):
    if path and not lock.get("dev"):
        folder = frontend / path
        pkg = json.loads((folder / "package.json").read_text())
        name, version = pkg["name"], pkg["version"]
        if version != lock["version"]:
            raise ValueError(f"Run npm ci before generating notices for {name}")
        record(f"npm {name} {version}", f"https://www.npmjs.com/package/{name}/v/{version}",
               pkg["license"], folder)

with (ROOT / "docs/DEPENDENCY-LICENSES.txt").open("w") as out:
    print("Cents · Rust workspace dependencies for Linux and frontend runtime packages", file=out)
    print("Package · SPDX expression · upstream source · notice numbers\n", file=out)
    for name in sorted(packages):
        print(packages[name], file=out)
    for body, number in texts.items():
        print(f"\n--- {number} ---\n\n{body}", file=out)
