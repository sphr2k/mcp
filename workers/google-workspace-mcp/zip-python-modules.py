"""Pack pure-Python packages of python_modules into one deterministic zip.

Cloudflare's upload API accepts at most about 1000 multipart parts per Worker
version, and a Python Worker with many packages has thousands of files. Pure
Python packages and dist-info directories load through zipimport instead.
Packages with native or JS modules, and those that read data files by path,
stay as individual files.

Usage: python3 zip-python-modules.py <python_modules> <out.zip> <filesystem,packages>
Prints the zipped top-level entries as JSON.
"""

import json
import os
import sys
import zipfile

# Never read at runtime: documentation, C sources, protobuf sources, type stubs, caches.
DROP = (".md", ".c", ".h", ".proto", ".pyi", ".pyc")
NATIVE = (".so", ".js", ".mjs", ".wasm")


def files_of(path: str) -> list[str]:
    if os.path.isfile(path):
        return [path]
    found = []
    for directory, subdirectories, names in os.walk(path):
        subdirectories[:] = sorted(d for d in subdirectories if d != "__pycache__")
        found.extend(os.path.join(directory, name) for name in sorted(names))
    return found


def main(root: str, out: str, filesystem: set[str]) -> None:
    zipped = []
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for entry in sorted(os.listdir(root)):
            path = os.path.join(root, entry)
            top = entry.split(".dist-info")[0]
            if not os.path.isdir(path) or entry in filesystem or top in filesystem:
                continue
            files = files_of(path)
            if any(name.endswith(NATIVE) for name in files):
                continue
            for name in files:
                if name.endswith(DROP) or os.path.basename(name) == "py.typed":
                    continue
                info = zipfile.ZipInfo(os.path.relpath(name, root).replace(os.sep, "/"), (1980, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                with open(name, "rb") as source:
                    archive.writestr(info, source.read())
            zipped.append(entry)
    print(json.dumps(zipped))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], {name for name in sys.argv[3].split(",") if name})
