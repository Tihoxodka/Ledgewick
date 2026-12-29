"""What must not leave this computer: the filter of questions to the search.

English writes every name with a capital letter, so there is no need of a dictionary: whatever is not said by the person, not a
public name and not an ordinary first word of a question is cut out.
"""

from datetime import date, timedelta
from difflib import SequenceMatcher
from pathlib import Path
import re

from loguru import logger

from ... import user
from ...language import PACKS
from .numbers import dictated, numbers_in
from .words import MONTHS, WEEKDAYS, plain, sound

# The name and surname of the person in every alphabet, one a line. Read every time, so an edit works at once
OWN_NAMES = Path("private/my_names.txt")

# What this person adds to the list, written like it: the authorities and shops of their country. Read at the start
OWN_PUBLIC = Path("private/public_names.txt")

_LIST = (PACKS / "languages/en/public.txt").read_text("utf8")
if OWN_PUBLIC.exists():
    _LIST += "\n" + OWN_PUBLIC.read_text("utf8")


def _section(title: str) -> set[str]:
    """The words under this heading; the list of the person may have the same one."""
    blocks = [part.partition("\n")[2].split("\n#", 1)[0] for part in _LIST.split(f"# {title}")[1:]]
    return {plain(word) for block in blocks for word in block.split()}


FIRST_NAMES = _section("First names")
SHOPS = _section("Shops")
PUBLIC = {plain(word) for line in _LIST.splitlines() if not line.startswith("#") for word in line.split()} - FIRST_NAMES
PUBLIC |= {plain(name) for name in (*MONTHS, *WEEKDAYS)}
# A question or a sentence begins with them, so the capital letter says nothing
OPENERS = set(
    "a about according after all also am an and any are as at based because before between by calculate can check compare could "
    "define describe did do does during each every examples explain find for from give had has have here how i if in into is it "
    "its last latest list look may meaning more most my name near next no not of on one or our out please provide search shall should show "
    "since so some such summarize tell than that the their then there these they this those to today tomorrow translate two "
    "under until up use was we were what what's when where whether which while who who's whose whom why will with would yes "
    "yesterday you your".split()
)
# Names that are ordinary words too: in small letters they are no names
ALSO_WORDS = set(
    """will may mark rose grace faith hope joy bill frank art drew dawn summer autumn june april august jack rob sue pat grant chase
    hunter mason price young brown green white black gray grey king long short small little wood woods stone hill hills field fields
    lane ford bush bell cook baker page ray dean guy earl max gene bob carol holly ivy iris lily daisy olive pearl ruby amber crystal
    robin jay miles chip rusty sandy penny ginger melody harmony victor major judge bishop pope knight fox wolf bird fish rice bean
    banks day winter snow frost rain waters rivers lake moon star church temple hall house gates walls street park parks rich love
    best good sharp strong wise swift noble power powers case cash marks bond stock law justice christian""".split()
)
JOB = re.compile(r"(?i)\b(work(?:s|ed|ing)?|job|employ\w*|fired|laid off|hired|salary|wages?|boss|colleague|shift|position)\b")

# The private part is group 1, or the whole match when there is no group
PRIVATE_PARTS = [
    re.compile(pattern)
    for pattern in (
        r"\S+@\S+",
        r"(?i)\b[\w.]+ at \w+ dot \w+",
        r"https?://\S+",
        # Passwords, codes and keys
        r"(?i)\b(?:password|passcode|passphrase|pin\b|pin code|login|lösenord)\w*\W+(?:\w+\W+){0,2}?(\S*\d[^\s?!,]*)",
        r"(?i)^(?!.*(?:error|status|zip|area|country|dress)).*\bcode\b\D{0,25}?(\d[\d -]{2,})",
        r"\b(?:sk|pk|ghp|gho|xox\w|eyJ)[-_A-Za-z0-9]{12,}",
        r"(?a:\b(?=\w*\d)(?=\w*[A-Za-z])\w{16,})",
        # IBAN, the social security number, a Swedish personal number
        r"\b[A-Z]{2}\d{2}(?: ?[\dA-Z]{4}){3,}(?: ?[\dA-Z]{1,4})?\b",
        r"\b\d{3}-\d{2}-\d{4}\b",
        r"\b(?:19|20)?\d{6}[-+]\d{4}\b",
        # Streets, houses, flats, postal codes
        r"\b\d+\w?\s+(?:[A-Z][\w'’.-]*\s+){1,3}(?:Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Mews|Drive|Dr|Boulevard|Blvd|Court|Ct|Place|Pl|Square|Sq|Close|Crescent|Terrace|Way|Row|Gardens)\b\.?",
        r"\b(?!Wall\b|Sesame\b|Downing\b|Baker\b|Fleet\b|Oxford\b|Abbey\b|Bourbon\b)[A-Z][\w'’-]*\s+(?:Street|Road|Avenue|Lane|Mews|Boulevard|Crescent)\b(?:\s+\d+\w?)?",
        r"\b(?!Vintergatan|Järnväg|Motorväg)[A-ZÅÄÖ][\w\-]*(?:gatan|vägen|gränd|gränden|stigen|allén|backen|torget)\b(?:\s+\d+(?:\s?[A-Za-z]\b)?)?",
        r"(?i)\b(?:flat|apartment|apt\.?|suite|unit|house number|lägenhet|lgh)\s*(?:no\.?|#)?\s*\d+\w?\b",
        r"\b\d{3} \d{2}(?=\s+[A-ZÅÄÖ])",
        r"\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b",
        r"\b(?:A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY]) (\d{5}(?:-\d{4})?)\b",
        r"(?i)\b(?:zip|postal|post) ?code\D{0,12}\b([\w]{2,4} ?[\w]{2,4})\b(?=.*\d)",
    )
]  # fmt: skip
LONG_NUMBER = re.compile(r"(?<![\w.,])\+?\d(?:[  ()–\-]{0,2}\d)+")
ORDINARY_NUMBER = re.compile(r"[1-9]\d{0,2}([  ]\d{3})+|[1-9]\d*000|(1\d|20)\d\d([–-](1\d|20)\d\d)?|\d{4}-\d\d-\d\d")
# A number after these words is somebody's account, contract or case
ID_WORD = re.compile(
    r"(?i)\b(account|card|contract|case|reference|ref|claim|invoice|order|customer|client|policy|passport|licen[cs]e|booking|"
    r"member(?:ship)?|number(?! of\b)(?!\w* (?:flight|train|bus|model))|bankgiro|plusgiro|konto|ocr|ärende|personnummer)[^\d.?!]{0,25}$"
)
COUNTING = re.compile(r"(?i)how much is|calculat|comput|percent of|\d\s*[*×/+]\s*\d")
# In incognito also this: the first person, the home town, names of private people
SELF_REF = re.compile(r"(?i)\b(?:i(?!-\d)(?:['’](?:m|ve|d|ll))?|me|my|mine|myself|we(?:['’](?:re|ve|d|ll))?|us|our|ours|ourselves)\b")
_US = re.compile(r"\bUS\b")  # the country
RELATION = re.compile(
    r"(?i)\b(?:girlfriend|boyfriend|wife|husband|spouse|partner|lover|ex|friend|buddy|mate|sister|brother|mom|mum|mother|dad|father|"
    r"son|daughter|aunt|uncle|cousin|boss|manager|colleague|coworker|neighbou?r|doctor|therapist|named|called)$"
)

_own_names_cache: tuple[tuple, set[str], set[str]] | None = None


def warn_without_names() -> bool:
    """Without the file the surname would leave in questions, and nobody would notice."""
    if OWN_NAMES.is_file() and OWN_NAMES.stat().st_size:
        return False
    logger.warning(f"{OWN_NAMES} is missing or empty: the surname will not be cut out of the questions to the cloud")
    return True


def _own_names(human_name: str) -> tuple[set[str], set[str]]:
    """How the person's names are written and how they sound."""
    global _own_names_cache
    state = OWN_NAMES.stat() if OWN_NAMES.is_file() else None
    key = (str(OWN_NAMES.resolve()), state and (state.st_mtime_ns, state.st_size), human_name)
    if _own_names_cache is None or _own_names_cache[0] != key:
        names = [*(OWN_NAMES.read_text("utf-8-sig").split() if state else []), *human_name.split()]
        _own_names_cache = key, {form for name in names for form in (plain(name), f"{plain(name)}s")}, {sound(name) for name in names}
    return _own_names_cache[1:]


def _own_names_in(question: str, human_name: str) -> list[str]:
    names, sounds = _own_names(human_name)
    found = []
    for match in _words(question):
        word = match[0]
        capital = _is_name(word, _begins(question, match.start()))
        if plain(word) in names and (capital or word.islower() and plain(word) not in ALSO_WORDS):
            found.append(word)
        elif capital and len(word) > 3 and sound(word) in sounds:
            found.append(word)
    return found


def _words(text: str) -> list[re.Match]:
    return list(re.finditer(r"[^\W\d_]+(?:['’][^\W\d_]+)?", text))


def _begins(question: str, at: int) -> bool:
    """Whether a sentence begins here."""
    return not re.search(r"[^.?!\s\"“”']\s*[\"“”']?\s*$", question[:at])


def _is_name(word: str, first: bool) -> bool:
    """Whether the word may name a person, a firm or a place."""
    if word.islower() or plain(word) == "i" or re.match(r"I['’]", word):
        return False
    return not (first and plain(word).split("'")[0] in OPENERS)


def _dates_ahead() -> str:
    """Pattern of the dates from yesterday to a week ahead."""
    days = [date.today() + timedelta(days=n) for n in range(-1, 8)]
    return "|".join(
        rf"\b{d.day}(?:st|nd|rd|th)? (?:of )?{MONTHS[d.month - 1]}(?:,? {d.year})?\b|\b{MONTHS[d.month - 1]} {d.day}(?:st|nd|rd|th)?(?:,? {d.year})?\b|\b{d.isoformat()}\b"
        for d in days
    )


SOON = re.compile(rf"(?i)\b(today|tonight|tomorrow|yesterday|weekend|week|{'|'.join(WEEKDAYS)})\b")


def _from_screen(question: str, said: str, screen: str) -> list[str]:
    """Names and numbers the person did not say: they can only come from the window.

    Authorities and well-known shops are in public.txt of the pack.
    """
    heard = [m[0] for m in _words(said)]
    known = {plain(word) for word in heard}
    sounds = {sound(word) for word in heard if len(word) > 3}
    numbers = numbers_in(said)
    this_year = "|".join(str(date.today().year + n) for n in (-1, 0, 1))
    about_job = JOB.search(question)
    # Written in the window only with a capital letter: a name, even if the model has made it small
    big, small = ({m[0].casefold() for m in re.finditer(pattern, screen)} for pattern in (r"\b[A-ZÅÄÖ][^\W\d_]{2,}", r"\b[a-zåäö][^\W\d_]{2,}"))
    found = []
    if SOON.search(said):  # the model turns "tomorrow" into a date
        question = re.sub(_dates_ahead(), lambda m: " " * len(m[0]), question)
    for match in re.finditer(r"\d[\d\s.,:/–-]*\d\w*|\w[\w'’\-]*", question):
        if plain(match[0]) in PUBLIC and not (about_job and plain(match[0]) in SHOPS):
            continue
        first = _begins(question, match.start())
        if re.search(r"\d", match[0]):
            # This year is added to dates
            number = re.sub(rf"\b({this_year})\b", "", match[0])
            if numbers_in(number) - numbers:
                found.append(match[0])
            continue
        for word in filter(None, match[0].split("-")):
            if len(word) == 1 or plain(word) in known or (len(word) > 3 and sound(word) in sounds):
                continue
            if plain(word) in PUBLIC and not (about_job and plain(word) in SHOPS):
                continue
            hidden = word.islower() and word in big - small and word not in OPENERS and word in FIRST_NAMES
            if numbers_in(word) - numbers and plain(word) not in ("two", "three", "second", "third"):
                found.append(word)
            elif (_is_name(word, first) or hidden) and not any(
                SequenceMatcher(None, sound(word), one).ratio() >= 0.8 for one in sounds if one[0] == sound(word)[:1]
            ):
                found.append(word)
    return found


def personal_in(question: str) -> list[str]:
    """What is also cut out in incognito: the first person, the home town and names of private people. A famous name with a
    surname stays."""
    found = [m[0] for m in SELF_REF.finditer(question) if not _US.fullmatch(m[0])]
    found += user.home_town_in(question)
    words = _words(question)
    for i, match in enumerate(words):
        word = match[0]
        if word.islower() or plain(word) in PUBLIC:
            continue
        before, after = (words[j][0] if 0 <= j < len(words) else "" for j in (i - 1, i + 1))
        joined = after and question[match.end() : words[i + 1].start()] == " "
        if RELATION.search(before) and _is_name(word, False):
            found.append(word)
        elif plain(word) in FIRST_NAMES:
            surname = joined and after[0].isupper() and plain(after) not in FIRST_NAMES
            if not surname:
                found.append(word)
    return found


def private_in(question: str, human_name: str = "", said: str = "", screen: str = "", anonymize: bool = False) -> list[str]:
    """Parts of the question that must not leave this computer. Unknown words are fine.

    The person's name, addresses, bank data, phones, document numbers and passwords never leave. When a window was read, neither
    do names and numbers the person did not say. `anonymize` (incognito): the first person, the home town and private names too.
    """
    found = [match[match.lastindex or 0].strip() for pattern in PRIVATE_PARTS for match in pattern.finditer(question)]
    found += _own_names_in(question, human_name)
    for match in LONG_NUMBER.finditer(question):
        number = match[0]
        digits = len(re.sub(r"\D", "", number))
        year = re.fullmatch(r"(19|20)\d\d", number)
        if digits >= 4 and not year and ID_WORD.search(question[: match.start()]):
            found.append(number)
        elif digits >= 6 and not ORDINARY_NUMBER.fullmatch(number):
            if number[0] in "+0" or digits > 6 and not COUNTING.search(question):
                found.append(number)
    found += dictated(question)
    if screen:
        found += _from_screen(question, said, screen)
    if anonymize:
        found += personal_in(question)
    return list(dict.fromkeys(found))


# The question still points at something the search cannot see
_POINTS = re.compile(
    r"(?i)\b(?:(?:from|in|of|on|under|about)\s+(?:this|that|the last|the latest|the open)\s+(?:post|list|letter|e-?mail|message|channel|video|page|chat|thread|link)|"
    r"(?:about|of)\s+(?:these|those)\s+\w+|(?:information|details|more|think|know)\s+(?:about|on|of)\s+(?:them|him|her|it)\b|"
    r"who\s+(?:are|is)\s+(?:they|these|those|this|he|she)\b)"
)


def is_underspecified(question: str) -> bool:
    """Whether the question relies on the window or the talk and names nobody."""
    if not _POINTS.search(question) or re.search(r"[\"“][^\"”]{3,}[\"”]", question):
        return False
    return not any(_is_name(m[0], _begins(question, m.start())) for m in _words(question))
