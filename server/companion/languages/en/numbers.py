"""Numbers in words, for the voices and to compare texts. A voice reads «15:00» or «1,250» differently every second time."""

import re

from loguru import logger
from num2words import num2words

from .words import MONTHS, plain

UNITS = {  # one, many
    "%": ("percent", "percent"), "°c": ("degree Celsius", "degrees Celsius"), "°f": ("degree Fahrenheit", "degrees Fahrenheit"),
    "°": ("degree", "degrees"), "km/h": ("kilometre an hour", "kilometres an hour"), "mph": ("mile an hour", "miles an hour"),
    "m/s": ("metre a second", "metres a second"), "km": ("kilometre", "kilometres"), "m": ("metre", "metres"),
    "cm": ("centimetre", "centimetres"), "mm": ("millimetre", "millimetres"), "kg": ("kilogram", "kilograms"), "g": ("gram", "grams"),
    "mg": ("milligram", "milligrams"), "l": ("litre", "litres"), "ml": ("millilitre", "millilitres"), "h": ("hour", "hours"),
    "hrs": ("hour", "hours"), "min": ("minute", "minutes"), "mins": ("minute", "minutes"), "sec": ("second", "seconds"),
    "gb": ("gigabyte", "gigabytes"), "mb": ("megabyte", "megabytes"), "tb": ("terabyte", "terabytes"), "kwh": ("kilowatt hour", "kilowatt hours"),
    "lb": ("pound", "pounds"), "lbs": ("pound", "pounds"), "ft": ("foot", "feet"), "mi": ("mile", "miles"), "oz": ("ounce", "ounces"),
}  # fmt: skip
MONEY = {  # one, many and the small coins, one and many
    **dict.fromkeys(("$", "usd"), ("dollar", "dollars", "cent", "cents")),
    **dict.fromkeys(("€", "eur"), ("euro", "euros", "cent", "cents")),
    **dict.fromkeys(("£", "gbp"), ("pound", "pounds", "penny", "pence")),
    **dict.fromkeys(("kr", "sek"), ("krona", "kronor", "öre", "öre")),
}  # fmt: skip
LARGE = {"k": "thousand", "m": "million", "mn": "million", "bn": "billion", "thousand": "thousand", "million": "million", "billion": "billion"}
SHORT_MONTHS = {**{month[:3]: month for month in MONTHS}, "Sept": "September"}
FRACTIONS = {2: ("half", "halves"), 4: ("quarter", "quarters")}
# A number of four digits after these words is a year
BEFORE_YEAR = "in since until till by from of before after during around year early late mid".split()

_NUMBER = r"[1-9]\d{0,2}(?:[,  ]\d{3})+(?!\d)|\d+"  # also 5 120, as Swedish letters have it
_AMOUNT = rf"(?:{_NUMBER})(?:\.\d+)?"
_UNIT = "|".join(re.escape(u) for u in sorted(UNITS, key=len, reverse=True))
_MONTH = rf"(?-i:({'|'.join([*MONTHS, *sorted(SHORT_MONTHS, key=len, reverse=True)])})\b\.?)"
_YEAR = r"(1\d{3}|20\d{2})"
_TH = r"(?:st|nd|rd|th)?"


def _cardinal(n: int) -> str:
    return num2words(n, lang="en").replace(",", "")


def _ordinal(n: int) -> str:
    return num2words(n, lang="en", to="ordinal").replace(",", "")


def _year(n: int) -> str:
    return num2words(n, lang="en", to="year")


def _whole(text: str) -> int:
    return int(re.sub(r"\D", "", text))


def _digits(text: str) -> str:
    """One by one: phones and codes"""
    return re.sub(r"\d", lambda d: f" {_cardinal(int(d[0]))}", text).strip()


def _amount(text: str) -> str:
    """1,250 or 3.14"""
    whole, _, part = text.partition(".")
    return _cardinal(_whole(whole)) + (f" point {_digits(part)}" if part else "")


def _word_before(m: re.Match) -> str:
    found = re.search(r"([a-z]+)\s+$", m.string[: m.start()].lower())
    return found[1] if found else ""


def _phone(m: re.Match) -> str:
    if len(re.sub(r"\D", "", m[0])) < 9 or re.fullmatch(r"\d{1,3}(?:[ ,]\d{3})+", m[0]):
        return m[0]
    return ("plus " if m[0][0] == "+" else "") + ", ".join(map(_digits, re.findall(r"\d+", m[0])))


def _clock(m: re.Match) -> str:
    """15:00, 9:30, 09:05, 3:15 PM, 8:00 in the evening"""
    hour, minute, half = int(m[1]), int(m[2]), (m[3] or "").lower()[:1]
    told = bool(re.match(r"\s*(?:in the (?:morning|afternoon|evening)|at night|tonight|o'?clock)\b", m.string[m.end() :], re.IGNORECASE))
    if minute == 0 and (hour % 24 == 0 or hour == 12) and not told and (not half or hour == 12):
        return "midnight" if hour % 24 == 0 or half == "a" else "noon"
    if not half and not told and (hour > 12 or hour == 0 or m[1][0] == "0"):
        half = "p" if 12 < hour < 24 else "a"
    said = _cardinal(hour % 12 or 12)
    if minute:
        said += f" oh {_cardinal(minute)}" if minute < 10 else f" {_cardinal(minute)}"
    elif not half and not told:
        said += " o'clock"
    return f"{said} {half}.m." if half else said


def _hour(m: re.Match) -> str:
    """3 PM, 10-11 am"""
    first = f"{_cardinal(int(m[1]))} to " if m[1] else ""
    return f"{first}{_cardinal(int(m[2]))} {m[3].lower()[0]}.m."


def _end(m: re.Match, said: str) -> str:
    """The dot of "p.m." or "kr." may also have been the end of the sentence."""
    return said + ("." if m[0].endswith(".") and not said.endswith(".") and re.match(r"\s*$|\s+[A-Z]", m.string[m.end() :]) else "")


def _month(name: str) -> str:
    return SHORT_MONTHS.get(name, name)


def _numbers_of_days(text: str) -> str:
    text = re.sub(r"\s*[-–—]\s*", " to ", text)
    return re.sub(rf"(\d+){_TH}", lambda d: _ordinal(int(d[1])), text)


def _day_first(m: re.Match) -> str:
    """24 December 2026, the 24th of December, 24-26 December"""
    the = "" if _word_before(m) == "the" else "the "
    year = f" {_year(int(m[3]))}" if m[3] else ""
    return f"{the}{_numbers_of_days(m[1])} of {_month(m[2])}{year}"


def _month_first(m: re.Match) -> str:
    """December 24, 2026"""
    return f"{_month(m[1])} {_numbers_of_days(m[2])}" + (f", {_year(int(m[3]))}" if m[3] else "")


def _short_date(m: re.Match) -> str:
    """24.12.2026, 24/12/2026, 12/24/2026 and 2026-12-24"""
    a, b, c = (int(m[i]) for i in (1, 2, 3))
    if len(m[1]) == 4:
        year, month, day = a, b, c
    elif "/" in m[0] and a <= 12:
        if b <= 12 and a != b:  # nobody knows which is the month
            return f"{_cardinal(a)} slash {_cardinal(b)} {_year(c)}"
        month, day, year = a, b, c
    else:
        day, month, year = a, b, c
    if not (1 <= day <= 31 and 1 <= month <= 12):
        return m[0]
    return f"{MONTHS[month - 1]} {_ordinal(day)}, {_year(year)}"


def _money(sign: str, amount: str, large: str | None) -> str:
    one, many, coin, coins = MONEY[sign.lower()]
    if large:
        return f"{_amount(amount)} {LARGE[large.lower()]} {many}"
    whole, _, part = amount.partition(".")
    said = f"{_cardinal(_whole(whole))} {one if _whole(whole) == 1 else many}"
    if not part or not int(part):
        return said
    small = int(part.ljust(2, "0")[:2])
    return f"{said} and {_cardinal(small)} {coin if small == 1 else coins}"


def _measure(m: re.Match) -> str:
    one, many = UNITS[m[2].lower()]
    kind = _word_before(m) in ("a", "an") and re.match(r"\s+[a-z]", m.string[m.end() :])  # a five kilometre run
    return f"{_amount(m[1])} {one if m[1] == '1' or kind else many}"


def _share(m: re.Match) -> str:
    """3/4 is "three quarters", 50/50 is "fifty fifty" """
    a, b = int(m[1]), int(m[2])
    if (a, b) == (24, 7):
        return "twenty-four seven"
    if not 0 < a < b <= 20:
        return f"{_cardinal(a)} {'' if a == b else 'out of '}{_cardinal(b)}"
    one, many = FRACTIONS.get(b, (_ordinal(b), f"{_ordinal(b)}s"))
    return f"{_cardinal(a)} {one if a == 1 else many}"


def _decade(m: re.Match) -> str:
    """1990s, the 90s"""
    said = _year(int(m[1])) if len(m[1]) == 4 else _cardinal(int(m[1]))
    return f"{said[:-1]}ies" if said.endswith("y") else f"{said}s"


def _integer(m: re.Match) -> str:
    n, before = _whole(m[0]), _word_before(m)
    code = before in ("code", "pin", "password", "phone")
    if (len(m[0]) > 1 and m[0][0] == "0") or n >= 10**12 or (code and len(m[0]) >= 4):
        return _digits(m[0])
    if len(m[0]) == 4 and (m[0][:2] in ("19", "20") or n > 1100 and before in BEFORE_YEAR) and n % 1000 <= 999 and n < 2100:
        return _year(n)
    # RTX 4070 is "forty seventy"
    if len(m[0]) == 4 and re.search(r"\b[A-Z]{2,}\s*$", m.string[: m.start()]) and n % 100 >= 10:
        return f"{_cardinal(n // 100)} {_cardinal(n % 100)}"
    return _cardinal(n)


_HALF = r"(?:\s?([ap])\.?m\b\.?)"
RULES: list[tuple[str, object]] = [
    (r"(?m)^\s*(\d{1,2})[.)]\s+(?=\S)", lambda m: f"{_ordinal(int(m[1])).capitalize()}: "),
    (r"\+?\d[\d ()-]{7,}\d", _phone),
    (r"#\s*(?=\d)|\bNo\.\s*(?=\d)", "number "),
    # Time
    (r"\b(?:(\d{1,2})\s*[-–—]\s*)?(1[0-2]|[1-9])\s?([ap]\.?m\b\.?)", lambda m: _end(m, _hour(m))),
    (rf"\b([01]?\d|2[0-4]):([0-5]\d)(?::[0-5]\d)?\b{_HALF}?(?:\s*[-–—]\s*(?=\d))?",
     lambda m: _end(m, _clock(m)) + (" to " if m[0].rstrip()[-1] in "-–—" else "")),
    # Dates and years
    (r"\b(\d{4})-(\d\d)-(\d\d)\b", _short_date),
    (r"\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b", _short_date),
    (rf"\b(\d{{1,2}}{_TH}(?:(?:\s*[-–—,]\s*|\s+(?:and|or|to)\s+)\d{{1,2}}{_TH})*)\s+(?:of\s+)?{_MONTH}(?:,?\s+{_YEAR}\b)?", _day_first),
    (rf"\b{_MONTH}\s+(?:the\s+)?(\d{{1,2}}{_TH}(?:(?:\s*[-–—]\s*|\s+(?:and|or|to)\s+)\d{{1,2}}{_TH})?)\b(?![:.]\d|%)(?:,?\s+{_YEAR}\b)?", _month_first),
    (rf"\b{_MONTH}\s+{_YEAR}\b", lambda m: f"{_month(m[1])} {_year(int(m[2]))}"),
    (r"(?<!\d)'?\b((?:1[89]|20)\d0|[2-9]0)'?s\b", _decade),
    (r"\b(\d+)(?:st|nd|rd|th)\b", lambda m: _ordinal(int(m[1]))),
    # Signs, money and measures
    (rf"([$€£])\s?({_AMOUNT})(?:\s?(thousand|million|billion|bn|mn|k|m)\b)?", lambda m: _money(m[1], m[2], m[3])),
    (rf"\b({_AMOUNT})(?:\s?(thousand|million|billion|bn|mn|k|m))?\s?(usd|eur|gbp|sek|kr|[€$£])(?![a-z])\.?", lambda m: _end(m, _money(m[3], m[1], m[2]))),
    (r"(?:\babout\s+)?[~≈]\s*(?=\d)", "about "),
    (r"\b(\d+)/(\d+)\b", _share),
    (r"(?<=\d)\s*\+\s*(?=\d)", " plus "),
    (r"(?<=\d)\s*=\s*(?=\d)", " equals "),
    (r"(?<=\d)\s*[×*]\s*(?=\d)", " times "),
    (r"(?<!\S)[-−](?=\d)", "minus "),
    (r"(?<!\S)\+(?=\d)", "plus "),
    (rf"({_AMOUNT})\s*[-–—]\s*(?={_AMOUNT})", lambda m: f"{_amount(m[1])} to "),
    (rf"\b({_AMOUNT})\s?({_UNIT})(?![a-z°/])", _measure),
    # 45.8.2 is a version
    (r"\d+(?:\.\d+){2,}", lambda m: " point ".join(_cardinal(int(x)) for x in m[0].split("."))),
    (rf"(?:{_NUMBER})\.\d+", lambda m: _amount(m[0])),
    (r"(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])", " "),
    (r"(?<=\d):(?=\d)", " to "),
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
    except Exception as e:  # an odd number must not leave the companion without a voice
        logger.warning(f"Numbers were put into words the simple way: {e!r}")
        said = re.sub(r"\d+", lambda m: num2words(int(m[0]), lang="en"), text)
    return re.sub(r"\b([ap]\.m\.)\.(?!\.)", r"\1", said)


# --- Numbers written as words ---

VALUES = {num2words(n, lang="en"): n for n in [*range(0, 20), *range(20, 100, 10)]} | {"oh": 0}
ORDINALS = {num2words(n, lang="en", to="ordinal"): num2words(n, lang="en") for n in [*range(3, 20), *range(20, 100, 10)]}
LARGE_WORDS = {"hundred", "thousand", "million", "billion"}


def numbers_in(text: str) -> set[str]:
    """Number words of the text, in digits or not. «15:00» and «3 PM» are the same."""
    found = set()
    for word in re.findall(r"[a-z]+", plain(say_numbers(text))):
        word = word.removesuffix("s") if word.removesuffix("s") in LARGE_WORDS else word
        word = ORDINALS.get(word, word)
        if word in LARGE_WORDS or word in VALUES:
            found.add(word)
    return found - {"zero", "oh", "one"}


def dictated(question: str) -> list[str]:
    """Runs of number words that are not one number: "seven three five five zero"."""
    found, run, last, breaks = [], [], None, 0
    for match in [*re.finditer(r"[^\W\d_]+", question), None]:
        word = match and match[0].casefold()
        if word in ("double", "triple") and run:
            run.append(match)
            breaks += 1
            continue
        value = VALUES.get(word)
        if value is None:
            if breaks >= 2:
                found.append(question[run[0].start() : run[-1].end()])
            run, last, breaks = [], None, 0
            continue
        # After "forty" only a unit continues the number, after a unit nothing does. "Twenty twenty-six" is a year: one break
        breaks += last is not None and not (last >= 20 and 0 < value < 10)
        run.append(match)
        last = value
    return found


_PARTS_OF_HOUR = [
    (r"\b(?:an|one|1)\s+hour\s+and\s+a\s+half\b|\bone\s+and\s+a\s+half\s+hours?\b", "90 minutes"),
    (r"\b(?:half\s+an\s+hour|(?:a\s+)?half\s+hour)\b", "30 minutes"),
    (r"\b(?:a\s+)?quarter\s+of\s+an\s+hour\b", "15 minutes"),
    (r"\bhalf\s+a\s+minute\b", "30 seconds"),
    (r"\ban?\s+(?=(?:hour|minute)\b)", "1 "),
]


def in_digits(text: str) -> str:
    """Numbers said in words, in digits: "twenty five minutes" is "25 minutes", "half an hour" is "30 minutes"."""
    for part, minutes in _PARTS_OF_HOUR:
        text = re.sub(part, minutes, text, flags=re.IGNORECASE)
    tens = "|".join(word for word, n in VALUES.items() if n >= 20)
    units = "|".join(word for word, n in VALUES.items() if 0 < n < 10)
    text = re.sub(rf"(?i)\b({tens})[\s-]+({units})\b", lambda m: str(VALUES[m[1].lower()] + VALUES[m[2].lower()]), text)
    return re.sub(r"[A-Za-z]+", lambda m: str(VALUES[m[0].lower()]) if m[0].lower() in VALUES and m[0].lower() != "oh" else m[0], text)


def measures(text: str) -> str:
    """"2 tbsp" is "2 tablespoons". The other short names say_numbers knows."""
    for short, name in (("tbsps?|tbs", "tablespoon"), ("tsps?", "teaspoon")):
        text = re.sub(rf"(?i)([\d./½¼¾]+)\s*(?:{short})\b\.?", lambda m: f"{m[1]} {name}{'' if m[1] in ('1', '½', '¼', '¾', '1/2', '1/4', '3/4') else 's'}", text)
    return text
