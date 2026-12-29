"""Russian word forms and sounds."""

import re
import unicodedata

import pymorphy3

MORPH = pymorphy3.MorphAnalyzer()
MONTHS = "января февраля марта апреля мая июня июля августа сентября октября ноября декабря".split()
WEEKDAYS = "понедельник вторник среда четверг пятница суббота воскресенье".split()

SOUNDS = dict(zip("абвгдежзийклмнопрстуфхцчшщыэюяw", "abvgdejziiklmnoprstufhccssyeuav"))
SOUNDS |= {"ъ": "", "ь": "", "j": "i"}
LATIN = str.maketrans(dict(zip("абвгдеёзийклмнопрстуфыэ", "abvgdeeziyklmnoprstufye")) | {
    "ж": "zh", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch", "ъ": "", "ь": "", "ю": "yu", "я": "ya"})


def plain(word: str) -> str:
    return word.casefold().replace("ё", "е")


def sound(word: str) -> str:
    """Rough Latin spelling, to see «Йончёпинг» in Jönköping."""
    word = unicodedata.normalize("NFKD", word.casefold().replace("ё", "o"))
    return "".join(SOUNDS.get(c, c) for c in word if not unicodedata.combining(c))


def any_case(name: str) -> str:
    """A pattern of a name in any case, with or without dots over the letters."""
    if re.search("[а-яё]", name, re.IGNORECASE):
        name = re.sub("[аеёийоуыэюя]$", "", name.casefold()) + "*"
    letters = {"е": "[её]", "ё": "[её]", "ö": "[öo]", "ä": "[äa]", "å": "[åa]", "ü": "[üu]", "*": r"\w*"}
    return "".join(letters.get(c) or re.escape(c) for c in name.casefold())


def forms(name: str) -> str:
    """A pattern of a short name in its cases, the first letter as it is: «Гоша», «Гоше», «Гошей»."""
    stem = re.sub("[аеиоуыюя]$", "", name)
    return re.escape(stem) + ("[аеиоуыюя][йю]?" if stem != name else "(?:[аеуы]|[ое]м)?")


def name_cases(name: str) -> dict[str, str]:
    """Every case of a name, by the names the packs use: to (write to ...), with (a talk with ...)."""
    cases = {"of": "gent", "to": "datv", "whom": "accs", "with": "ablt", "about": "loct"}
    return {id: _in_case(name, case) for id, case in cases.items()}


def in_latin(name: str) -> str:
    """A name for a talk in another alphabet: the Swedish lesson."""
    return name.lower().translate(LATIN).title()


# Countries people live on and not in
ON = {"кипр", "куба", "мальта", "ямайка", "мадагаскар", "маврикий", "филиппины", "мальдивы", "сейшелы", "багамы", "барбадос", "гаити", "фиджи"}


def in_country(name: str) -> str:
    """Швеция -> в Швеции"""
    if not name.strip():
        return ""
    preposition = "на" if name.split()[0].casefold() in ON else "во" if re.match("[вф][^аеёиоуыэюя]", name.casefold()) else "в"
    return f"{preposition} {_in_case(name, 'loct')}"


def _in_case(name: str, case: str) -> str:
    return re.sub(r"[А-Яа-яЁё]+", lambda m: _word_in_case(m[0], case), name)


def _word_in_case(word: str, case: str) -> str:
    known = [p for p in MORPH.parse(word) if "nomn" in p.tag]
    if not known:
        return word
    parse = max(known, key=lambda p: ("Name" in p.tag or "Geox" in p.tag, p.score))
    form = parse.inflect({case})
    return word if not form else form.word.capitalize() if word[0].isupper() else form.word


def is_word(word: str) -> bool:
    """Whether the dictionary has it: another language heard by the Russian recognizer is mostly not words at all."""
    return bool(re.fullmatch(r"[а-яё-]+", word, re.IGNORECASE)) and MORPH.word_is_known(word.lower())
