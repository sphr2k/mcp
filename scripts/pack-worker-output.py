"""Write a deterministic tar+gzip layer for a single binding-free Build Output."""

import gzip
import json
import sys
import tarfile
from pathlib import Path, PurePosixPath


OUTPUT = ".cloudflare/output/v0"
ROOT = OUTPUT + "/config.json"
WORKER = OUTPUT + "/workers/default/worker.config.json"
BUNDLE = OUTPUT + "/workers/default/bundle/"
CONFIG_KEYS = {
    "name", "compatibilityDate", "compatibilityFlags", "workersDev", "exports", "manifest",
}


def require(condition):
    if not condition:
        raise ValueError("Invalid portable Worker Build Output")


def unique_fields(pairs):
    result = dict(pairs)
    require(len(pairs) == len(result))
    return result


def config(path):
    return json.loads(path.read_bytes(), object_pairs_hook=unique_fields)


def module_path(name):
    path = PurePosixPath(name)
    require(not path.is_absolute() and "\\" not in name and ".." not in path.parts)
    require(path.as_posix() == name and name != ".")
    return BUNDLE + name


def output_files(root, name):
    require(root.is_dir() and not root.is_symlink())
    paths = sorted(root.rglob("*"))
    require(all(not path.is_symlink() and (path.is_dir() or path.is_file()) for path in paths))
    paths = {path.relative_to(root).as_posix(): path for path in paths if path.is_file()}
    require(ROOT in paths and WORKER in paths)
    require(config(paths[ROOT]) == {"buildContext": {"isPreview": False, "mode": "production"}})

    worker = config(paths[WORKER])
    require(set(worker) <= CONFIG_KEYS and worker["name"] == name and worker["workersDev"] is False)
    exports = worker.get("exports", {})
    require(isinstance(exports, dict) and all(
        config == {"type": "durable-object", "storage": "sqlite"} for config in exports.values()
    ))
    manifest = worker["manifest"]
    require(set(manifest) == {"type", "mainModule", "modules"} and manifest["type"] == "complete")
    modules = manifest["modules"]
    require(manifest["mainModule"] in modules)
    require(all(
        set(module) == {"type"} and module["type"] in ("esm", "python", "data")
        for module in modules.values()
    ))
    require(set(paths) == {ROOT, WORKER, *(module_path(module) for module in modules)})
    return paths


def pack(root, name, destination):
    paths = output_files(root, name)
    with destination.open("wb") as file, gzip.GzipFile(
        filename="", mode="wb", fileobj=file, mtime=0
    ) as compressed, tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for relative, path in paths.items():
            info = tarfile.TarInfo(relative)
            info.size = path.stat().st_size
            info.mode = 0o644
            with path.open("rb") as module:
                tar.addfile(info, module)


if __name__ == "__main__":
    pack(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))
