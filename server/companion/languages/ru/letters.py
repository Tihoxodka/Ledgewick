"""Which language a letter or a page is in, by its letters."""

import re

_CYRILLIC = re.compile(r"[а-яА-ЯёЁ]")
_LATIN = re.compile(r"[A-Za-zåäöÅÄÖ]")


def _count(text: str) -> tuple[int, int]:
    return len(_CYRILLIC.findall(text)), len(_LATIN.findall(text))


def is_own_text(text: str) -> bool:
    own, foreign = _count(text)
    total = own + foreign
    return total > 0 and (own >= 20 and own / total >= 0.5 or total < 40 and own > foreign)


def language_of(text: str) -> str:
    own, foreign = _count(text)
    if own == 0 and foreign == 0:
        return ""
    if own >= foreign:
        return "ru"
    return "sv" if re.search(r"[åäöÅÄÖ]", text) else "en"


def is_foreign_title(title: str) -> bool:
    """Mostly Latin letters: an English or a Swedish video."""
    own, foreign = _count(title)
    return foreign >= 8 and foreign > own * 2


_COMMON_EN_WORDS = frozenset({
    "the", "and", "for", "that", "this", "with", "you", "are", "was", "were", "have", "has",
    "from", "not", "but", "what", "all", "can", "just", "like", "one", "out", "now", "here",
    "there", "they", "them", "their", "about", "into", "over", "back", "down", "good", "great",
    "goal", "ball", "city", "time", "very", "more", "some", "when", "then", "than", "well",
    "look", "know", "think", "really", "right", "going", "come", "will", "would", "could",
})
_COMMON_SV_WORDS = frozenset({
    "och", "det", "att", "som", "för", "med", "på", "är", "inte", "han", "hon", "har", "var",
    "till", "från", "mål", "boll", "bollen", "den", "ett", "men", "kan", "ska", "blir", "efter",
    "mot", "över", "under", "bra", "mycket", "igen", "också", "eller", "vid", "ner", "upp",
    "här", "där", "alla", "bara", "helt", "kommer", "spelar", "passning", "skott", "räddning",
    "målvakt", "domaren", "straff", "hörna", "frispark", "halvlek", "matchen", "laget",
})
_COMMON_LATIN_WORDS = _COMMON_EN_WORDS | _COMMON_SV_WORDS


def is_garbled(text: str) -> bool:
    """Detects Russian-biased ASR gibberish on non-Russian audio (e.g. 'Toust not aneno thing tho do')."""
    lat = len(re.findall(r"[A-Za-zÅÄÖåäö]", text))
    cyr = len(re.findall(r"[а-яА-ЯёЁ]", text))
    if lat < 18 or lat <= cyr * 2:
        return False
    words = re.findall(r"[A-Za-zÅÄÖåäö]+", text)
    if len(words) < 4:
        return False
    # Broken mid-word CamelCase joins like 'thePenolterii'
    broken_camel = sum(1 for w in words if re.search(r"[a-zåäö][A-ZÅÄÖ]", w))
    # Stray single-letter artifacts like "f Y d" or "loma.o" (excluding normal 'a'/'I'/'i'/'ö')
    stray_single = sum(1 for w in words if len(w) == 1 and w.lower() not in ("a", "i", "ö"))
    short_fragments = sum(
        1
        for w in words
        if len(w) <= 2
        and w.lower() not in (
            "a", "i", "ö", "in", "on", "to", "of", "at", "is", "it", "he", "we", "me", "my",
            "no", "so", "up", "by", "or", "as", "be", "do", "go", "if", "an", "am", "us",
            "på", "är", "en", "av", "om", "vi", "de", "nu", "ut", "så", "då", "du", "ni",
        )
    )
    known = sum(1 for w in words if w.lower() in _COMMON_LATIN_WORDS)
    known_ratio = known / len(words)
    mid_caps = sum(1 for w in words[1:] if w[0].isupper() and w.lower() != "i")
    if broken_camel >= 1 and known_ratio < 0.25:
        return True
    if stray_single >= 2 and known_ratio < 0.25:
        return True
    if mid_caps >= 3 and (mid_caps / len(words)) >= 0.25 and known_ratio < 0.30:
        return True
    if short_fragments / len(words) >= 0.20 and known_ratio < 0.25:
        return True
    if len(words) >= 6 and known_ratio < 0.12:
        return True
    return False
