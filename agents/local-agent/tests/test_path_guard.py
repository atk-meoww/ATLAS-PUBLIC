import os
import subprocess
from pathlib import Path

import pytest

from atlas_local_agent.backend import AllowlistEntry
from atlas_local_agent.errors import AgentError
from atlas_local_agent.path_guard import (
    path_is_contained_in,
    resolve_existing_path,
    resolve_existing_path_in_allowlist,
    resolve_write_target,
    resolve_write_target_in_allowlist,
    strip_windows_verbatim_prefix,
    validate_raw_path_syntax,
)


def _make_allowlist(repo_id: str, path: Path) -> AllowlistEntry:
    return AllowlistEntry(
        id="al_1",
        workspace_id="ws_1",
        device_id="dev_1",
        repository_id=repo_id,
        local_path=str(path),
        revoked_at=None,
    )


def test_rejects_unc_device_git_and_traversal_paths() -> None:
    for bad in (
        r"\\server\share\file.txt",
        r"\\.\C:\Windows\System32",
        r"\\?\UNC\server\share",
        r"//server/share/file",
        "../outside.txt",
        ".git/hooks/pre-commit",
        r"sub\.GIT\config",
    ):
        with pytest.raises(AgentError):
            validate_raw_path_syntax(bad, False)


def test_strips_windows_verbatim_prefix_and_compares_paths() -> None:
    stripped = strip_windows_verbatim_prefix(Path(r"\\?\C:\Users\Dev\repo"))
    assert stripped == Path(r"C:\Users\Dev\repo")

    root = Path(r"\\?\C:\Users\Dev\Repo")
    child = Path(r"C:\Users\Dev\Repo\src\main.py")
    assert path_is_contained_in(root, child)

    if os.name == "nt":
        child_case = Path(r"c:\users\dev\repo\SRC\Main.py")
        assert path_is_contained_in(root, child_case)


def test_canonicalizes_deepest_existing_ancestor_for_new_write_target(tmp_path: Path) -> None:
    root = tmp_path / "ancestor"
    root.mkdir(parents=True)
    allowlist = [_make_allowlist("repo_1", root)]

    if os.name == "nt":
        target = rf"\\?\{root}\new_nested\dir\created.txt"
    else:
        target = str(root / "new_nested" / "dir" / "created.txt")

    resolved = resolve_write_target(allowlist, "repo_1", target)
    assert resolved.resolved_path.parts[-3:] == ("new_nested", "dir", "created.txt")
    assert resolved.relative_repo_path == "new_nested/dir/created.txt"


def test_blocks_outside_allowlist_and_git_hooks(tmp_path: Path) -> None:
    root = tmp_path / "inside"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    (outside / "secret.txt").write_text("top-secret", encoding="utf-8")
    git_hooks = root / ".git" / "hooks"
    git_hooks.mkdir(parents=True)
    (git_hooks / "pre-commit").write_text("echo hi", encoding="utf-8")

    allowlist = [_make_allowlist("repo_1", root)]

    with pytest.raises(AgentError):
        resolve_existing_path(allowlist, "repo_1", str(outside / "secret.txt"), False)

    with pytest.raises(AgentError):
        resolve_existing_path(allowlist, "repo_1", ".git/hooks/pre-commit", False)

    with pytest.raises(AgentError):
        resolve_write_target(allowlist, "repo_1", ".git/hooks/pre-commit")


def test_blocks_dangling_symlinks_and_junctions_in_write_target(tmp_path: Path) -> None:
    root = tmp_path / "dangling_inside"
    outside = tmp_path / "dangling_outside"
    root.mkdir()
    outside.mkdir()
    allowlist = [_make_allowlist("repo_1", root)]

    if os.name == "nt":
        vanished_outside = outside / "vanished_target"
        vanished_outside.mkdir()
        junc_path = root / "dangling_junc"
        proc = subprocess.run(
            ["cmd", "/C", "mklink", "/J", str(junc_path), str(vanished_outside)],
            capture_output=True,
            check=False,
        )
        assert proc.returncode == 0, f"mklink /J failed: {proc.stderr!r}"
        vanished_outside.rmdir()

        try:
            with pytest.raises(AgentError):
                resolve_write_target(allowlist, "repo_1", "dangling_junc/pwned.txt")
            with pytest.raises(AgentError):
                resolve_write_target(allowlist, "repo_1", "dangling_junc")
        finally:
            if os.path.lexists(junc_path):
                junc_path.rmdir()

    dangling_file_target = outside / "pwned_via_symlink.txt"
    dangling_file_link = root / "dangling_file_link.txt"
    try:
        os.symlink(dangling_file_target, dangling_file_link)
        symlink_created = True
    except OSError:
        symlink_created = False

    if symlink_created:
        try:
            with pytest.raises(AgentError):
                resolve_write_target(allowlist, "repo_1", "dangling_file_link.txt")
        finally:
            dangling_file_link.unlink(missing_ok=True)


def test_outside_paths_yield_identical_generic_error_without_errno_oracle(tmp_path: Path) -> None:
    root = tmp_path / "inside"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    existing_outside = outside / "existing_secret.txt"
    existing_outside.write_text("secret", encoding="utf-8")
    missing_outside = outside / "does_not_exist.txt"

    allowlist = [_make_allowlist("repo_1", root)]

    with pytest.raises(AgentError) as exc_existing:
        resolve_existing_path(allowlist, "repo_1", str(existing_outside), False)
    with pytest.raises(AgentError) as exc_missing:
        resolve_existing_path(allowlist, "repo_1", str(missing_outside), False)

    assert exc_existing.value.message == exc_missing.value.message
    assert "Errno" not in exc_existing.value.message
    assert "No such file" not in exc_missing.value.message

    with pytest.raises(AgentError) as w_existing:
        resolve_write_target(allowlist, "repo_1", str(existing_outside))
    with pytest.raises(AgentError) as w_missing:
        resolve_write_target(allowlist, "repo_1", str(missing_outside))

    assert w_existing.value.message == w_missing.value.message
    assert "Errno" not in w_missing.value.message


def test_resolve_in_single_allowlist_ignores_other_allowlists(tmp_path: Path) -> None:
    root_a = tmp_path / "repo_a"
    root_b = tmp_path / "repo_b"
    root_a.mkdir()
    root_b.mkdir()
    (root_b / "only_in_b.txt").write_text("b", encoding="utf-8")

    entry_a = _make_allowlist("repo_1", root_a)
    with pytest.raises(AgentError):
        resolve_existing_path_in_allowlist(entry_a, str(root_b / "only_in_b.txt"), False)
    with pytest.raises(AgentError):
        resolve_write_target_in_allowlist(entry_a, str(root_b / "new_in_b.txt"))
