import hashlib
import os
import re
import stat
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryFile
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from ..config import settings
from .analysis_workflow import analysis_conflict

_MAGIC = b'CLFENC1'
_IV_BYTES = 12


def _decrypt_if_needed(raw_bytes: bytes) -> bytes:
    if len(raw_bytes) < len(_MAGIC) + _IV_BYTES + 16 or not raw_bytes.startswith(_MAGIC):
        return raw_bytes
    hex_key = getattr(settings, 'file_encryption_key', '') or os.getenv('FILE_ENCRYPTION_KEY', '')
    if not hex_key or not re.fullmatch(r'[a-fA-F0-9]{64}', hex_key):
        raise analysis_conflict('CONTRACT_FILE_INTEGRITY_ERROR', 'FILE_ENCRYPTION_KEY is missing or invalid')
    key = bytes.fromhex(hex_key)
    iv = raw_bytes[len(_MAGIC):len(_MAGIC) + _IV_BYTES]
    ct_and_tag = raw_bytes[len(_MAGIC) + _IV_BYTES:]
    try:
        return AESGCM(key).decrypt(iv, ct_and_tag, None)
    except Exception as exc:
        raise analysis_conflict('CONTRACT_FILE_INTEGRITY_ERROR', 'The encrypted contract PDF failed authentication') from exc


@contextmanager
def verified_upload(file_path, expected_hash):
    if not expected_hash or not re.fullmatch(r'[a-fA-F0-9]{64}', expected_hash):
        raise analysis_conflict('CONTRACT_FILE_INTEGRITY_ERROR', 'The contract PDF has no valid digest')

    raw = Path(file_path)
    configured = Path(os.path.abspath(settings.upload_dir))
    # Multer can persist either a bare filename or uploads/<filename> relative to the Node process.
    upload_relative = not raw.anchor and raw.parent in (Path('.'), Path(configured.name))
    if ('..' in re.split(r'[/\\]', file_path) or not re.fullmatch(r'[a-z0-9_-][a-z0-9_.-]*\.pdf', raw.name, re.I)
            or re.match(r'^(con|prn|aux|nul|com[0-9]|lpt[0-9])\.', raw.name, re.I)
            or (raw.anchor and not raw.is_absolute())
            or (not upload_relative and Path(os.path.abspath(raw)).parent != configured)):
        raise analysis_conflict('UNSAFE_CONTRACT_FILE_PATH', 'The contract PDF is outside the upload directory')

    with TemporaryFile(mode='w+b') as snapshot:
        try:
            root = configured.resolve(strict=True)
            candidate = root / raw.name
            entry = candidate.lstat()
            if not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1:
                raise analysis_conflict('UNSAFE_CONTRACT_FILE_PATH', 'The contract PDF has an invalid storage location')
            flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_BINARY', 0)
            with os.fdopen(os.open(candidate, flags), 'rb') as source:
                opened = os.fstat(source.fileno())
                if (not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1 or not os.path.samestat(entry, opened)
                        or candidate.resolve(strict=True) != candidate):
                    raise analysis_conflict('UNSAFE_CONTRACT_FILE_PATH', 'The contract PDF has an invalid storage location')
                raw_buf = bytearray()
                remaining = opened.st_size
                while remaining:
                    chunk = source.read(min(remaining, 64 * 1024))
                    if not chunk:
                        break
                    raw_buf.extend(chunk)
                    remaining -= len(chunk)
                if remaining or source.read(1):
                    raise analysis_conflict('CONTRACT_FILE_INTEGRITY_ERROR', 'The contract PDF failed integrity verification')
                plaintext = _decrypt_if_needed(bytes(raw_buf))
                digest = hashlib.sha256(plaintext)
                if digest.hexdigest() != expected_hash.lower():
                    raise analysis_conflict('CONTRACT_FILE_INTEGRITY_ERROR', 'The contract PDF failed integrity verification')
                snapshot.write(plaintext)
        except OSError as exc:
            raise analysis_conflict('CONTRACT_FILE_UNAVAILABLE', 'The contract PDF could not be read from storage') from exc
        snapshot.seek(0)
        if snapshot.read(5) != b'%PDF-':
            raise analysis_conflict('CONTRACT_FILE_INTEGRITY_ERROR', 'The contract PDF failed integrity verification')
        snapshot.seek(0)
        yield snapshot
