"""Recipes from the pages of cooking sites. Nothing here is written by a model: the words are those of the page.

Most sites describe a recipe for search engines, as JSON-LD or as microdata of schema.org. A page without it is left out.
"""

import asyncio
from dataclasses import dataclass, field
import html
from html.parser import HTMLParser
import ipaddress
import json
import re
import socket
from urllib.parse import urljoin, urlsplit

import httpx
from loguru import logger

from . import language

PAGE_TIMEOUT = 8  # seconds
PAGE_LIMIT = 4_000_000  # bytes
MOST_PAGES = 6
STEP_CHARS = 420  # more than that at once nobody keeps in mind at the stove
MOST_STEPS = 20
HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; Ledgewick)", "Accept": "text/html"}


@dataclass
class Recipe:
    title: str
    url: str
    ingredients: list[str]
    steps: list[str]
    servings: str = ""
    minutes: int = 0
    site: str = field(init=False)

    def __post_init__(self):
        self.site = (urlsplit(self.url).hostname or "").removeprefix("www.")


def _line(text: object, most: int = 3000) -> str:
    """One line that is safe to say and to show: without markup, links, marks of emotions and invisible characters."""
    s = re.sub(r"<[^>]*>", " ", html.unescape(html.unescape(str(text or ""))))
    s = re.sub(r"[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]", "", s)
    s = re.sub(r"https?://\S+|\[[^\]]*\]|[<>{}\[\]*_#`|]", " ", s)
    s = re.sub(r"\s+([.,;:!?])", r"\1", re.sub(r"\s+", " ", s)).strip(" ,;")
    return s if len(s) <= most else s[:most].rsplit(" ", 1)[0] + "…"


# --- The page ---


class _Page(HTMLParser):
    """Collects the blocks of JSON-LD, the first heading and what is marked with itemprop."""

    MARKS = {"recipeIngredient", "ingredients", "recipeInstructions", "recipeYield", "totalTime"}
    BREAKS = {"li", "p", "br", "div", "h2", "h3", "h4", "tr"}

    def __init__(self):
        super().__init__()
        self.data: list[str] = []
        self.marked: dict[str, list[str]] = {}
        self.heading = ""
        self._script: list[str] | None = None
        self._silent = ""  # inside a script or a style
        self._open: list[list] = []  # name of the mark, tag, how deep, pieces of text

    def handle_starttag(self, tag, attrs):
        about = dict(attrs)
        if tag in ("script", "style"):
            self._silent = tag
            if "ld+json" in (about.get("type") or ""):
                self._script = []
            return
        for one in self._open:
            one[2] += tag == one[1]
            if tag in self.BREAKS:
                one[3].append("\f" if tag == "li" else "\n")
        for mark in (about.get("itemprop") or "").split():
            if mark not in self.MARKS:
                continue
            if value := about.get("content") or about.get("datetime"):
                self.marked.setdefault(mark, []).append(value)
            elif tag not in ("meta", "img", "link", "br", "input"):
                self._open.append([mark, tag, 1, []])
        if tag == "h1" and not self.heading:
            self._open.append(["h1", "h1", 1, []])

    def handle_endtag(self, tag):
        if tag == self._silent:
            self._silent = ""
            if self._script is not None:
                self.data.append("".join(self._script))
                self._script = None
            return
        for one in [*self._open]:
            one[2] -= tag == one[1]
            if one[2]:
                continue
            self._open.remove(one)
            text = "".join(one[3])
            if one[0] == "h1":
                self.heading = self.heading or text
            else:
                self.marked.setdefault(one[0], []).append(text)

    def handle_data(self, data):
        if self._script is not None:
            self._script.append(data)
        elif not self._silent:
            for one in self._open:
                one[3].append(data)


def _objects(value: object):
    """Every object of a JSON-LD block, however deep it lies"""
    if isinstance(value, dict):
        yield value
        value = [*value.values()]
    if isinstance(value, list):
        for one in value:
            yield from _objects(one)


def _instructions(value: object) -> list[str]:
    """A text, a list of texts, of steps, or of sections with steps"""
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [text for one in value for text in _instructions(one)]
    if isinstance(value, dict):
        if inner := value.get("itemListElement") or value.get("steps"):
            return _instructions(inner)
        return _instructions(value.get("text") or value.get("name") or "")
    return []


def _sentences(text: str) -> list[str]:
    """Cut where a capital letter follows: "2 tbsp. of oil" stays whole."""
    pieces = []
    for piece in re.split(r"(?<=[.!?…])\s+", text):
        if pieces and piece and not piece[0].isupper():
            pieces[-1] += f" {piece}"
        else:
            pieces.append(piece)
    return pieces


def _steps(texts: list[str]) -> list[str]:
    """Steps that can be remembered: a long one is cut between sentences."""
    steps = []
    for text in (_line(line) for text in texts for line in re.split(r"\n|<br\s*/?>|</p>|</li>", text)):
        text = re.sub(r"^[^\W\d_]{3,6}\s+\d{1,2}\s*[.:)]\s*", "", text)  # "Step 3."
        if len(text) < 4 or not re.search(r"[^\W\d_]{3}", text):
            continue
        part = ""
        for sentence in _sentences(text):
            if part and len(part) + len(sentence) > STEP_CHARS:
                steps.append(part)
                part = ""
            part = f"{part} {sentence}".strip()
        steps.append(part)
    return [step for n, step in enumerate(steps) if step not in steps[:n]]


def _minutes(value: object) -> int:
    m = re.fullmatch(r"P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:[\d.]+S)?)?", str(value or "").strip())
    return sum(int(part or 0) * size for part, size in zip(m.groups(), (1440, 60, 1))) if m else 0


def _make(title: object, url: str, ingredients: object, texts: list[str], servings: object, time: object) -> Recipe | None:
    if isinstance(servings, list):
        servings = servings[0] if servings else ""
    if isinstance(ingredients, str):
        ingredients = ingredients.split("\n")
    needed = [line for one in ingredients or [] if (line := _line(one, 120))]
    steps, title = _steps(texts), _line(title, 90)
    count = re.search(r"\d+", str(servings or ""))
    # With so many pieces there are advice and advertisements among the steps. Cutting it short would lose the end of the dish
    if not title or len(needed) < 2 or not 0 < len(steps) <= MOST_STEPS:
        return None
    return Recipe(title, url, needed, steps, count[0] if count else "", _minutes(time))


def read_page(page: str, url: str) -> Recipe | None:
    """The recipe of this page, or None if the page does not say it in a way a program understands."""
    parser = _Page()
    parser.feed(page)
    for block in parser.data:
        try:
            data = json.loads(block, strict=False)
        except ValueError:
            continue
        for one in _objects(data):
            kinds = one.get("@type")
            if "Recipe" not in (kinds if isinstance(kinds, list) else [kinds]):
                continue
            found = _make(
                one.get("name") or one.get("headline"), url, one.get("recipeIngredient") or one.get("ingredients"),
                _instructions(one.get("recipeInstructions")), one.get("recipeYield"), one.get("totalTime"),
            )
            if found:
                return found
    marked = parser.marked
    texts = marked.get("recipeInstructions", [])
    if any("\f" in text for text in texts):  # an item of the list is one step, whatever it is made of
        texts = [item.replace("\n", " ") for text in texts for item in text.split("\f")]
    texts = [text.replace("\f", "\n") for text in texts]
    return _make(
        parser.heading, url, marked.get("recipeIngredient") or marked.get("ingredients"),
        texts, marked.get("recipeYield"), next(iter(marked.get("totalTime", [])), ""),
    )


# --- The way to it ---


def addresses(text: str) -> list[str]:
    """The addresses in the answer of the search, without repeats"""
    found = (m[0].rstrip(".,;:!?»") for m in re.finditer(r"https://[^\s<>\"'()\[\]]+", text))
    return [*dict.fromkeys(found)][:MOST_PAGES]


async def _is_public(url: str) -> bool:
    """Only pages of the internet: an address from the search must not lead into the network of the house."""
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.port not in (None, 443):
        return False
    try:
        known = await asyncio.get_running_loop().getaddrinfo(parts.hostname, 443, type=socket.SOCK_STREAM)
    except OSError:
        return False
    return bool(known) and all(ipaddress.ip_address(one[4][0].split("%")[0]).is_global for one in known)


async def _download(http: httpx.AsyncClient, url: str) -> tuple[str, str]:
    for _ in range(4):  # redirects, each looked at anew
        if not await _is_public(url):
            break
        async with http.stream("GET", url) as response:
            if response.is_redirect:
                url = urljoin(url, response.headers.get("location", ""))
                continue
            response.raise_for_status()
            raw = b""
            async for piece in response.aiter_bytes():
                raw += piece
                if len(raw) > PAGE_LIMIT:
                    break
            return raw.decode(response.charset_encoding or "utf-8", "replace"), url
    return "", url


async def read(url: str, http: httpx.AsyncClient) -> Recipe | None:
    try:
        page, at = await asyncio.wait_for(_download(http, url), PAGE_TIMEOUT)
        recipe = await asyncio.to_thread(read_page, page, at) if page else None
    except (httpx.HTTPError, httpx.InvalidURL, TimeoutError, ValueError, LookupError, AssertionError) as e:
        logger.info(f"A page with a recipe was not read: {type(e).__name__}")
        return None
    # The voice speaks one language
    if recipe and language.rules().language_of(" ".join(recipe.steps)) not in ("", language.current().id):
        return None
    return recipe


async def read_all(urls: list[str]) -> list[Recipe]:
    async with httpx.AsyncClient(timeout=PAGE_TIMEOUT, headers=HEADERS, trust_env=False) as http:
        found = await asyncio.gather(*(read(url, http) for url in urls))
    return [recipe for n, recipe in enumerate(found) if recipe and recipe.title not in [r.title for r in found[:n] if r]]
