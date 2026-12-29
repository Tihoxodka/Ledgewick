"""Days in the user's words: which past days he asks about, how far a deadline is."""

import re
from datetime import date, datetime, timedelta

from .morph import MONTHS, WEEKDAYS

_WEEKDAY = re.compile(
    r"\b(?:в|во|с)\s+(?:(?:этот|эту|это|прошл\w+)\s+)?"
    r"(понедельник|вторник|сред[уы]|четверг|пятниц[уы]|суббот[уы]|воскресенье)\b"
)
_DATE = re.compile(rf"\b(\d{{1,2}})(?:-?го)?\s+({'|'.join(MONTHS)})(?:\s+(\d{{4}}))?")
_DAY_OF_MONTH = re.compile(r"\b(\d{1,2})(?:-?го)?\s+числа\b")
_IN_MONTH = re.compile(
    r"\bв\s+(январ|феврал|март|апрел|ма|июн|июл|август|сентябр|октябр|ноябр|декабр)е\b"
)
_NUMBERS = {
    "один": 1, "два": 2, "две": 2, "пару": 2, "три": 3, "четыре": 4,
    "пять": 5, "шесть": 6, "семь": 7, "восемь": 8, "девять": 9, "десять": 10,
}  # fmt: skip
_AGO = re.compile(
    rf"\b(?:(\d{{1,3}}|{'|'.join(_NUMBERS)})\s+)?(день|дня|дней|недел[юиь]|месяц|месяца|месяцев)\s+назад\b"
)
# A question about what was, not «вчера я ходил в кино» and not «что у меня завтра»
_ASKS = re.compile(
    r"\?|\b(что|чем|ч[её]м|кого|ком|кто|где|когда|какие|какой|какую|как|помнишь|напомни|вспомни|расскажи|перескажи)\b"
)
_PAST = re.compile(
    r"\b(говори\w+|сказал\w*|рассказ\w+|обсужд\w+|обсудил\w*|болтал\w*|разговарив\w+|разговор\w*|беседов\w+"
    r"|общал\w+|упомин\w+|упомян\w+|помнишь|спрашивал\w*|спросил\w*|просил\w*|делал\w*|сделал\w*|решил\w*"
    r"|договорил\w+|планировал\w*|собирал\w+|был[аои]?|происходил\w*|случил\w+|остановил\w+)\b"
)

_HOURS = {  # «четверть девятого» is a quarter of the ninth hour, «без четверти девять» counts back from nine
    "первого": 1, "второго": 2, "третьего": 3, "четвертого": 4, "пятого": 5, "шестого": 6, "седьмого": 7,
    "восьмого": 8, "девятого": 9, "десятого": 10, "одиннадцатого": 11, "двенадцатого": 12,
    "час": 1, "два": 2, "три": 3, "четыре": 4, "пять": 5, "шесть": 6, "семь": 7, "восемь": 8, "девять": 9,
    "десять": 10, "одиннадцать": 11, "двенадцать": 12,
}  # fmt: skip
_MINUTES = {
    "четверть": 15, "половина": 30, "половину": 30, "половине": 30, "пол": 30, "пять": 5, "десять": 10, "двадцать": 20,
    "двадцать пять": 25, "пяти": 5, "десяти": 10, "четверти": 15, "пятнадцати": 15, "двадцати": 20, "двадцати пяти": 25,
}  # fmt: skip
_ORDINAL = "|".join(h for h in _HOURS if h.endswith("го"))
_HOUR = "|".join(sorted((h for h in _HOURS if not h.endswith("го")), key=len, reverse=True))
_PART_OF_DAY = r"(?:\s+(утра|дня|вечера|ночи)\b)?"
_PAST_THE_HOUR = re.compile(
    rf"\b(?:(четверть|половин[ауе])\s+|(пол)[\s-]?|(пять|десять|двадцать(?: пять)?)\s+минут\s+)({_ORDINAL})\b{_PART_OF_DAY}"
)
_TO_THE_HOUR = re.compile(
    rf"\bбез\s+(четверти|пяти|десяти|пятнадцати|двадцати(?: пяти)?)(?:\s+минут)?\s+({_HOUR})\b{_PART_OF_DAY}"
)
_PART_ANYWHERE = re.compile(r"\b(утром|днем|вечером|ночью)\b")


def weekday(day: date) -> str:
    return WEEKDAYS[day.weekday()]


def named(day: date) -> str:
    """вторник, 22 декабря 2026"""
    return f"{WEEKDAYS[day.weekday()]}, {day.day} {MONTHS[day.month - 1]} {day.year}"


def in_full(day: date) -> str:
    """22 декабря 2026 года"""
    return f"{day.day} {MONTHS[day.month - 1]} {day.year} года"


def near(day: date, now: datetime) -> str:
    """завтра, среда 23 декабря"""
    word = {-1: "вчера, ", 0: "сегодня, ", 1: "завтра, "}.get((day - now.date()).days, "")
    year = f" {day.year} года" if day.year != now.year else ""
    return f"{word}{WEEKDAYS[day.weekday()]} {day.day} {MONTHS[day.month - 1]}{year}"


def clock(now: datetime) -> str:
    """6:25 вечера. From «18:25» the model sometimes says eight o'clock"""
    part = ("ночи", "утра", "дня", "вечера")[
        (now.hour >= 4) + (now.hour >= 12) + (now.hour >= 17)
    ]
    return f"{now.hour % 12 or 12}:{now:%M} {part}"


def _days(n: int) -> str:
    if n % 10 == 1 and n % 100 != 11:
        return f"{n} день"
    if n % 10 in (2, 3, 4) and n % 100 not in (12, 13, 14):
        return f"{n} дня"
    return f"{n} дней"


def distance(day: date, today: date) -> str:
    """сегодня, завтра, через 3 дня, вчера, 5 дней назад"""
    n = (day - today).days
    near = {0: "сегодня", 1: "завтра", 2: "послезавтра", -1: "вчера", -2: "позавчера"}
    return near.get(n) or (f"через {_days(n)}" if n > 0 else f"{_days(-n)} назад")


def _month(year: int, month: int) -> tuple[date, date]:
    following = date(year + month // 12, month % 12 + 1, 1)
    return date(year, month, 1), following - timedelta(days=1)


def period(text: str, today: date) -> tuple[date, date] | None:
    """The past days named in the text, first and last"""
    text = text.casefold().replace("ё", "е")

    def back(first: int, last: int | None = None) -> tuple[date, date]:
        return (
            today - timedelta(days=first),
            today - timedelta(days=first if last is None else last),
        )

    if re.search(r"\bпозавчера\b", text):
        return back(2)
    if re.search(r"\bвчера(шн\w+)?\b", text):
        return back(1)
    if m := _AGO.search(text):
        n = int(m[1]) if (m[1] or "").isdigit() else _NUMBERS.get(m[1] or "", 1)
        if m[2].startswith("д"):
            return back(n + 1, max(n - 1, 1)) if m[1] == "пару" else back(n)
        size = 7 if m[2].startswith("н") else 30
        around = 1 if size == 7 else 5  # «неделю назад» is seldom exact
        return back(n * size + around, n * size - around)
    if re.search(r"\bнесколько дней назад\b", text):
        return back(7, 2)
    monday = today - timedelta(days=today.weekday())
    if re.search(r"\b(на )?(той|прошлой|прошедшей) неделе\b", text):
        return monday - timedelta(days=7), monday - timedelta(days=1)
    if re.search(r"\bна этой неделе\b", text):
        return monday, today
    if re.search(r"\b(в|на) (эти |прошлые |прошедшие |этих |прошлых )?выходны[ех]\b", text):
        saturday = today - timedelta(days=(today.weekday() - 5) % 7)
        return saturday, min(saturday + timedelta(days=1), today)
    if m := _WEEKDAY.search(text):
        number = next(i for i, name in enumerate(WEEKDAYS) if name[:4] == m[1][:4])
        return back((today.weekday() - number) % 7 or 7)
    if re.search(r"\bв прошлом месяце\b", text):
        return _month(today.year - (today.month == 1), (today.month - 2) % 12 + 1)
    if m := _DATE.search(text):
        month = MONTHS.index(m[2]) + 1
        year = int(m[3]) if m[3] else today.year
        try:
            day = date(year, month, int(m[1]))
            if day > today and not m[3]:
                day = date(year - 1, month, int(m[1]))
        except ValueError:
            return None
        return (day, day) if day <= today else None
    if m := _DAY_OF_MONTH.search(text):
        first = today.replace(day=1)
        for month in (first, (first - timedelta(days=1)).replace(day=1)):
            try:
                day = month.replace(day=int(m[1]))
            except ValueError:
                continue
            if day <= today:
                return day, day
        return None
    if m := _IN_MONTH.search(text):
        month = next(i for i, name in enumerate(MONTHS, 1) if name[:-1] == m[1])
        first, last = _month(today.year - (month > today.month), month)
        return first, min(last, today)
    if re.search(r"\bсегодня\b", text):
        return back(0)
    return None


def asked_period(text: str, today: date) -> tuple[date, date] | None:
    """The past days he asks about, or None if the phrase is not such a question"""
    lower = text.casefold()
    if not _ASKS.search(lower) or not _PAST.search(lower):
        return None
    return period(text, today)


def spoken_times(text: str) -> list[tuple[str, str]]:
    """«четверть девятого вечера» is 20:15, the model wrote 21:15. Without a part of the day both times are named."""
    lower = text.casefold().replace("ё", "е")
    anywhere = {m[1] for m in _PART_ANYWHERE.finditer(lower)}
    found = []
    for pattern, minutes in ((_PAST_THE_HOUR, 0), (_TO_THE_HOUR, 60)):
        for m in pattern.finditer(lower):
            *amount, hour, part = m.groups()
            part = part or (anywhere.copy().pop() if len(anywhere) == 1 else "")
            minute = _MINUTES[next(filter(None, amount))]
            hour, minute = (_HOURS[hour] - 1) % 12, minutes - minute if minutes else minute
            morning, evening = f"{hour}:{minute:02}", f"{hour + 12}:{minute:02}"
            # From nine in the evening it is still «ночи», from five in the afternoon on «дня» is not said of the morning
            late = part[:1] in "дв" or (part[:1] == "н" and hour >= 9) if part else None
            time = f"{morning} / {evening}" if late is None else evening if late else morning
            found.append((m.start(), text[m.start() : m.end()], time))
    return [(said, time) for _, said, time in sorted(found)]
