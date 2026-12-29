"""An encrypted connection without anybody in between: the server makes its own certificate and a key, the app gets one code.

The code is what a person copies from the server into the app: `<address>#<code>`. It holds the fingerprint of the
certificate, so the app knows it talks with this very server, and the key, so the server knows its app.
"""

import base64
from functools import cached_property
import hashlib
import hmac
from pathlib import Path
import secrets
import ssl
import subprocess

from .config import PRIVATE

HEADER = "X-Ledgewick-Key"
FOLDER = PRIVATE / "connection"
FINGERPRINT_BYTES = 16


def _plain(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


class Pairing:
    def __init__(self, folder: Path = FOLDER):
        self.certificate, self.private_key, self._key = folder / "certificate.pem", folder / "private-key.pem", folder / "key.txt"

    def make(self) -> None:
        """Only what is missing: the apps that know the code go on working."""
        self._key.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if not (self.certificate.exists() and self.private_key.exists()):
            subprocess.run(
                ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "7300",
                 "-subj", "/CN=Ledgewick", "-keyout", str(self.private_key), "-out", str(self.certificate)],
                check=True, capture_output=True,
            )
            self.private_key.chmod(0o600)
        if not self._key.exists():
            self._key.write_text(_plain(secrets.token_bytes(16)))
            self._key.chmod(0o600)

    @cached_property
    def key(self) -> str:
        return self._key.read_text().strip()

    def code(self) -> str:
        fingerprint = hashlib.sha256(ssl.PEM_cert_to_DER_cert(self.certificate.read_text())).digest()[:FINGERPRINT_BYTES]
        return f"{_plain(fingerprint)}.{self.key}"

    def knows(self, key: str) -> bool:
        return hmac.compare_digest(key.encode(), self.key.encode())

    def for_asking(self) -> dict:
        """How this computer itself asks the server: the certificate is known, the name in it does not matter."""
        trust = ssl.create_default_context(cafile=str(self.certificate))
        trust.check_hostname = False
        return {"verify": trust, "headers": {HEADER: self.key}}
