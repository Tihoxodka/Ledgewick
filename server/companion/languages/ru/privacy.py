"""What must not leave this computer: the filter of questions to the search.

A language without such a filter of its own, tested on real phrases, keeps the search off.
"""

from datetime import date, timedelta
from difflib import SequenceMatcher
from pathlib import Path
import re

from loguru import logger

from ... import user
from ...language import PACKS
from .morph import MONTHS, MORPH, plain, sound
from .numbers import dictated, numbers_in

# His name and surname in both alphabets, one a line. Read every time, so an edit works at once
OWN_NAMES = Path("private/my_names.txt")

# What this person adds to the list, written like it: the authorities and shops of their country. Read at the start
OWN_PUBLIC = Path("private/public_names.txt")

_LIST = (PACKS / "languages/ru/public.txt").read_text("utf8")
if OWN_PUBLIC.exists():
    _LIST += "\n" + OWN_PUBLIC.read_text("utf8")


def _section(title: str) -> set[str]:
    """The words under this heading; the list of the person may have the same one."""
    blocks = [part.partition("\n")[2].split("\n#", 1)[0] for part in _LIST.split(f"# {title}")[1:]]
    return {plain(word) for block in blocks for word in block.split()}


HARMLESS = _section("Harmless words")
SHOPS = _section("Shops") | {"икеа", "икея", "гугл", "эппл"}
PUBLIC = {
    plain(word)
    for line in _LIST.splitlines()
    if not line.startswith("#")
    for word in line.split()
} - HARMLESS
PERSON = {"Name", "Surn", "Patr"}
SERVICE = {"PREP", "CONJ", "PRCL", "NPRO", "ADVB"}  # «Из» is also a form of «Иза»
FEW = {"один", "два", "три", "первый", "второй", "третий"}
FEW |= {"тысяча", "миллион", "миллиард"}
JOB = re.compile(
    r"\b(работ|труд|увол|сокращ|сотрудни|зарплат|начальни|должност|оклад|смен[ауе]?\b)",
    re.I,
)

# The private part is group 1, or the whole match when there is no group
PRIVATE_PARTS = [
    re.compile(pattern)
    for pattern in (
        r"\S+@\S+",
        r"(?i)\b\w+ собака \w+ точка \w+",
        r"https?://\S+",
        # Passwords, codes and keys
        r"(?i)\b(?:парол|пин\b|пин-?код|pin\b|password|lösenord|логин)\w*\W+(?:\w+\W+){0,2}?(\S*\d[^\s?!,]*)",
        r"(?i)^(?!.*(?:ошибк|телефон)).*\bкод(?:а|у|ом|е)?\b\D{0,25}?(\d[\d -]{2,})",
        r"\b(?:sk|pk|ghp|gho|xox\w|eyJ)[-_A-Za-z0-9]{12,}",
        r"(?a:\b(?=\w*\d)(?=\w*[A-Za-z])\w{16,})",
        # IBAN
        r"\b[A-Z]{2}\d{2}(?: ?[\dA-Z]{4}){3,}(?: ?[\dA-Z]{1,4})?\b",
        # Streets, houses, flats, postal codes
        r"\b(?!Vintergatan|Järnväg|Motorväg)[A-ZÅÄÖ][\w\-]*(?:gatan|vägen|gränd|gränden|stigen|allén|backen|torget)\b(?:\s+\d+(?:\s?[A-Za-z]\b)?)?",
        r"(?i)\b(?!винтергатан|норвеген)[\w\-]{2,}(?:гатан|в[еэя]ген|торгет|стиген|гренд(?:ен)?)\b(?:\s+\d+(?:\s?\w\b)?)?",
        r"\b(?:[Уу]лиц\w*|[Уу]л\.|[Пп]роспект\w*|[Пп]ереул\w*|[Бб]ульвар\w*|[Шш]оссе|[Нн]абережн\w*)\s+[А-ЯЁA-Z][\w\-]*(?:,?\s*(?:д\.|дом\w*)?\s*\d+\w?)?",
        r"\b[А-ЯЁ][\w\-]+(?:ая|ой|ую|ий|ый|ого|ом)\s+(?:улиц\w*|проспект\w*|переул\w*|бульвар\w*|шоссе|набережн\w*)(?:,?\s*(?:д\.|дом\w*)?\s*\d+\w?)?",
        r"(?i)\b(?:дом\w{0,2}|д\.|квартир\w*|кв\.|подъезд\w*|корпус\w*|lägenhet|lgh)\s*№?\s*\d+\w?\b(?!\s*(?:м\b|кв|метр|комнат|процент|тыс|млн|миллион|крон|руб|евро|год|лет))",
        r"\b\d+\w?\s+(?:[A-Z]\w+\s+){1,3}(?:Street|St|Road|Rd|Avenue|Ave|Lane|Mews|Drive)\b",
        r"\b\d{3} \d{2}(?=\s+[A-ZÅÄÖА-ЯЁ])",
        r"(?i)индекс\w*\D{0,12}\b(\d{3} ?\d{2,3})\b",
    )
]
LONG_NUMBER = re.compile(r"(?<![\w.,])\+?\d(?:[  ()–\-]{0,2}\d)+")
ORDINARY_NUMBER = re.compile(
    r"[1-9]\d{0,2}([  ]\d{3})+|[1-9]\d*000|(1\d|20)\d\d([–-](1\d|20)\d\d)?|\d{4}-\d\d-\d\d"
)
# A number after these words is somebody's account, contract or case
ID_WORD = re.compile(
    r"(?i)\b(сч[её]т|карт[аыуео]|договор|дел[оауе]\b|номер(?!\w* (?:рейс|поезд|автобус|модел))|заявк|заказ|клиент|полис|паспорт|"
    r"bankgiro|plusgiro|konto|ocr|ärende|personnummer|персон\w*)[^\d.?!]{0,25}$"
)
COUNTING = re.compile(r"(?i)сколько будет|посчита|вычисл|\d\s*[*×/+]\s*\d")
# Strict anonymization in open mode: first-person phrasing, home town, private first names
SELF_REF = re.compile(
    r"(?i)\b(?:у меня|ко мне|обо мне|со мной|со мною|для меня|при мне|на мне|по мне|"
    r"меня|мне|мной|мною|я|мой|моя|моё|мое|мои|моего|моей|моему|моим|моём|моем|моих|мою|"
    r"наш|наша|наше|наши|нашего|нашей|нашему|нашим|нашем|наших|нашу)\b"
)
RELATION = re.compile(
    r"(?i)\b(?:девушк\w*|парн\w*|парень|жен[аыуео]\w*|муж[ауео]?\b|супруг\w*|любовни\w*|"
    r"друг\w*|друз\w*|подруг\w*|сестр\w*|брат\w*|мам\w*|пап\w*|сын\w*|доч\w*|"
    r"начальни\w*|босс\w*|коллег\w*|сосед\w*|врач\w*|доктор\w*|психолог\w*)$"
)
# Common words that are also Russian first names (ignored unless after a relation word)
AMBIGUOUS_FIRST_NAMES = {
    "лев", "вера", "любовь", "надежда", "слава", "роман", "май", "март", "август",
    "роза", "лилия", "нина", "поля", "зоря", "заря", "мир", "воля", "свобода",
}


_OWN_NAMES_CACHE: tuple[tuple[str, int, int, str], set[str]] | None = None


def warn_without_names() -> bool:
    """Without the file the surname would leave in questions, and nobody would notice."""
    if OWN_NAMES.is_file() and OWN_NAMES.stat().st_size:
        return False
    logger.warning(
        f"{OWN_NAMES} is missing or empty: the surname will not be cut out of the questions to the cloud"
    )
    return True


def _own_names(human_name: str) -> set[str]:
    global _OWN_NAMES_CACHE
    try:
        st = OWN_NAMES.stat()
        key = (str(OWN_NAMES.resolve()), st.st_mtime_ns, st.st_size, human_name)
    except FileNotFoundError:
        key = (str(OWN_NAMES.resolve()), -1, -1, human_name)
    if _OWN_NAMES_CACHE is not None and _OWN_NAMES_CACHE[0] == key:
        return _OWN_NAMES_CACHE[1]
    try:
        names = OWN_NAMES.read_text("utf-8-sig").split()
    except FileNotFoundError:
        names = []
    forms = set()
    names += human_name.split()
    names += [name[:-1] + "ин" for name in names if name[-1] in "ая"]  # «Гошин»
    for name in names:
        for parse in MORPH.parse(name):
            forms |= {plain(form.word) for form in parse.lexeme}
        forms |= {plain(name), plain(name) + "s"}
    _OWN_NAMES_CACHE = (key, forms)
    return forms




def _in(words: set[str], word: str) -> bool:
    return plain(word) in words or any(
        plain(p.normal_form) in words for p in MORPH.parse(word)
    )


def _is_name(word: str, first: bool) -> bool:
    """Whether the word may name a person, a firm or a place."""
    if not re.fullmatch(r"[а-яё]+", word, re.I):
        return not word.islower()
    parses = MORPH.parse(word)
    if first and parses[0].tag.POS in SERVICE:
        return False
    if any(
        PERSON & set(p.tag.grammemes) and (p.score >= 0.01 or word[0].isupper())
        for p in parses
    ):
        return True
    return word[0].isupper() and not (first and MORPH.word_is_known(word))


SOON = re.compile(
    r"(?i)\b(сегодня|завтра|послезавтра|вчера|выходн|недел|понедельник|вторник|сред[уы]|четверг|пятниц|суббот|воскресень)"
)


def _dates_ahead() -> str:
    """Pattern of the dates from yesterday to a week ahead."""
    days = [date.today() + timedelta(days=n) for n in range(-1, 8)]
    return "|".join(
        rf"\b0?{d.day}(?: {MONTHS[d.month - 1]}|\.{d.month:02})(?:[ .]{d.year})?\b|\b{d.isoformat()}\b"
        for d in days
    )


def _from_screen(question: str, said: str) -> list[str]:
    """Names and numbers he did not say himself: they can only come from the window.

    Not a comparison with the window: the model spells names in another alphabet.
    Authorities and well-known shops are in public.txt of the pack.
    """
    heard = re.findall(r"[^\W\d_]+", said)
    lemmas = {p.normal_form for word in heard for p in MORPH.parse(word)}
    # Ordinary words are left out: many of them sound like a name
    sounds = [sound(w) for w in heard if len(w) > 3 and _is_name(w.title(), False)
              and (not MORPH.word_is_known(w) or _is_name(w, False))]  # fmt: skip
    exact = {sound(word) for word in heard}
    numbers = numbers_in(said)
    this_year = "|".join(str(date.today().year + n) for n in (-1, 0, 1))
    about_job = JOB.search(question)
    found = []
    if SOON.search(said):  # the model turns «tomorrow» into a date
        question = re.sub(_dates_ahead(), lambda m: " " * len(m[0]), question)
    for match in re.finditer(r"\d[\d\s.,:/–-]*\d\w*|\w[\w\-]*", question):
        if _in(PUBLIC, match[0]) and not (about_job and _in(SHOPS, match[0])):
            continue
        first = not re.search(r"[^.?!\s]\s*$", question[: match.start()])
        if re.search(r"\d", match[0]):
            # «Девяносто четвёртый» becomes 1994, and this year is added to dates
            number = re.sub(rf"\b({this_year}|20(?=\d\d\b)|19(?=\d\d\b))", "", match[0])
            if numbers_in(number) - numbers:
                found.append(match[0])
            continue
        for word in filter(None, match[0].split("-")):
            forms = {p.normal_form for p in MORPH.parse(word)}
            if len(word) == 1 or forms & lemmas or sound(word) in exact:
                continue
            if word.islower() and _in(HARMLESS, word):
                continue
            if not forms & FEW and numbers_in(word) - numbers:
                found.append(word)
            elif _is_name(word, first) and not any(
                SequenceMatcher(None, sound(word), known).ratio() >= 0.7
                for known in sounds
            ):
                found.append(word)
    return found


def _is_person_tag(word: str, tags: set[str]) -> bool:
    if not re.fullmatch(r"[а-яё]+", word, re.I):
        return False
    parses = MORPH.parse(word)
    if not parses:
        return False
    return any(
        tags & set(p.tag.grammemes) and (p.score >= 0.05 or word[0].isupper())
        for p in parses
    )


def personal_in(question: str) -> list[str]:
    """Extra identifying details stripped in open mode: first-person phrasing,
    home town and standalone personal first names (keeping famous Name+Surname pairs)."""
    found = [m[0] for m in SELF_REF.finditer(question)]
    found += user.home_town_in(question)
    tokens = list(re.finditer(r"[^\W\d_]+", question))
    for i, match in enumerate(tokens):
        word = match[0]
        prev = tokens[i - 1][0] if i > 0 else ""
        nxt = tokens[i + 1][0] if i + 1 < len(tokens) else ""
        if _in(PUBLIC, word) or (word.islower() and _in(HARMLESS, word)):
            continue
        after_relation = bool(prev and RELATION.search(prev))
        if after_relation and (
            word[0].isupper() or _is_person_tag(word, PERSON)
        ):
            found.append(word)
            continue
        if not re.fullmatch(r"[а-яё]+", word, re.I):
            continue
        parses = MORPH.parse(word)
        if not parses:
            continue
        first = not re.search(r"[^.?!\s]\s*$", question[: match.start()])
        if first and parses[0].tag.POS in SERVICE:
            continue
        if any(plain(p.normal_form) in AMBIGUOUS_FIRST_NAMES for p in parses):
            continue
        is_first_name = any(
            "Name" in p.tag.grammemes and (p.score >= 0.1 or word[0].isupper())
            for p in parses
        )
        # Known common noun/verb/adj in lowercase is not a person's name
        has_common_sense = any(
            not (PERSON & set(p.tag.grammemes)) and p.score >= 0.2 for p in parses
        )
        if not is_first_name or (word.islower() and has_common_sense):
            continue
        # Keep famous Name + Surname pairs (e.g. «Лев Толстой», «Мария Кюри»)
        if nxt and (_is_person_tag(nxt, {"Surn", "Patr"}) or (nxt[0].isupper() and not MORPH.word_is_known(nxt))):
            continue
        if prev and _is_person_tag(prev, {"Surn"}):
            continue
        found.append(word)
    return found


def private_in(
    question: str,
    human_name: str = "",
    said: str = "",
    screen: str = "",
    anonymize: bool = False,
) -> list[str]:
    """Parts of the question that must not leave the PC. Unknown words are fine.

    His name, addresses, bank data, phones, document numbers and passwords never
    leave. When a window was read, neither do names and numbers he did not say.
    When `anonymize` is True (open mode), first-person references, home town and
    standalone personal first names are also stripped.
    """
    found = [
        match[match.lastindex or 0].strip()
        for pattern in PRIVATE_PARTS
        for match in pattern.finditer(question)
    ]
    own = _own_names(human_name)
    found += [w for w in re.findall(r"[^\W\d_]+", question) if plain(w) in own]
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
        found += _from_screen(question, said)
    if anonymize:
        found += personal_in(question)
    return list(dict.fromkeys(found))


# Questions that still point at unseen screen/chat context ("these streamers", "from the last post")
_DEICTIC_REF = re.compile(
    r"(?i)\b(?:из\s+(?:этого|последнего|того)\s+(?:поста|списка|письма|сообщения|канала|видео)|"
    r"в\s+(?:этом|последнем|том)\s+(?:посте|списке|письме|сообщении|канале|видео)|"
    r"(?:об|про)\s+этих\s+\w+|информацию\s+о\s+них\b|подробнее\s+о\s+них\b|"
    r"что\s+(?:ты\s+)?думаешь\s+о\s+них\b|найди\s+[^.?!]{0,30}\bо\s+них\b)"
)


def is_underspecified(question: str) -> bool:
    """True when the generated question relies on unseen screen/chat pointers without naming subjects."""
    if not _DEICTIC_REF.search(question):
        return False
    # If the question also includes an explicit proper name / Latin token / quoted title, keep it
    if re.search(r"[«\"][^»\"]{3,}[»\"]", question):
        return False
    if re.search(r"\b[A-Za-z][A-Za-z0-9_.-]{2,}\b", question):
        return False
    tokens = list(re.finditer(r"[А-ЯЁа-яё]{3,}", question))
    for i, m in enumerate(tokens):
        if i == 0:
            continue
        w = m[0]
        if w[0].isupper() and not _in(PUBLIC, w):
            return False
    return True
