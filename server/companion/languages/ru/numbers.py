"""Numbers in words, for the voices and to compare texts. From digits the voice on the Mac says
something else every second time («15:00» came out as «11:13»), Silero drops them."""

import re
from decimal import Decimal

from loguru import logger
from num2words import num2words

from .morph import MONTHS, MORPH, plain

# Cases as num2words names them: n, g, d, a, i, p
CASES = {"nomn": "n", "gent": "g", "datv": "d", "accs": "a", "ablt": "i", "loct": "p"}
AFTER = {
    **dict.fromkeys(
        "с со от до из у без для около после кроме вместо против среди накануне больше меньше более менее "
        "свыше старше младше выше ниже дороже дешевле раньше позже ранее позднее".split(), "g"),
    **dict.fromkeys(("к", "ко"), "d"),
    **dict.fromkeys("в во на за через про по под".split(), "a"),
    **dict.fromkeys(("о", "об", "при"), "p"),
    **dict.fromkeys(("между", "над", "перед"), "i"),
}  # fmt: skip
UNITS = {
    "%": "процент", "°c": "градус", "°с": "градус", "°": "градус", "км": "километр", "м": "метр",
    "см": "сантиметр", "мм": "миллиметр", "кг": "килограмм", "л": "литр", "мл": "миллилитр", "ч": "час",
    "мин": "минута", "сек": "секунда", "гб": "гигабайт", "gb": "гигабайт", "мб": "мегабайт", "mb": "мегабайт",
    "₽": "рубль", "руб": "рубль", "kr": "крона", "sek": "крона", "€": "евро", "eur": "евро", "$": "доллар", "usd": "доллар",
    "тыс": "тысяча", "млн": "миллион", "млрд": "миллиард",
}  # fmt: skip
MONEY = {  # by the beginning: 1 249,50 kr, 99,90 рублей
    "kr": ("крона", "эре"), "sek": ("крона", "эре"), "крон": ("крона", "эре"), "руб": ("рубль", "копейка"), "₽": ("рубль", "копейка"),
    "€": ("евро", "цент"), "eur": ("евро", "цент"), "евро": ("евро", "цент"), "$": ("доллар", "цент"), "usd": ("доллар", "цент"),
    "долл": ("доллар", "цент"),
}  # fmt: skip
SUFFIXES = {  # 5-й, 1-го, 3-я: case and gender of the ordinal
    "й": "nm", "ый": "nm", "ий": "nm", "я": "nf", "ая": "nf", "е": "nn", "ое": "nn", "го": "gm", "ого": "gm",
    "му": "dm", "ому": "dm", "м": "pm", "ом": "pm", "ой": "gf", "ю": "af", "ую": "af",
}  # fmt: skip

CENTURY = {"век": "n", "века": "g", "веку": "d", "веком": "i", "веке": "p", "веков": "g", "веках": "p"}
# «1 сезон» is the first one, while «1 письмо» is one
NUMBERED = {"этаж", "класс", "курс", "сезон", "серия", "тур", "раунд", "канал", "квартал"}

_TIME = r"([01]?\d|2[0-4]):([0-5]\d)(?::[0-5]\d)?"
_PART = r"(?:\s+(утра|дня|вечера|ночи)\b)?"
_MONTH = rf"({'|'.join(MONTHS)})\b"
_YEAR = r"(1\d{3}|20\d{2})"
_NUMBER = r"\d{1,3}(?:[  ]\d{3})+(?!\d)|\d+"
_UNIT = "|".join(re.escape(u) for u in sorted(UNITS, key=len, reverse=True))
_NO_UNIT = rf"(?![.,]?\d|\s*(?:{_UNIT}|крон|руб|евро|долл|град|проц|раз))"


def _cardinal(n: int, case: str = "n", gender: str = "m") -> str:
    gender = gender if n % 1000 else "m"  # or it is «одна миллион крон»
    return num2words(n, lang="ru", case=case, gender=gender, animate=False)


def _ordinal(n: int, case: str, gender: str = "n", plural: bool = False) -> str:
    return num2words(
        n, lang="ru", to="ordinal", case=case, gender=gender, plural=plural, animate=False
    )  # fmt: skip


def _digits(text: str) -> str:
    """One by one: phones and codes"""
    return re.sub(r"\d", lambda d: f" {_cardinal(int(d[0]))}", text).strip()


def _word_before(m: re.Match) -> str:
    found = re.search(r"([а-яё]+)\s+$", m.string[: m.start()].lower())
    return found[1] if found else ""


def _case(m: re.Match) -> str | None:
    """What the preposition before the number asks for"""
    word = _word_before(m)
    if word == "и" and re.search(r"\bмежду\b[^.!?]{1,40}$", m.string[: m.start()].lower()):
        return "i"
    return AFTER.get(word)


def _one(n: int) -> bool:
    return n % 10 == 1 and n % 100 != 11


def _noun_after(m: re.Match, n: int) -> tuple[str | None, str, bool]:
    """Case and gender by the word after the number: «3 друзьями», «2 встречи».
    The last one: it is not counted but numbered, as «2 этаж»"""
    for word in re.findall(r"[а-яё]+", re.match(r"(?:\s+[а-яё]+){0,2}", m.string[m.end() :].lower())[0]):
        if word in ("плюс", "минус"):
            break
        parses = [p for p in MORPH.parse(word) if p.tag.POS == "NOUN" and p.score > 0.05]
        if not parses:
            continue
        nouns = [p.tag for p in parses]
        cases = {CASES.get(str(t.case)) for t in nouns}
        single = all(t.number == "sing" for t in nouns)
        numbered = single and "g" not in cases and (not _one(n) or parses[0].normal_form in NUMBERED)
        sure = len(cases) == 1 and cases <= {"d", "i", "p"} and (numbered or _one(n) == single)
        return cases.pop() if sure else None, (nouns[0].gender or "masc")[0], numbered
    return None, "m", False


def _counted(value: str, noun: str, case: str | None) -> str:
    """5 and «процент» make «пять процентов»"""
    word = next(p for p in MORPH.parse(noun) if {"sing", "nomn"} in p.tag or "Fixd" in p.tag)
    if re.search(r"[.,]", value):
        return f"{_fraction(value, case, word.tag.gender[0])} {word.inflect({'sing', 'gent'}).word}"
    n = int(re.sub(r"\s", "", value))
    if case in (None, "n", "a"):
        form = word.inflect({"accs"}) if case == "a" and _one(n) else word.make_agree_with_number(n)
    else:
        full = next(k for k, v in CASES.items() if v == case)
        form = word.inflect({"sing" if _one(n) else "plur", full})
    return f"{_cardinal(n, case or 'n', word.tag.gender[0])} {(form or word).word}"


def _money(m: re.Match) -> str:
    whole, part = next(names for start, names in MONEY.items() if m[3].lower().startswith(start))
    said = _counted(m[1], whole, _case(m))
    return said if m[2] == "00" else f"{said} {_counted(m[2], part, _case(m))}"


def _share(m: re.Match) -> str:
    """3/4 is «три четвёртых», 24/7 is «двадцать четыре на семь»"""
    a, b = int(m[1]), int(m[2])
    if not 0 < a < b <= 20:
        return f"{_cardinal(a)} на {_cardinal(b)}"
    return f"{_cardinal(a, gender='f')} {_ordinal(b, 'n', 'f') if a == 1 else _ordinal(b, 'g', plural=True)}"


def _century(m: re.Match) -> str:
    """«XX век», «в 21 веке», «XIX–XX веков»; but «2 века» and «5 веков» are counted"""
    word = m[2].lower()
    if m[1].isdigit() and (word == "веков" or word == "века" and int(m[1]) < 5):
        return m[0]
    return re.sub(r"[XVI\d]+", lambda n: _ordinal(_roman(n[0]), CENTURY[word], "m"), m[1]) + f" {m[2]}"


def _roman(text: str) -> int:
    if text.isdigit():
        return int(text)
    digits = [{"I": 1, "V": 5, "X": 10}[c] for c in text]
    return sum(-a if a < b else a for a, b in zip(digits, [*digits[1:], 0]))


def _fraction(value: str, case: str | None = None, gender: str = "m") -> str:
    whole, part = re.split(r"[.,]", value)
    if part == "5" and int(whole) == 1:
        return "полторы" if gender == "f" else "полтора"
    if part == "5" and int(whole) > 1:
        return f"{_cardinal(int(whole), case or 'n', gender)} с половиной"
    return num2words(Decimal(f"{whole}.{part}"), lang="ru")


def _clock(hour: str, minute: str, case: str, part: str | None = None) -> str:
    h, m = int(hour), int(minute)
    if h % 24 == 0 and m == 0:
        return MORPH.parse("полночь")[0].inflect({k for k, v in CASES.items() if v == case}).word
    if part and m == 0:
        words = _counted(str(h), "час", case).removeprefix("один ")
    else:
        words = _counted("1", "час", case).split()[1] if h == 1 else _cardinal(h, case)
        words += " ноль-ноль" if m == 0 else (" ноль " if m < 10 else " ") + _cardinal(m, case, "f")
    return f"{words} {part}" if part else words


def _dates(m: re.Match) -> str:
    case = AFTER.get(_word_before(m)) or (
        "n" if _word_before(m) in ("сегодня", "завтра", "послезавтра", "вчера", "уже") else "g"
    )
    return re.sub(r"\d+", lambda d: _ordinal(int(d[0]), case), m[0])


def _short_date(m: re.Match) -> str:
    """24.12.2026, 2026-12-24, 24.12 and 24/12"""
    day, month, year = m[1], m[2], m[3] if m.re.groups > 2 else None
    if len(day) == 4:
        day, year = year, day
    if not (1 <= int(day) <= 31 and 1 <= int(month) <= 12) or m[0] == "24/7":
        return m[0]
    said = f"{_ordinal(int(day), AFTER.get(_word_before(m)) or 'g')} {MONTHS[int(month) - 1]}"
    return f"{said} {_ordinal(int(year), 'g', 'm')} года" if year else said


def _year(m: re.Match) -> str:
    word = "году" if m[2] == "г." and _case(m) == "a" else "года" if m[2] == "г." else m[2]
    inside = _word_before(m) in ("в", "во", "о", "об", "при")
    case = {"год": "n", "года": "g", "году": "p" if inside else "d", "годом": "i", "годе": "p"}[word]
    return f"{_ordinal(int(m[1]), case, 'm')} {word}"


def _suffixed(m: re.Match) -> str:
    n, end = int(m[1]), m[2].lower()
    if end == "х":  # 2-х дней, 90-х годов
        return _ordinal(n, "g", plural=True) if n >= 10 and n % 10 == 0 else _cardinal(n, "g")
    if end in ("ти", "ми", "мя"):
        return _cardinal(n, "g" if end == "ти" else "i")
    if end == "е" and n >= 10 and n % 10 == 0:
        return _ordinal(n, "n", plural=True)
    case, gender = SUFFIXES[end]
    if end == "й" and _noun_after(m, 1)[1] == "f":  # на 67-й минуте
        case, gender = "g", "f"
    return _ordinal(n, case, gender)


def _integer(m: re.Match) -> str:
    n = int(re.sub(r"\s", "", m[0]))
    code = _word_before(m).startswith(("код", "пин", "номер", "телефон", "парол"))
    if (len(m[0]) > 1 and m[0][0] == "0") or n >= 10**9 or (code and len(m[0]) >= 4):
        return _digits(m[0])
    case, gender, numbered = _noun_after(m, n)
    say = _ordinal if numbered else _cardinal
    return say(n, case or _case(m) or "n", gender)


def _phone(m: re.Match) -> str:
    if len(re.sub(r"\D", "", m[0])) < 9 or re.fullmatch(r"\d{1,3}(?: \d{3})+", m[0]):
        return m[0]
    return ("плюс " if m[0][0] == "+" else "") + ", ".join(map(_digits, re.findall(r"\d+", m[0])))


RULES: list[tuple[str, object]] = [
    (r"(?m)^\s*(\d{1,2})[.)]\s+(?=\S)", lambda m: f"{_ordinal(int(m[1]), 'n').capitalize()}: "),
    (r"\+?\d[\d\s()-]{7,}\d", _phone),
    (r"(?-i:\b((?:[XVI]+|\d{1,2})(?:(?:\s*[-–—]\s*|\s+и\s+)(?:[XVI]+|\d{1,2}))?))\s+(век(?:а|у|ом|е|ов|ах)?)\b", _century),
    (r"[№#]\s*(?=\d)", "номер "),
    # Time: «10:30–11:00», «3:00 дня», «в 15:00», «в 15.30»
    (rf"(?:\b(?:в|с|со)\s+)?\b{_TIME}\s*[-–—]\s*{_TIME}\b", lambda m: f"с {_clock(m[1], m[2], 'g')} до {_clock(m[3], m[4], 'g')}"),
    (rf"\b{_TIME}\b{_PART}", lambda m: _clock(m[1], m[2], _case(m) or "n", m[3])),
    (rf"(?<=\bв )([01]?\d|2[0-3])\.([0-5]\d)\b{_NO_UNIT}", lambda m: _clock(m[1], m[2], "a")),
    (r"(?:(?<=\bс )|(?<=\bк )|(?<=\bдо )|(?<=\bпосле ))([01]?\d|2[0-3])\.(00|1[3-9]|[2-5]\d)\b" + _NO_UNIT, lambda m: _clock(m[1], m[2], _case(m))),
    # Dates and years
    (r"\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b(?:\s*г(?:ода|\.))?", _short_date),
    (r"\b(\d{4})-(\d\d)-(\d\d)\b", _short_date),
    (rf"\bс\s+(\d{{1,2}})\s*(?:по|до|[-–—])\s*(\d{{1,2}})\s+(?={_MONTH})", lambda m: f"с {_ordinal(int(m[1]), 'g')} по {_ordinal(int(m[2]), 'a')} "),
    (rf"\b(\d{{1,2}})\s*[-–—]\s*(\d{{1,2}})\s+(?={_MONTH})", lambda m: f"с {_ordinal(int(m[1]), 'g')} по {_ordinal(int(m[2]), 'a')} "),
    (rf"\b(?:\d{{1,2}}(?:\s*,\s*|\s+(?:и|или)\s+))*\d{{1,2}}\s+{_MONTH}", _dates),
    (rf"{_MONTH}\s+{_YEAR}\b(?:\s*г(?:ода\b|\.))?", lambda m: f"{m[1]} {_ordinal(int(m[2]), 'g', 'm')} года"),
    (rf"\b{_YEAR}\s*(год(?:а|у|ом|е)?\b|г\.)", _year),
    (rf"(?<=\bв ){_YEAR}(?=[.,!?;:)»]|\s*$)", lambda m: _ordinal(int(m[1]), "p", "m")),
    (r"\b(\d+)-(ый|ий|ая|ое|ого|ому|ом|ой|ую|го|му|ти|ми|мя|й|я|е|м|ю|х)\b", _suffixed),
    (r"\b1\s+(?=час[ау]?\s+(?:дня|ночи))", ""),
    # Signs, money and measures
    (r"(?<=\d)\s*км/ч\b", " км в час"),
    (r"(?<=\d)\s*м/с\b", " м в секунду"),
    (r"\b(1[3-9]|2\d|3[01])/(\d{1,2})\b", _short_date),
    (r"\b(\d+)/(\d+)\b", _share),
    (r"(?:\bпримерно\s+)?[~≈]\s*(?=\d)", "примерно "),
    (r"(?<=\d)\s*\+\s*(?=\d)", " плюс "),
    (r"(?<=\d)\s*=\s*(?=\d)", " равно "),
    (r"(?<=\d)\s*[×*]\s*(?=\d)", " умножить на "),
    (r"(?<!\S)[-−](?=\d)", "минус "),
    (r"(?<!\S)\+(?=\d)", "плюс "),
    (r"([$€₽])\s*(\d+(?:[.,]\d+)?)", r"\2 \1"),
    (rf"\b({_NUMBER})[.,](\d\d)\s*(kr|sek|eur|usd|[€$₽]|крон[аы]?|руб(?:л[а-яё]+)?|евро|доллар[а-яё]*)(?![а-яёa-z])", _money),
    (rf"\b((?:{_NUMBER})(?:[.,]\d+)?)\s*({_UNIT})(?![а-яёa-z])\.?(?=(\s+[а-яё])?)", lambda m: _counted(m[1], UNITS[m[2].lower()], _case(m)) + ("" if m[3] or not m[0].endswith(".") else ".")),
    # 45.8.2 and «macOS 26.3» are versions, 3,5 is a fraction
    (r"\d+(?:\.\d+){2,}", lambda m: " точка ".join(_cardinal(int(x)) for x in m[0].split("."))),
    (r"(?:(?<=[A-Za-z][ -])|(?<=\bверси[яюи] ))(\d+)\.(\d+)\b", lambda m: f"{_cardinal(int(m[1]))} точка {_cardinal(int(m[2]))}"),
    (rf"\b(\d{{1,2}})\.(0[1-9]|1[0-2])\b{_NO_UNIT}", _short_date),
    (r"\b\d+[.,]\d+\b", lambda m: _fraction(m[0], _case(m), _noun_after(m, 2)[1])),
    (r"(?<=[A-Za-zА-Яа-яЁё])(?=\d)|(?<=\d)(?=[A-Za-zА-Яа-яЁё])", " "),
    (rf"({_NUMBER})\s*[-–—]\s*({_NUMBER})", lambda m: "-".join(_cardinal(int(re.sub(r"\s", "", x)), _case(m) or "n") for x in (m[1], m[2]))),
    (r"(?<=\d):(?=\d)", " "),
    (_NUMBER, _integer),
]  # fmt: skip
_RULES = [(re.compile(rule, re.IGNORECASE), said) for rule, said in RULES]


def say_numbers(text: str) -> str:
    """The same sentence without digits, as people say it aloud."""
    if not re.search(r"\d", text):
        return text
    said = text
    try:
        for rule, how in _RULES:
            said = rule.sub(how, said)
    except Exception as e:  # an odd number must not leave her without a voice
        logger.warning(f"Numbers were put into words the simple way: {e!r}")
        said = re.sub(r"\d+", lambda m: num2words(int(m[0]), lang="ru"), text)
    return said


# --- Numbers written as words ---


def _ordinals() -> dict[str, str]:
    numbers = [*range(2, 20), *range(20, 100, 10), *range(100, 1000, 100), 1000]
    return {
        plain(num2words(n, lang="ru", to="ordinal")): plain(num2words(n, lang="ru"))
        for n in numbers
    }


ORDINALS = _ordinals()
VALUES = {
    num2words(n, lang="ru"): n
    for n in [*range(0, 20), *range(20, 100, 10), *range(100, 1000, 100)]
}


def numbers_in(text: str) -> set[str]:
    """Number words of the text, in digits or not, without endings."""
    text = re.sub(r"(?<=\d)[\s ](?=\d{3}\b)", "", text)
    text = re.sub(
        r"\d+", lambda m: f" {num2words(int(m[0]), lang='ru')} ", text.casefold()
    )
    found = set()
    for word in re.findall(r"[а-яё]+", text):
        parse = MORPH.parse(word)[0]
        form = plain(parse.normal_form)
        if {"NUMR", "Anum"} & set(parse.tag.grammemes) or form in (
            "тысяча",
            "миллион",
            "миллиард",
        ):
            found.add(form)
    # Tenths and hundredths are names of fractions here; leading zero in phones (020-...) is spoken as «ноль»
    found -= {"ноль", "один", "первый", "десятый", "сотый"}
    return {ORDINALS.get(form, form) for form in found}


def dictated(question: str) -> list[str]:
    """Runs of number words that are not one number: «семь три пять пять ноль»."""
    found, run, last, breaks = [], [], 0, 0
    for match in [*re.finditer(r"[^\W\d_]+", question), None]:
        word = match and plain(match[0])
        forms = {p.normal_form for p in MORPH.parse(word)} if word else set()
        value = next((VALUES[form] for form in forms if form in VALUES), None)
        if value is None:
            if breaks >= 2:
                found.append(question[run[0].start() : run[-1].end()])
            run, last, breaks = [], 0, 0
            continue
        # After «сорок» only a unit continues the number, after a unit nothing does
        room = 1000 if not run else 100 if last >= 100 else 10 if last >= 20 else 0
        breaks += value >= room
        run.append(match)
        last = value
    return found


_PARTS_OF_HOUR = [  # before the numbers: «полтора» is not one of them
    (r"\bполчас(?:а|ика)\b|\bпол\s+часа\b", "30 минут"),
    (r"\bполтора\s+часа\b|\bчас\w*\s+с\s+половиной\b", "90 минут"),
    (r"\bчетверть\s+часа\b", "15 минут"),
    (r"\bполторы\s+минуты\b", "90 секунд"),
    (r"\b(?:полминуты|пол\s+минуты)\b", "30 секунд"),
]


def in_digits(text: str) -> str:
    """Numbers said in words, in digits: «двадцать пять минут» is «25 минут», «полчаса» is «30 минут»."""
    said = re.sub(
        r"(?i)\b([а-яё]+)\s+час\w*\s+с\s+половиной\b",
        lambda m: f"{_value(m[1])} час 30 минут" if _value(m[1]) else m[0], text,
    )
    for part, minutes in _PARTS_OF_HOUR:
        said = re.sub(part, minutes, said, flags=re.IGNORECASE)
    pieces, last = [], None  # last: the value the next word may be added to
    for word in re.findall(r"[^\W\d_]+|[\W\d_]+", said):
        value = _value(word) if word[0].isalpha() else None
        if value is not None and last and pieces[-1].isspace() and (last >= 100 > value or 100 > last >= 20 and 0 < value < 10):
            pieces[-2:] = [str(last + value)]
            last += value
        else:
            pieces.append(word if value is None else str(value))
            last = value if value is not None else last if word.isspace() else None
    return "".join(pieces)


def _value(word: str) -> int | None:
    return next((VALUES[p.normal_form] for p in MORPH.parse(word.lower()) if p.normal_form in VALUES), None)


MEASURES = {  # as in a list of ingredients: an adjective, a noun
    r"ст(?:ол)?\.?\s?л(?:ож(?:ки|ка|ек)?)?": ("столовая", "ложка"), r"ч(?:айн)?\.?\s?л(?:ож(?:ки|ка|ек)?)?": ("чайная", "ложка"),
    r"гр?": ("", "грамм"), r"кг": ("", "килограмм"), r"мл": ("", "миллилитр"), r"л": ("", "литр"),
    r"шт": ("", "штука"), r"зуб": ("", "зубчик"), r"стак": ("", "стакан"), r"щеп": ("", "щепотка"), r"пуч": ("", "пучок"),
}  # fmt: skip


def measures(text: str) -> str:
    """«2 ст. л.» is «2 столовые ложки», «600 г» is «600 граммов»."""
    for short, names in MEASURES.items():

        def full(m: re.Match, names=names) -> str:
            words = [next(p for p in MORPH.parse(name) if {"nomn", "sing"} in p.tag) for name in names if name]
            if re.search(r"[.,/]", m[1]):
                said = [w.inflect({"gent", "sing"}) for w in words]
            else:
                said = [w.make_agree_with_number(int(m[1])) for w in words]
                if int(m[1]) % 10 in (2, 3, 4) and int(m[1]) % 100 not in (12, 13, 14) and len(words) == 2:
                    said[0] = words[0].inflect({"nomn", "plur"})
            return " ".join([m[1], *(form.word for form in said)])

        text = re.sub(rf"(?i)(\d+(?:[.,/]\d+)?)\s*{short}(?![а-яё])\.?", full, text)
    return text


def counted(n: int, forms: list[str]) -> str:
    """1 минута, 2 минуты, 5 минут"""
    few = n % 10 in (2, 3, 4) and n % 100 not in (12, 13, 14)
    return f"{n} {forms[0 if n % 10 == 1 and n % 100 != 11 else 1 if few else 2]}"
