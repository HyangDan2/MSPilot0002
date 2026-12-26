"""AgentPlace-managed avatar files stored within the existing storage quota."""
import base64
import binascii
import io
import logging
import re
import sqlite3
import uuid
from contextlib import contextmanager

from fastapi import HTTPException
from PIL import Image, ImageOps, UnidentifiedImageError

from storage import (
    StorageQuotaExceededError,
    check_write_quota,
    db,
    get_storage_dir,
)

AVATAR_URL = "/agentplace/avatars/"
NAME = re.compile(r"[0-9a-f]{32}\.webp")
MAX_BYTES = 512 * 1024
MAX_PIXELS = 16_000_000
LOGGER = logging.getLogger(__name__)


def avatar_file(ref):
    if not isinstance(ref, str) or not ref.startswith(AVATAR_URL):
        return None
    name = ref.removeprefix(AVATAR_URL)
    root = get_storage_dir() / "avatars"
    if name.startswith("overlord/"):
        name = name.removeprefix("overlord/")
        root /= "overlord"
    return root / name if NAME.fullmatch(name) else None


def public_avatar(ref):
    path = avatar_file(ref)
    return ref if path and path.is_file() else ""


def legacy_avatar(value, current=""):
    # Keep accepting legacy profile metadata, while reserving managed image
    # references and changes to managed images for the authenticated editor.
    if (avatar_file(value) or avatar_file(current)) and value != current:
        raise HTTPException(403, {"error": "managed_avatar_requires_overlord_editor"})
    return value


def decode_avatar(value):
    if not isinstance(value, str):
        raise HTTPException(422, {"error": "invalid_avatar"})
    if len(value) > 4 * ((MAX_BYTES + 2) // 3):
        raise HTTPException(413, {"error": "avatar_too_large"})
    try:
        payload = base64.b64decode(value, validate=True)
        if len(payload) > MAX_BYTES:
            raise HTTPException(413, {"error": "avatar_too_large"})
        with Image.open(io.BytesIO(payload), formats=["JPEG", "PNG", "WEBP"]) as source:
            if source.width * source.height > MAX_PIXELS or getattr(source, "is_animated", False):
                raise HTTPException(422, {"error": "invalid_avatar_dimensions"})
            source.load()
            image = ImageOps.fit(ImageOps.exif_transpose(source).convert("RGBA"), (256, 256), Image.Resampling.LANCZOS)
            image.info.clear()
            output = io.BytesIO()
            image.save(output, "WEBP", quality=86, method=4)
            return output.getvalue()
    except (binascii.Error, UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError) as exc:
        raise HTTPException(422, {"error": "invalid_avatar_image"}) from exc


@contextmanager
def avatar_write(image, quota, *, overlord=False):
    namespace = "overlord/" if overlord else ""
    ref = AVATAR_URL + namespace + uuid.uuid4().hex + ".webp"
    path = avatar_file(ref)
    try:
        check_write_quota(quota)
    except StorageQuotaExceededError as exc:
        raise HTTPException(507, {"error": "storage_write_limit_reached"}) from exc
    created = False
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with path.open("xb") as f:
            created = True
            f.write(image)
        yield ref
    except BaseException:
        if created:
            path.unlink(missing_ok=True)
        raise


def register_avatar(files, image, current, quota, *, overlord=False):
    if image is None:
        return ""
    path = avatar_file(current)
    if path:
        try:
            if path.read_bytes() == image:
                return current
        except FileNotFoundError:
            pass
    return files.enter_context(avatar_write(image, quota, overlord=overlord))


def cleanup_avatars(ref=None):
    directory = get_storage_dir() / "avatars"
    if not directory.is_dir():
        return
    try:
        with db(immediate=True) as conn:
            retained = {row["avatar"] for row in conn.execute(
                "SELECT avatar FROM agents UNION SELECT avatar FROM overlord_profiles"
            )}
            candidates = (avatar_file(ref),) if ref is not None else (
                *directory.glob("*.webp"), *(directory / "overlord").glob("*.webp"),
            )
            for path in candidates:
                if path and NAME.fullmatch(path.name) and AVATAR_URL + path.relative_to(directory).as_posix() not in retained:
                    path.unlink(missing_ok=True)
    except (OSError, sqlite3.Error):
        LOGGER.exception("Could not clean unused AgentPlace avatar files")
