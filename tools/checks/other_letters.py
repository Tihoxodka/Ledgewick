"""A made-up second language: the Russian pack written in Armenian letters. Nobody speaks it, and that is the point:

whatever still asks for Russian in the code shows up as Cyrillic in the answers or as words that are not understood.
Used by second-language.sh. The app does the same in test/texts.test.ts.
"""

from pathlib import Path
import sys

RUSSIAN = "абвгдежзийклмнопрстуфхцчшщъыьэюя"
# Both alphabets go in one row, so a range of letters in a pattern stays a range
LETTERS = {ord(r): chr(0x561 + i) for i, r in enumerate(RUSSIAN + "ё")}
LETTERS |= {ord(r.upper()): chr(0x531 + i) for i, r in enumerate(RUSSIAN + "ё")}


def rewrite(text: str) -> str:
    return text.translate(LETTERS)


def make_pack(russian: Path, other: Path) -> None:
    """All files of a pack once more, in the other letters."""
    for file in russian.rglob("*"):
        if file.is_file():
            to = other / file.relative_to(russian)
            to.parent.mkdir(parents=True, exist_ok=True)
            to.write_text(rewrite(file.read_text("utf8")), "utf8")


if __name__ == "__main__":  # other_letters.py <from> <to>: a folder or a file
    source, target = map(Path, sys.argv[1:3])
    if source.is_dir():
        make_pack(source, target)
    else:
        target.write_text(rewrite(source.read_text("utf8")), "utf8")
