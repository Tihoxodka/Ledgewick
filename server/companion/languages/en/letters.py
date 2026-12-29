"""Which language a letter or a page is in, by its letters and its smallest words."""

import re

_COMMON = {
    "en": set("the and of to is in you for that it with on are this be your have from we not or as at was will our if can".split()),
    "sv": set("och att det är som en på för med av inte den till har vi du jag ett om kan från din ditt eller ska var vill".split()),
    "de": set("und der die das ist nicht ein eine zu mit für auf den von sie wir ich ihr dem im sich auch als bei".split()),
    "fr": set("le la les et des est une un pour que vous dans nous pas sur avec du au ce votre qui plus par".split()),
    "es": set("el los las que una por con para está del se su al más como pero sus usted le esta es y en".split()),
}  # fmt: skip
SHORT = 40  # letters: too few to count words


def language_of(text: str) -> str:
    cyrillic, latin = len(re.findall("[а-яё]", text, re.IGNORECASE)), len(re.findall(r"[a-zåäöéèüß]", text, re.IGNORECASE))
    if not cyrillic and not latin:
        return ""
    if cyrillic > latin:
        return "ru"
    words = re.findall(r"[^\W\d_]+", text.casefold())
    known = {id: sum(word in common for word in words) for id, common in _COMMON.items()}
    best = max(known, key=lambda id: known[id])
    if latin >= SHORT and known[best] * 12 < len(words):
        return ""  # none of them: better to say nothing than to answer a Pole in English
    if not known[best]:
        return "sv" if re.search("[åäö]", text, re.IGNORECASE) else "en"
    return best


def is_own_text(text: str) -> bool:
    return language_of(text) == "en"


def is_foreign_title(title: str) -> bool:
    """Mostly letters that English does not have."""
    letters = re.findall(r"[^\W\d_]", title)
    return len(letters) >= 8 and sum(c.isascii() for c in letters) * 2 < len(letters)


def is_garbled(heard: str) -> bool:
    """English words in a row that do not make English: the smallest words are nearly absent."""
    words = re.findall(r"[a-z]+", heard.casefold())
    return len(words) >= 10 and sum(word in _COMMON["en"] for word in words) * 12 < len(words)
