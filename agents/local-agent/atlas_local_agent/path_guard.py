"""Path containment, traversal, .git protection, and symlink/junction guard."""

from __future__ import annotations

import ntpath
import os
import posixpath
import stat
from dataclasses import dataclass
from pathlib import Path, PurePath, PureWindowsPath

from atlas_local_agent.backend import AllowlistEntry
from atlas_local_agent.errors import AgentError

FILE_ATTRIBUTE_REPARSE_POINT = 0x0400


@dataclass(slots=True, frozen=True)
class ResolvedTarget:
    allowlist: AllowlistEntry
    canonical_root: Path
    resolved_path: Path
    relative_repo_path: str


def _looks_like_windows_path(raw: str) -> bool:
    if raw.startswith("\\\\"):
        return True
    return len(raw) >= 2 and raw[0].isascii() and raw[0].isalpha() and raw[1] == ":"


def _to_pure_path(path: Path | str) -> PurePath:
    raw = str(path)
    if os.name == "nt" or _looks_like_windows_path(raw):
        return PureWindowsPath(raw)
    return PurePath(raw)


def strip_windows_verbatim_prefix(path: Path | str) -> Path:
    """Strip Windows ``\\\\?\\`` verbatim drive prefix while rejecting UNC/device prefixes."""
    raw = str(path)
    lower = raw.lower()
    if lower.startswith("\\\\?\\unc\\") or raw.startswith("\\\\.\\"):
        raise AgentError.forbidden("UNC and Windows device paths are forbidden")
    if raw.startswith("\\\\?\\"):
        return Path(raw[4:])
    return path if isinstance(path, Path) else Path(raw)


def _strip_verbatim_str(path: Path | str) -> str:
    raw = str(path)
    lower = raw.lower()
    if lower.startswith("\\\\?\\unc\\") or raw.startswith("\\\\.\\"):
        raise AgentError.forbidden("UNC and Windows device paths are forbidden")
    if raw.startswith("\\\\?\\"):
        return raw[4:]
    return raw


def _is_verbatim_drive_path(s: str) -> bool:
    if not s.startswith("\\\\?\\"):
        return False
    rest = s[4:]
    return (
        len(rest) >= 3
        and rest[0].isascii()
        and rest[0].isalpha()
        and rest[1] == ":"
        and rest[2] in ("\\", "/")
    )


def validate_raw_path_syntax(raw: str, allow_dot_root: bool) -> None:
    """Reject null bytes, control chars, UNC/device paths, drive-relative paths, .., and .git."""
    trimmed = raw.strip()
    if not trimmed:
        raise AgentError.bad_request("Path must not be empty")

    if any(ord(ch) < 0x20 for ch in trimmed):
        raise AgentError.forbidden("Path contains null byte or control character")

    lower = trimmed.lower()
    if (
        lower.startswith("\\\\?\\unc\\")
        or trimmed.startswith("\\\\.\\")
        or trimmed.startswith("//")
    ):
        raise AgentError.forbidden("UNC and device paths are strictly forbidden")

    if trimmed.startswith("\\\\") and not _is_verbatim_drive_path(trimmed):
        raise AgentError.forbidden("UNC network paths are strictly forbidden")

    without_verbatim = trimmed[4:] if trimmed.startswith("\\\\?\\") else trimmed

    if (
        len(without_verbatim) >= 2
        and without_verbatim[0].isascii()
        and without_verbatim[0].isalpha()
        and without_verbatim[1] == ":"
        and (len(without_verbatim) < 3 or without_verbatim[2] not in ("\\", "/"))
    ):
        raise AgentError.forbidden("Drive-relative Windows paths are forbidden")

    if without_verbatim == ".":
        if allow_dot_root:
            return
        raise AgentError.forbidden("Root '.' target is not allowed for this operation")

    for segment in without_verbatim.replace("\\", "/").split("/"):
        if segment == "..":
            raise AgentError.forbidden("Path traversal '..' segment is forbidden")
        if segment.lower() == ".git":
            raise AgentError.forbidden(
                "Access to '.git' directory or metadata is strictly forbidden"
            )


def contains_git_segment(path: Path | str) -> bool:
    pure = _to_pure_path(path)
    return any(part.lower() == ".git" for part in pure.parts)


def path_is_contained_in(root: Path | str, candidate: Path | str) -> bool:
    """Compare path components case-insensitively on Windows and exact on POSIX."""
    root_str = _strip_verbatim_str(root)
    cand_str = _strip_verbatim_str(candidate)

    root_pure = _to_pure_path(root_str)
    cand_pure = _to_pure_path(cand_str)

    root_parts = root_pure.parts
    cand_parts = cand_pure.parts

    if not root_parts or len(cand_parts) < len(root_parts):
        return False

    case_insensitive = os.name == "nt" or isinstance(root_pure, PureWindowsPath)
    for r_part, c_part in zip(root_parts, cand_parts, strict=False):
        if case_insensitive:
            if r_part.lower() != c_part.lower():
                return False
        elif r_part != c_part:
            return False
    return True


def _is_relative_input(raw: str) -> bool:
    without_verbatim = raw[4:] if raw.startswith("\\\\?\\") else raw
    if without_verbatim.startswith("/") or without_verbatim.startswith("\\"):
        return False
    return not (
        len(without_verbatim) >= 2
        and without_verbatim[0].isascii()
        and without_verbatim[0].isalpha()
        and without_verbatim[1] == ":"
    )


def _normalize_relative_join(base: Path, rel: str) -> Path:
    if rel.strip() == ".":
        return base
    joined = base
    for seg in rel.replace("\\", "/").split("/"):
        if not seg or seg == ".":
            continue
        if seg == ".." or seg.lower() == ".git":
            raise AgentError.forbidden("Forbidden path segment")
        joined = joined / seg
    return joined


def _select_matching_allowlists(
    allowlists: list[AllowlistEntry],
    repository_id: str | None,
) -> list[AllowlistEntry]:
    active = [
        entry
        for entry in allowlists
        if entry.revoked_at is None
        and (repository_id is None or entry.repository_id == repository_id)
    ]
    if not active:
        raise AgentError.forbidden(
            "No active allowlisted directory matches the requested repository"
        )
    return active


def _compute_relative_repo_path(root: Path, target: Path) -> str:
    root_norm = strip_windows_verbatim_prefix(root)
    target_norm = strip_windows_verbatim_prefix(target)
    tail = target_norm.parts[len(root_norm.parts) :]
    if not tail:
        return "."
    return "/".join(tail)


def _is_symlink_or_reparse_point(path: Path, st: os.stat_result) -> bool:
    if stat.S_ISLNK(st.st_mode):
        return True
    file_attrs = getattr(st, "st_file_attributes", 0)
    if (file_attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0:
        return True
    isjunction = getattr(os.path, "isjunction", None)
    return bool(callable(isjunction) and isjunction(path))


def _lexically_normalize_absolute(path: Path) -> Path:
    """Resolve '.' and '..' lexically without touching the filesystem (casefolding on Windows)."""
    stripped = _strip_verbatim_str(path)
    if os.name == "nt" or _looks_like_windows_path(stripped):
        normalized = ntpath.normpath(stripped)
        if os.name == "nt":
            normalized = normalized.casefold()
        elif len(normalized) >= 2 and normalized[1] == ":":
            normalized = normalized[0].lower() + normalized[1:]
        return Path(normalized)
    return Path(posixpath.normpath(stripped))


def _canonicalize_existing(path: Path) -> Path:
    try:
        canon = path.resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise AgentError.forbidden(
            "Target path is outside approved directories or inaccessible"
        ) from exc
    stripped = strip_windows_verbatim_prefix(canon)
    if contains_git_segment(stripped):
        raise AgentError.forbidden("Resolved path enters protected '.git' directory")
    return stripped


def _canonicalize_allowlist_root(raw_root: str) -> Path:
    validate_raw_path_syntax(raw_root, False)
    stripped = strip_windows_verbatim_prefix(raw_root.strip())
    canonical = _canonicalize_existing(stripped)
    if not canonical.is_dir():
        raise AgentError.forbidden("Allowlisted local path is not an existing directory")
    return canonical


def _verify_containment(canonical_root: Path, resolved_target: Path) -> None:
    if contains_git_segment(resolved_target):
        raise AgentError.forbidden("Target path touches protected '.git' directory")
    if not path_is_contained_in(canonical_root, resolved_target):
        raise AgentError.forbidden("Resolved path escapes approved allowlisted directory")


def resolve_existing_path(
    allowlists: list[AllowlistEntry],
    repository_id: str | None,
    raw_target: str,
    allow_dot_root: bool,
) -> ResolvedTarget:
    """Resolve an existing file/dir inside an active allowlist, defeating symlink escapes."""
    validate_raw_path_syntax(raw_target, allow_dot_root)
    candidates = _select_matching_allowlists(allowlists, repository_id)
    trimmed = raw_target.strip()

    if _is_relative_input(trimmed):
        if repository_id is None and len(candidates) > 1:
            raise AgentError.bad_request(
                "repositoryId is required when multiple allowlisted directories are active"
            )
        entry = candidates[0]
        lexical_root = _lexically_normalize_absolute(Path(_strip_verbatim_str(entry.local_path)))
        lexical_candidate = _lexically_normalize_absolute(
            _normalize_relative_join(lexical_root, trimmed)
        )
        if not path_is_contained_in(lexical_root, lexical_candidate):
            raise AgentError.forbidden("Target path is outside approved directories")

        canonical_root = _canonicalize_allowlist_root(entry.local_path)
        candidate = _normalize_relative_join(canonical_root, trimmed)
        canonical_target = _canonicalize_existing(candidate)
        _verify_containment(canonical_root, canonical_target)
        relative_repo_path = _compute_relative_repo_path(canonical_root, canonical_target)
        return ResolvedTarget(
            allowlist=entry,
            canonical_root=canonical_root,
            resolved_path=canonical_target,
            relative_repo_path=relative_repo_path,
        )

    raw_stripped = strip_windows_verbatim_prefix(trimmed)
    lexical_target = _lexically_normalize_absolute(raw_stripped)
    lexical_candidates: list[AllowlistEntry] = []
    for entry in candidates:
        try:
            validate_raw_path_syntax(entry.local_path, False)
            lexical_root = _lexically_normalize_absolute(
                Path(_strip_verbatim_str(entry.local_path))
            )
        except AgentError:
            continue
        if path_is_contained_in(lexical_root, lexical_target):
            lexical_candidates.append(entry)

    if not lexical_candidates:
        raise AgentError.forbidden("Target path is outside approved directories")

    canonical_target = _canonicalize_existing(raw_stripped)

    for entry in lexical_candidates:
        try:
            canonical_root = _canonicalize_allowlist_root(entry.local_path)
        except AgentError:
            continue
        if path_is_contained_in(canonical_root, canonical_target):
            _verify_containment(canonical_root, canonical_target)
            relative_repo_path = _compute_relative_repo_path(canonical_root, canonical_target)
            return ResolvedTarget(
                allowlist=entry,
                canonical_root=canonical_root,
                resolved_path=canonical_target,
                relative_repo_path=relative_repo_path,
            )

    raise AgentError.forbidden("Target path is outside approved directories")


def resolve_existing_path_in_allowlist(
    entry: AllowlistEntry,
    raw_target: str,
    allow_dot_root: bool,
) -> ResolvedTarget:
    """Resolve an existing file/dir strictly inside one exact active allowlist entry."""
    if entry.revoked_at is not None:
        raise AgentError.forbidden("Allowlist entry has been revoked")
    return resolve_existing_path([entry], entry.repository_id, raw_target, allow_dot_root)


def resolve_write_target(
    allowlists: list[AllowlistEntry],
    repository_id: str | None,
    raw_target: str,
) -> ResolvedTarget:
    """Resolve a file_write target inside an active allowlist, blocking dangling links/junctions."""
    validate_raw_path_syntax(raw_target, False)
    candidates = _select_matching_allowlists(allowlists, repository_id)
    trimmed = raw_target.strip()

    if _is_relative_input(trimmed):
        if repository_id is None and len(candidates) > 1:
            raise AgentError.bad_request(
                "repositoryId is required for file_write when multiple allowlists are active"
            )
        entry = candidates[0]
        lexical_root = _lexically_normalize_absolute(Path(_strip_verbatim_str(entry.local_path)))
        lexical_candidate = _lexically_normalize_absolute(
            _normalize_relative_join(lexical_root, trimmed)
        )
        if not path_is_contained_in(lexical_root, lexical_candidate):
            raise AgentError.forbidden("Target path is outside approved directories")

        canonical_root = _canonicalize_allowlist_root(entry.local_path)
        candidate_path = _normalize_relative_join(canonical_root, trimmed)
    else:
        raw_stripped = strip_windows_verbatim_prefix(trimmed)
        lexical_target = _lexically_normalize_absolute(raw_stripped)
        lexical_candidates: list[AllowlistEntry] = []
        for item in candidates:
            try:
                validate_raw_path_syntax(item.local_path, False)
                lexical_root = _lexically_normalize_absolute(
                    Path(_strip_verbatim_str(item.local_path))
                )
            except AgentError:
                continue
            if path_is_contained_in(lexical_root, lexical_target):
                lexical_candidates.append(item)

        if not lexical_candidates:
            raise AgentError.forbidden("Target path is outside approved directories")

        matched: tuple[AllowlistEntry, Path] | None = None
        for item in lexical_candidates:
            try:
                root_canon = _canonicalize_allowlist_root(item.local_path)
            except AgentError:
                continue
            if path_is_contained_in(root_canon, raw_stripped):
                matched = (item, root_canon)
                break
        if matched is None:
            raise AgentError.forbidden("Target path is outside approved directories")
        entry, canonical_root = matched
        candidate_path = raw_stripped

    try:
        st = os.lstat(candidate_path)
    except FileNotFoundError:
        st = None
    except OSError as exc:
        raise AgentError.forbidden(
            "Target path is outside approved directories or inaccessible"
        ) from exc

    if st is not None:
        if _is_symlink_or_reparse_point(candidate_path, st):
            raise AgentError.forbidden(
                "Symlink or reparse-point targets are forbidden for file_write"
            )
        if stat.S_ISDIR(st.st_mode):
            raise AgentError.forbidden("Cannot overwrite a directory with file_write")
        canonical_target = _canonicalize_existing(candidate_path)
        _verify_containment(canonical_root, canonical_target)
        if canonical_target == canonical_root:
            raise AgentError.forbidden("Cannot overwrite allowlist root directory")
        relative_repo_path = _compute_relative_repo_path(canonical_root, canonical_target)
        return ResolvedTarget(
            allowlist=entry,
            canonical_root=canonical_root,
            resolved_path=canonical_target,
            relative_repo_path=relative_repo_path,
        )

    # Walk up to deepest existing ancestor using os.lstat (never .exists(), which follows links).
    missing_tail: list[str] = []
    probe = candidate_path
    canonical_ancestor: Path
    while True:
        try:
            anc_st = os.lstat(probe)
        except FileNotFoundError:
            file_name = probe.name
            if not file_name or file_name in (".", "..") or file_name.lower() == ".git":
                raise AgentError.forbidden("Forbidden component in new write target path") from None
            missing_tail.append(file_name)
            parent = probe.parent
            if parent == probe:
                raise AgentError.forbidden("Write target has no existing parent") from None
            probe = parent
            continue
        except OSError as exc:
            raise AgentError.forbidden(
                "Target path is outside approved directories or inaccessible"
            ) from exc

        if _is_symlink_or_reparse_point(probe, anc_st):
            raise AgentError.forbidden(
                "Symlink or reparse-point ancestor is forbidden for file_write"
            )
        canonical_ancestor = _canonicalize_existing(probe)
        if not canonical_ancestor.is_dir():
            raise AgentError.forbidden("Existing ancestor of write target is not a directory")
        break

    _verify_containment(canonical_root, canonical_ancestor)

    final_path = canonical_ancestor
    for seg in reversed(missing_tail):
        final_path = final_path / seg

    _verify_containment(canonical_root, final_path)
    if final_path == canonical_root:
        raise AgentError.forbidden("Write target must be a file inside the allowlist directory")

    relative_repo_path = _compute_relative_repo_path(canonical_root, final_path)
    return ResolvedTarget(
        allowlist=entry,
        canonical_root=canonical_root,
        resolved_path=final_path,
        relative_repo_path=relative_repo_path,
    )


def resolve_write_target_in_allowlist(
    entry: AllowlistEntry,
    raw_target: str,
) -> ResolvedTarget:
    """Resolve a file_write target strictly inside one exact active allowlist entry."""
    if entry.revoked_at is not None:
        raise AgentError.forbidden("Allowlist entry has been revoked")
    return resolve_write_target([entry], entry.repository_id, raw_target)
