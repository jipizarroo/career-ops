import hashlib
import importlib.metadata
import io
import json
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fetch_source(url, expected_sha256):
    request = urllib.request.Request(url, headers={"User-Agent": "career-ops-linkedin"})
    with urllib.request.urlopen(request, timeout=45) as response:
        data = response.read(25 * 1024 * 1024 + 1)
    if len(data) > 25 * 1024 * 1024:
        raise RuntimeError("fork source archive exceeds the size limit")
    if digest(data) != expected_sha256:
        raise RuntimeError("fork source archive SHA-256 mismatch")
    return data


def package_files(archive, prefix):
    files = {}
    stem = f"{prefix}/" if prefix else ""
    for name in archive.namelist():
        if not name.startswith(stem):
            continue
        relative = name[len(stem):]
        if relative.startswith("jobspy/") and not name.endswith("/"):
            files[relative] = archive.read(name)
    return files


def main():
    recipe = json.loads(Path(__file__).with_name("recipe.json").read_text(encoding="utf8"))
    distribution = importlib.metadata.distribution("python-jobspy")
    if distribution.version != recipe["wheel_version"]:
        raise RuntimeError("installed JobSpy version does not match recipe")
    source_data = fetch_source(recipe["source_url"], recipe["source_sha256"])
    with zipfile.ZipFile(io.BytesIO(source_data)) as source_zip:
        source_paths = [PurePosixPath(name) for name in source_zip.namelist()]
        package_path = next((path for path in source_paths if "jobspy" in path.parts and path.suffix == ".py"), None)
        if package_path is None:
            raise RuntimeError("fork archive does not contain the jobspy package")
        package_index = package_path.parts.index("jobspy")
        source_prefix = "/".join(package_path.parts[:package_index])
        source_files = package_files(source_zip, source_prefix)
    installed_root = Path(distribution.locate_file("jobspy")).resolve()
    installed_files = {}
    for path in installed_root.rglob("*"):
        relative = path.relative_to(installed_root)
        if not path.is_file() or "__pycache__" in relative.parts or path.suffix in {".pyc", ".pyo"}:
            continue
        installed_files[f"jobspy/{relative.as_posix()}"] = path.read_bytes()

    expected_count = recipe["wheel_package_files_verified"]
    if len(installed_files) != expected_count or set(installed_files) != set(source_files):
        raise RuntimeError("installed JobSpy and pinned fork have different package files")
    for name, installed_content in installed_files.items():
        if digest(installed_content) != digest(source_files[name]):
            raise RuntimeError(f"installed JobSpy and pinned fork differ at {name}")


if __name__ == "__main__":
    main()
