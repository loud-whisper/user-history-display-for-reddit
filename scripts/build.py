#!/usr/bin/env python3
"""Build clean Firefox (AMO) and Chrome (Web Store) zip packages into dist/."""

import json
import pathlib
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
DIST = ROOT / "dist"

RUNTIME_FILES = [
    "background.js",
    "content.js",
    "popup.html",
    "popup.css",
    "popup.js",
    "icons/icon-16.png",
    "icons/icon-48.png",
    "icons/icon-128.png",
]


def audit_js():
    for name in ("background.js", "content.js", "popup.js"):
        txt = (EXT / name).read_text(encoding="utf-8")
        if "innerHTML" in txt:
            raise SystemExit(f"Audit failed: innerHTML found in {name}")
        if "eval(" in txt:
            raise SystemExit(f"Audit failed: eval( found in {name}")


def build_zip(manifest_file: str, target_name: str):
    mf_path = EXT / manifest_file
    mf = json.loads(mf_path.read_text(encoding="utf-8"))
    version = mf["version"]
    out_path = DIST / f"user-history-display-for-reddit-{version}-{target_name}.zip"
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(mf_path, arcname="manifest.json")
        for rel in RUNTIME_FILES:
            p = EXT / rel
            if not p.is_file():
                raise SystemExit(f"Missing runtime file: {p}")
            zf.write(p, arcname=rel)
    print(f"Built {out_path.relative_to(ROOT)} ({out_path.stat().st_size} bytes)")


def main():
    DIST.mkdir(exist_ok=True)
    audit_js()
    build_zip("manifest.json", "firefox")
    build_zip("manifest.chrome.json", "chrome")


if __name__ == "__main__":
    main()
