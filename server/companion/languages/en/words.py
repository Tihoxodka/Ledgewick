"""Names and words. English has almost no endings, so there is little to do."""

import re
import unicodedata

MONTHS = "January February March April May June July August September October November December".split()
WEEKDAYS = "Monday Tuesday Wednesday Thursday Friday Saturday Sunday".split()

# "in the Netherlands", but "in Sweden"
WITH_ARTICLE = {
    "netherlands", "philippines", "bahamas", "maldives", "seychelles", "gambia", "czech republic", "dominican republic",
    "united states", "united states of america", "usa", "us", "united kingdom", "uk", "united arab emirates", "uae", "congo", "vatican",
}  # fmt: skip
CYRILLIC = str.maketrans(dict(zip("абвгдеёзийклмнопрстуфыэ", "abvgdeeziyklmnoprstufye")) | {
    "ж": "zh", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch", "ъ": "", "ь": "", "ю": "yu", "я": "ya"})  # fmt: skip


def plain(word: str) -> str:
    """The word to compare with others: without 's and with one kind of apostrophe."""
    return re.sub(r"'s\b|(?<=s)'(?=\W|$)", "", word.casefold().replace("’", "'"))


def sound(word: str) -> str:
    """Rough spelling by ear, to see "Gothenberg" in Gothenburg and "Jonkoping" in Jönköping."""
    letters = unicodedata.normalize("NFKD", plain(word).translate(CYRILLIC))
    word = "".join(c for c in letters if not unicodedata.combining(c))
    for written, heard in (("ph", "f"), ("ck", "k"), ("c", "k"), ("q", "k"), ("w", "v"), ("y", "i"), ("z", "s"), ("ee", "i"), ("ou", "u")):
        word = word.replace(written, heard)
    return re.sub(r"(.)\1", r"\1", word)


def any_case(name: str) -> str:
    """A pattern of a name, with or without marks over the letters, also as "Anna's"."""
    letters = {"ö": "[öo]", "ä": "[äa]", "å": "[åa]", "ü": "[üu]", "é": "[ée]", "ø": "[øo]", "'": "['’]"}
    return "".join(letters.get(c) or re.escape(c) for c in name.casefold()) + "(?:['’]s)?"


def in_latin(name: str) -> str:
    """A name for a talk in another language that also uses the Latin alphabet: the same."""
    return name.casefold().translate(CYRILLIC).title() if re.search("[а-яё]", name, re.IGNORECASE) else name


def in_country(name: str) -> str:
    """Sweden -> in Sweden"""
    name = name.strip()
    if not name:
        return ""
    bare = re.sub("^the ", "", name, flags=re.IGNORECASE)
    return f"in the {bare}" if bare.casefold() in WITH_ARTICLE or bare != name else f"in {name}"
