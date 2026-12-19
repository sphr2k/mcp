"""Write a deterministic tar+gzip layer for a single binding-free Build Output."""

import gzip
import json
import shutil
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
# Optional sibling of the Build Output tree describing attached containers.
CONTAINER = "container.json"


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
        set(config) in ({"type", "storage"}, {"type", "storage", "container"})
        and config["type"] == "durable-object" and config["storage"] == "sqlite"
        and ("container" not in config or isinstance(config["container"], str))
        for config in exports.values()
    ))
    containers = []
    if CONTAINER in paths:
        containers = config(paths[CONTAINER])
        require(isinstance(containers, list) and containers and all(
            isinstance(item, dict)
            and set(item) == {"binding", "class_name", "name", "instance_type"}
            and all(isinstance(value, str) and value for value in item.values())
            for item in containers
        ))
    classes = {item["class_name"]: item["name"] for item in containers}
    require(len(classes) == len(containers))
    require(classes == {name: export["container"] for name, export in exports.items() if "container" in export})
    manifest = worker["manifest"]
    require(set(manifest) == {"type", "mainModule", "modules"} and manifest["type"] == "complete")
    modules = manifest["modules"]
    require(manifest["mainModule"] in modules)
    require(all(
        set(module) == {"type"} and module["type"] in ("esm", "python", "data", "wasm")
        for module in modules.values()
    ))
    require(set(paths) == (
        {ROOT, WORKER, *(module_path(module) for module in modules)}
        | ({CONTAINER} if CONTAINER in paths else set())
    ))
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


def unpack(layer, name, root):
    seen = set()
    total = 0
    with tarfile.open(layer, "r|gz") as archive:
        for member in archive:
            path = member.name
            require(member.isfile() and path not in seen and member.size >= 0)
            require(path in (ROOT, WORKER, CONTAINER) or (
                path.startswith(BUNDLE) and module_path(path[len(BUNDLE):]) == path
            ))
            total += member.size
            require(total <= 65 * 1024 * 1024)
            seen.add(path)
            destination = root / path
            destination.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(member) as source, destination.open("xb") as file:
                shutil.copyfileobj(source, file)
    output_files(root, name)


if __name__ == "__main__":
    if sys.argv[1] == "unpack":
        unpack(Path(sys.argv[2]), sys.argv[3], Path(sys.argv[4]))
    else:
        pack(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))
