"""The learner's mistake: what he really said, what is right, and why, in simple Swedish.

Whisper spells well but mends grammar silently, VoxRex writes the sounds and mends nothing.
Gemma corrects well, but trusts the clean text and garbles the rules, so both
"what was really said" and "why" are decided here.
"""

import re
from difflib import SequenceMatcher
from pathlib import Path

from num2words import num2words

# Frequent words, github.com/hermitdave/FrequencyWords, CC-BY-SA-4.0
COUNTS = {
    word: int(count)
    for word, count in (
        line.split()
        for line in Path(__file__)
        .with_name("sv_50k.txt")
        .read_text(encoding="utf-8")
        .splitlines()
    )
}
WORDS = {word for word, count in COUNTS.items() if count >= 20}
PREPOSITIONS = {"i", "på", "av", "till", "för", "med", "om", "från", "hos", "vid"}
PREPOSITIONS |= {"åt", "än"}
# Words a learner really adds or drops
SMALL = {"att", "en", "ett", "på", "i", "av", "till", "för", "med", "om", "från", "än"}
# Learners mix these up, though they do not look alike
GROUPS = [
    {"en", "ett"},
    {"min", "mitt", "mina"},
    {"din", "ditt", "dina"},
    {"jag", "mig"},
    {"du", "dig"},
    {"sig", "mig", "dig"},
    {"vi", "oss"},
    SMALL - {"att", "en", "ett"},
    {"ingen", "inget", "inga"},
    {"har", "är"},
    {"vet", "känner"},
]
# Said the same way, so they tell nothing about grammar
NOISE = [
    {"var", "vad", "vart"},
    {"de", "det", "den", "dem", "du"},
    {"och", "att", "å"},
    {"i", "en"},
    {"ja", "jag"},
]
PRONOUNS = set("jag mig du dig han honom hon henne vi oss ni er de dem sig".split())
ADVERBS = {"också", "idag", "igår", "imorgon", "nu", "här", "där", "hemma", "ute"}
EN_ETT = set("en ett min mitt din ditt sin sitt vår vårt någon något".split())
SUBORDINATE = set("att om eftersom var vad när varför hur som därför".split())
MODAL = {"vill", "kan", "måste", "ska", "brukar", "behöver", "får", "bör"}


def _ratio(a, b) -> float:
    return SequenceMatcher(None, a, b, autojunk=False).ratio()


def _changes(a: list[str], b: list[str]) -> list[tuple[int, int, int, int]]:
    """Changed places, word by word where the number of words is the same."""
    out = []
    opcodes = SequenceMatcher(None, a, b, autojunk=False).get_opcodes()
    for op, i, j, k, m in opcodes:
        if op == "replace" and j - i == m - k:
            out += [(i + n, i + n + 1, k + n, k + n + 1) for n in range(j - i)]
        elif op != "equal":
            out.append((i, j, k, m))
    return out


def words(text: str) -> list[str]:
    text = text.lower()
    for day in ("går", "dag", "morgon", "kväll"):
        text = re.sub(rf"\bi {day}\b", f"i{day}", text)
    text = re.sub(r"\d+", lambda m: num2words(int(m[0]), lang="sv"), text)
    text = re.sub(r"[^\w ]", "", text)
    text = re.sub(r"\b(öh|eh|äh|hm|mm)\b", "", text)
    text = re.sub(r"\b(\w+)( \1\b)+", r"\1", text)  # a stumble is not a mistake
    return re.sub(
        r"\bän jag$", "än mig", " ".join(text.split())
    ).split()  # both are said


def similarity(spelled: str, sounds: str) -> float:
    """Below 0.7 the two recognizers heard another language."""
    return _ratio(" ".join(words(spelled)), " ".join(words(sounds)))


def _chosen(old: str, new: str) -> bool:
    """Is `old` another word the learner chose, and not a misspelt `new`?"""
    if any({old, new} <= group for group in NOISE):
        return False
    if old + "r" == new:  # the final r is often lost by the recognizer
        return False
    if any({old, new} <= group for group in GROUPS):
        return True
    return (
        old in WORDS
        and len(new) > 2
        and old[:2] == new[:2]
        and abs(len(old) - len(new)) <= 3
    )


def said(spelled: str, sounds: str, right: str) -> list[str] | None:
    """The learner's words in correct spelling. None: the recognizers disagree."""
    if re.search(r"\b1\b", spelled):  # en or ett?
        return None
    r, heard, v = words(right), words(spelled), words(sounds)
    heard_fits = _ratio(" ".join(v), " ".join(heard))
    if heard != r and heard_fits > max(0.85, _ratio(" ".join(v), " ".join(r))):
        return heard  # both recognizers heard the mistake
    split = []
    for w in v:  # "läsaböcker" -> "läsa böcker"
        pairs = ([x, y] for x, y in zip(r, r[1:]) if x + y == w and w not in r)
        split += next(pairs, [w])
    v = split
    if _ratio("".join(sorted(v)), "".join(sorted(r))) < 0.8:
        return None
    # First the spelling, word by word, whatever the order
    left = list(r)
    for w in v:
        if w in left:
            left.remove(w)
    for i, w in enumerate(v):
        if w not in r and left:
            best = max(left, key=lambda x: _ratio(w, x))
            if _ratio(w, best) >= 0.5 and not _chosen(w, best):
                v[i] = best
                left.remove(best)
    if sorted(v) == sorted(r):
        return v
    out = []
    matcher = SequenceMatcher(None, v, r, autojunk=False)
    for op, i, j, k, m in matcher.get_opcodes():
        old, new = v[i:j], r[k:m]
        if op == "equal" or set(old + new) <= SMALL and len(old) != len(new):
            out += old
        elif len(old) == len(new):
            out += [o if _chosen(o, n) else n for o, n in zip(old, new)]
        else:
            out += new
    return out


def explain(a: list[str], right: str) -> str:
    """The rule behind one change, an empty string when there is none to name."""
    b = words(right)
    if a == b:
        return ""
    if sorted(a) == sorted(b):
        i = next(k for k in range(len(a)) if a[k] != b[k])
        if right.strip().endswith("?"):
            return "I en fråga kommer verbet före personen."
        if "inte" in (a[i], b[i]):
            if SUBORDINATE & set(a[1:i]):
                return "Efter ord som att och eftersom kommer inte före verbet."
            return "Ordet inte kommer efter verbet."
        # "Jag undrar om du kan": the conjunction is right before and not first
        if i > 1 and a[i - 1] in SUBORDINATE:
            return "Här kommer personen först och sedan verbet."
        return "Verbet kommer på plats två."
    for i, j, k, m in _changes(a, b):  # several mistakes: the first one with a rule
        rule = _rule(a, b, i, j, k, m)
        if rule:
            return rule
    return ""


def _rule(a: list[str], b: list[str], i: int, j: int, k: int, m: int) -> str:
    old, new, before = a[i:j], b[k:m], b[k - 1] if k else ""
    if old == ["att"] and not new:
        return f"Efter {a[i - 1]} säger vi inte att." if i else ""
    if new == ["att"] and not old:
        return "Här behövs ordet att."
    if set(old + new) <= PREPOSITIONS:
        return f"Vi säger {' '.join(b[max(0, k - 1) : m + 1])}."
    if len(old) == len(new) == 1:
        o, n = old[0], new[0]
        if (o, n) in {("en", "någon"), ("ett", "något")}:
            return ""  # both are right
        if {o, n} <= EN_ETT and len(b) - k <= 3:
            thing = [w for w in b[k:] if w not in ADVERBS]
            return f"Det heter {' '.join(thing)}."
        if before in ("har", "hade") and n.endswith("t") and {o, n}.isdisjoint(EN_ETT):
            return f"Efter {before} säger vi {n}."
        if before in MODAL | {"att"} and {o, n}.isdisjoint(EN_ETT | PRONOUNS):
            return f"Efter {before} säger vi {n}, inte {o}."
        # Other pairs are usually a misheard word
        return f"Här säger vi {n}, inte {o}." if _chosen(o, n) else ""
    return ""


def with_article(phrase: str) -> str:
    """Gemma says "en kylskåp"; the list knows "kylskåpet". No article when in doubt."""
    article, _, noun = phrase.partition(" ")
    if article not in ("en", "ett") or not noun:
        return phrase
    if noun[-1] in "aeiouyåäö":
        en, ett = COUNTS.get(noun + "n", 0), COUNTS.get(noun + "t", 0)
    else:
        # nyckel -> nyckeln, fönster -> fönstret
        short = noun[:-2] + noun[-1] if noun[-2:] in ("el", "er", "en") else noun
        en = max(COUNTS.get(noun + "en", 0), COUNTS.get(short + "en", 0))
        if short != noun:
            en += COUNTS.get(noun + "n", 0)
        ett = max(COUNTS.get(noun + "et", 0), COUNTS.get(short + "et", 0))
    # "barnen" is many children, so "ett" may well have both forms
    if ett > 5 * en or (ett and article == "ett"):
        return f"ett {noun}"
    return phrase if en > 5 * ett and article == "en" else noun


def _sentences(right: str) -> list[str]:
    return [s.strip(' "”') for s in re.findall(r"[^.!?]+[.!?]*", right) if words(s)]


def correction(spelled: str, sounds: str, right: str) -> str:
    """What to say about the most important mistake, or an empty string.

    Without a rule to name it is usually a misheard phrase: on 204 wrong and 204
    right phrases this halves false corrections and loses one mistake in ten.
    """
    learner = said(spelled, sounds, right)
    whole = words(right)
    if learner is None or learner == whole:
        return ""
    # Where each sentence of the right text starts in the learner's words
    opcodes = SequenceMatcher(None, whole, learner, autojunk=False).get_opcodes()

    def place(k: int) -> int:
        for op, i, j, start, end in opcodes:
            if k < j:
                return start + k - i if op == "equal" else start
        return len(learner)

    at = 0
    for sentence in _sentences(right):
        end = at + len(words(sentence))
        rule = explain(learner[place(at) : place(end)], sentence)
        if rule:
            sentence = sentence[0].upper() + sentence[1:]
            return f"Vi säger: {sentence if sentence[-1] in '.!?' else sentence + '.'} {rule}"
        at = end
    return ""
