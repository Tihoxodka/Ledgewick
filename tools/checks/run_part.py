"""Runs a part of the tests in a folder of its own: run_part.py <part> <parts>"""
import os, sys, tempfile, time
sys.path.insert(0, os.getcwd())
part, parts = int(sys.argv[1]), int(sys.argv[2])
t0 = time.perf_counter()
from tests import test_companion, test_english, test_install, test_kitchen, test_news, test_pictures
from companion import language
from loguru import logger
logger.remove(); logger.add(sys.stderr, level="WARNING")
tests = {n: test for file in (test_companion, test_english, test_install, test_kitchen, test_news, test_pictures) for n, test in vars(file).items() if n.startswith("test_")}
names = [*tests]
loaded, slow = time.perf_counter() - t0, []
root = os.getcwd()
with tempfile.TemporaryDirectory() as tmp:
    os.chdir(tmp)
    for n in names[part::parts]:
        language.use_language(gender=language.FEMALE)  # the phrases of the tests are to a woman, a test may have left another
        a = time.perf_counter(); tests[n](); slow.append((time.perf_counter() - a, n))
    os.chdir(root)
print(f"part {part}: OK, {len(slow)} of {len(names)} tests, import {loaded:.1f}s, tests {sum(s for s, _ in slow):.1f}s, slowest {max(slow)[1]} {max(slow)[0]:.1f}s")
