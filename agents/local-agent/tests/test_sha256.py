import hashlib
import json

from atlas_local_agent.server import compute_preview_sha256


def test_matches_fips_180_4_test_vectors() -> None:
    assert (
        hashlib.sha256(b"").hexdigest()
        == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    )
    assert (
        hashlib.sha256(b"abc").hexdigest()
        == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    )
    assert (
        hashlib.sha256(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq").hexdigest()
        == "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    )


def test_compute_preview_sha256_binds_allowlist_id_and_approved_root() -> None:
    expected_json = json.dumps(
        {
            "actionType": "FILE_WRITE",
            "allowlistId": "al_1",
            "approvedRoot": "D:\\Code\\ATLAS",
            "commandArgs": [],
            "targetPath": "src/app.ts",
            "writeContent": "export const ok = true;\n",
        },
        separators=(",", ":"),
        ensure_ascii=False,
    )
    expected_digest = hashlib.sha256(expected_json.encode("utf-8")).hexdigest()

    actual = compute_preview_sha256(
        "FILE_WRITE",
        "src\\app.ts",
        [],
        "export const ok = true;\n",
        allowlist_id="al_1",
        approved_root="D:\\Code\\ATLAS",
    )
    assert actual == expected_digest

    different_root = compute_preview_sha256(
        "FILE_WRITE",
        "src/app.ts",
        [],
        "export const ok = true;\n",
        allowlist_id="al_1",
        approved_root="D:\\Code\\OTHER",
    )
    assert different_root != actual
