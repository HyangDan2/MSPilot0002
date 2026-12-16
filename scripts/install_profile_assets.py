#!/usr/bin/env python3
"""Apply prepared profile assets to verified existing identities on the Pi."""
import argparse
import base64
import json
import os
import pwd
import sqlite3
import sys
from contextlib import ExitStack
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from agentplace import audit, get_policy, save_overlord_profile
from avatars import cleanup_avatars, decode_avatar, register_avatar
from storage import db

ACTOR = "system:profile_asset_install"


def prepare(manifest, auth_db):
    assets = json.loads(manifest.read_text())
    with sqlite3.connect(auth_db.resolve().as_uri() + "?mode=ro", uri=True) as auth:
        for asset in assets:
            if asset["kind"] == "overlord":
                row = auth.execute(
                    "SELECT username FROM accounts WHERE username=? AND enabled=1 AND role='chairman' AND is_overlord=1",
                    (asset["id"],),
                ).fetchone()
                if not row or row[0] != asset["id"]:
                    asset["blocked"] = "Server-HQ Overlord account could not be verified"
                    continue
            elif asset["kind"] != "agent":
                raise ValueError("Unsupported profile asset target")
            source = manifest.parent / Path(asset["file"]).name
            asset["image"] = decode_avatar(base64.b64encode(source.read_bytes()).decode("ascii"))
    return assets


def use_service_user(name):
    user = pwd.getpwnam(name)
    if os.geteuid() == 0 and user.pw_uid != 0:
        os.initgroups(name, user.pw_gid)
        os.setgid(user.pw_gid)
        os.setuid(user.pw_uid)
    if os.geteuid() != user.pw_uid:
        raise PermissionError("Run the installer as root or the AgentPlace service user")


def install(assets, journal):
    changes = []
    with db(immediate=True) as conn, ExitStack() as files:
        quota = int(get_policy(conn)["storage_quota_bytes"])
        for asset in assets:
            kind, key = asset["kind"], asset["id"]
            if asset.get("blocked"):
                print(f"BLOCKED {key}: {asset['blocked']}")
                continue
            if kind == "overlord":
                before = conn.execute("SELECT * FROM overlord_profiles WHERE account_username=?", (key,)).fetchone()
                names = {} if before else {"display_name": asset["name"]}
                profile, _ = save_overlord_profile(conn, files, key, names, asset["image"], True, actor=ACTOR)
                after = profile["avatar"]
            else:
                before = conn.execute("SELECT * FROM agents WHERE id=?", (key,)).fetchone()
                if not before or (before["agent_uuid"], before["display_name"], before["status"]) != (
                    asset["uuid"], asset["name"], "active",
                ):
                    print(f"BLOCKED {key}: active Agent UUID and display name do not match")
                    continue
                after = register_avatar(files, asset["image"], before["avatar"], quota)
                if after != before["avatar"]:
                    conn.execute("UPDATE agents SET avatar=? WHERE id=? AND agent_uuid=?", (after, key, asset["uuid"]))
                    audit(conn, ACTOR, "agent_avatar_update" if before["avatar"] else "agent_avatar_create", key)
            previous = before["avatar"] if before else ""
            status = "UNCHANGED" if previous == after else "APPLIED"
            if status == "APPLIED":
                changes.append({
                    "kind": kind, "key": key, "uuid": asset.get("uuid"), "original": previous,
                    "new": after, "created_overlord": before is None, "name": asset["name"],
                })
            print(f"{status} {kind} {key} {asset.get('uuid', '')} {after}".rstrip())
        # Write the recovery journal before the database commits. A rollback can
        # identify a committed change by its exact new reference.
        descriptor = os.open(journal, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w") as out:
            json.dump(changes, out)
            out.flush()
            os.fsync(out.fileno())
        conn.commit()


def finish(journal, rollback):
    entries = json.loads(journal.read_text())
    if rollback:
        with db(immediate=True) as conn:
            for entry in entries:
                key, prior, current = entry["key"], entry["original"], entry["new"]
                if entry["kind"] == "agent":
                    updated = conn.execute(
                        "UPDATE agents SET avatar=? WHERE id=? AND agent_uuid=? AND avatar=?",
                        (prior, key, entry["uuid"], current),
                    ).rowcount
                else:
                    updated = 0
                    if entry["created_overlord"]:
                        updated = conn.execute(
                            "DELETE FROM overlord_profiles WHERE account_username=? AND avatar=? "
                            "AND display_name=? AND description=''",
                            (key, current, entry["name"]),
                        ).rowcount
                    if not updated:
                        updated = conn.execute(
                            "UPDATE overlord_profiles SET avatar=? WHERE account_username=? AND avatar=?",
                            (prior, key, current),
                        ).rowcount
                if updated:
                    audit(conn, ACTOR, "profile_asset_rollback", key)
            conn.commit()
    for entry in entries:
        ref = entry["new"] if rollback else entry["original"]
        if ref:
            cleanup_avatars(ref)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["apply", "finalize", "rollback"])
    parser.add_argument("--manifest", type=Path)
    parser.add_argument("--auth-db", type=Path)
    parser.add_argument("--journal", required=True, type=Path)
    parser.add_argument("--service-user", default="hd2lab-agentplace")
    args = parser.parse_args()
    if args.action == "apply":
        if not args.manifest or not args.auth_db:
            parser.error("apply requires --manifest and --auth-db")
        assets = prepare(args.manifest, args.auth_db)
        use_service_user(args.service_user)
        install(assets, args.journal)
    else:
        use_service_user(args.service_user)
        finish(args.journal, rollback=args.action == "rollback")


if __name__ == "__main__":
    main()
