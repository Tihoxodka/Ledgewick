"""A copy of what cannot be downloaded again: the memory, private/, conf.yaml and the characters that are not in git.

backup.py <folder of the server> <folder for the copies>: makes ledgewick-<day>.tar.gz and keeps the last 7. After the same 7 days a
forgotten phrase is deleted for good, so a copy never outlives "forget it". Needs only the Python of the system.
`manage.py restore` puts a copy back.
"""

from contextlib import closing
from datetime import date, datetime, timedelta
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tarfile
import tempfile

KEEP = 7
BEFORE = "before-restore-"
UPDATE = "before-update-"


def copy_database(source: Path, target: Path) -> None:
    """A plain copy of an open database may be broken, this one is whole."""
    was = sqlite3.connect(f"file:{source}?mode=ro", uri=True)
    now = sqlite3.connect(target)
    try:
        was.backup(now)
        state = now.execute("PRAGMA integrity_check").fetchone()[0]
        if state != "ok":
            raise SystemExit(f"the copy of {source.name} is broken: {state}")
    finally:
        now.close()
        was.close()


def back_up(server: Path, copies: Path, name: str = "", even_broken: bool = False) -> Path:
    os.umask(0o077)
    done = copies / f"{name or f'ledgewick-{date.today().isoformat()}'}.tar.gz"
    with tempfile.TemporaryDirectory(dir=copies, prefix=".work-") as work:
        draft = Path(work) / done.name
        with tarfile.open(draft, "w:gz") as tar:
            for file in sorted((server / "memory").glob("*.db")):
                copy = Path(work) / file.name
                try:
                    copy_database(file, copy)
                except (SystemExit, sqlite3.DatabaseError):
                    if not even_broken:
                        raise
                    shutil.copyfile(file, copy)
                tar.add(copy, f"server/memory/{file.name}")
            for name in ("private", "conf.yaml"):
                if (server / name).exists():
                    tar.add(server / name, f"server/{name}")
            for character in (server.parent / "packs" / "characters").glob("*/"):
                if character.name != "default":
                    tar.add(character, f"packs/characters/{character.name}")
        draft.replace(done)
    # The names carry the date, so the order of names is the order of days
    for old in sorted(copies.glob("ledgewick-????-??-??.tar.gz"))[:-KEEP]:
        old.unlink()
    late = datetime.now() - timedelta(days=KEEP)
    for old in (*copies.glob(f"{BEFORE}*.tar.gz"), *copies.glob(f"{UPDATE}*.tar.gz")):
        if datetime.fromtimestamp(old.stat().st_mtime) < late:
            old.unlink()
    # What an update has left that was cut off, by a power cut for example: there is a copy of the memory in it
    left = server.parent / ".update"
    if left.exists() and datetime.fromtimestamp(left.stat().st_mtime) < late:
        shutil.rmtree(left, ignore_errors=True)
    return done


def restore(copy: Path, server: Path, copies: Path) -> Path:
    """Puts a copy back while the server is stopped. What is there now is copied first; that copy is returned."""
    with tempfile.TemporaryDirectory(dir=server, prefix=".restore-") as work:
        with tarfile.open(copy) as tar:
            tar.extractall(work, filter="data")
        bases = [*Path(work, "server", "memory").glob("*.db")]
        for base in bases:  # a broken copy must not take the place of a whole memory
            with closing(sqlite3.connect(base)) as db:
                state = db.execute("PRAGMA integrity_check").fetchone()[0]
            if state != "ok":
                raise SystemExit(f"{base.name} in {copy.name} is broken: {state}")
        now = back_up(server, copies, f"{BEFORE}{datetime.now():%Y-%m-%d-%H%M%S}", even_broken=True)  # a broken memory is why one restores
        (server / "memory").mkdir(mode=0o700, exist_ok=True)
        for base in bases:
            for rest in ("-wal", "-shm"):  # the end of the present database does not belong to the old one
                (server / "memory" / f"{base.name}{rest}").unlink(missing_ok=True)
            base.replace(server / "memory" / base.name)
        kept = Path(work, "kept")
        characters = Path(work, "packs", "characters")
        for source, target in (
            (Path(work, "server", "private"), server / "private"),
            (Path(work, "server", "conf.yaml"), server / "conf.yaml"),
            *((folder, server.parent / "packs" / "characters" / folder.name) for folder in characters.glob("*/")),
        ):
            if source.exists():
                if target.exists():
                    kept.mkdir(exist_ok=True)
                    target.rename(kept / f"{len([*kept.iterdir()])}")
                source.rename(target)
    return now


if __name__ == "__main__":
    copy = back_up(Path(sys.argv[1]), Path(sys.argv[2]))
    print(f"Copied to {copy}, {copy.stat().st_size / 1e6:.1f} MB")
