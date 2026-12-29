import os
import sys
import atexit
import socket
import argparse
from pathlib import Path
import uvicorn
from loguru import logger

from companion import language
from companion.env import from_env, use_local_time
from companion.characters import load_character
from companion.config import load_config
from companion.pairing import Pairing
from companion.server import CompanionServer
from companion.utils.sentence_divider import detect_language

os.environ["HF_HOME"] = str(Path(__file__).parent / "models")


def not_private(record) -> bool:
    return "private" not in record["extra"]


def init_logger(console_log_level: str = "INFO") -> None:
    logger.remove()
    # Under systemd the "console" is the system journal, which keeps everything for
    # months. What was said may be shown only to somebody who looks at the screen
    on_screen = sys.stderr.isatty()
    logger.add(
        sys.stderr,
        level=console_log_level if on_screen else "INFO",
        format="<green>{time:YYYY-MM-DD HH:mm:ss}</green> | <level>{level: <8}</level> | <cyan>{name}</cyan>:<cyan>{function}</cyan>:<cyan>{line}</cyan> | {message}",
        colorize=on_screen,
        filter=None if on_screen else not_private,
        diagnose=on_screen,
    )

    # File output
    logger.add(
        "logs/debug_{time:YYYY-MM-DD}.log",
        rotation="10 MB",
        retention="30 days",
        # What was said must not outlive "forget it": DEBUG lines and variable
        # values in tracebacks contain it, so they go only to the console
        level="INFO",
        filter=not_private,
        format="{time:YYYY-MM-DD HH:mm:ss.SSS} | {level: <8} | {name}:{function}:{line} | {message} | {extra}",
        backtrace=True,
        diagnose=False,
    )


def open_sockets(hosts: list[str], port: int) -> list[socket.socket]:
    """One listening socket for every address.

    IP_FREEBIND takes an address that does not exist yet: Tailscale and the cable
    may come up after the server (otherwise it restarts again and again).
    The keepalive is inherited by every connection: a Mac that went to sleep or
    lost its cable is noticed in about half a minute, not in a quarter of an hour.
    """
    sockets = []
    for host in hosts:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if sys.platform == "linux":
            sock.setsockopt(socket.IPPROTO_IP, 15, 1)  # IP_FREEBIND
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPIDLE, 15)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPINTVL, 5)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPCNT, 3)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_USER_TIMEOUT, 30_000)
        sock.bind((host, port))
        sockets.append(sock)
    return sockets


def parse_args():
    parser = argparse.ArgumentParser(description="The server of the companion")
    parser.add_argument("--verbose", action="store_true", help="show debug messages")
    parser.add_argument(
        "--character", default="",
        help="a folder in packs/characters; without it the one made in the app, and if there is none, the default one",
    )
    return parser.parse_args()


@logger.catch
def run(console_log_level: str, character: str = ""):
    config = load_config()
    use_local_time(config.person.time_zone)
    init_logger(console_log_level)
    atexit.register(CompanionServer.clean_cache)

    server = CompanionServer(config, load_character(character, config.person.language))
    try:
        server.initialize()
        detect_language(language.note("hello"))  # loads its tables now, not during the first reply
        language.rules().warn_without_names()
    except Exception as e:
        logger.exception(f"The server did not start: {e}")
        sys.exit(1)

    system = config.system_config
    hosts = list(dict.fromkeys([system.host, *system.listen_also, *from_env("LEDGEWICK_LISTEN_ALSO")]))
    encryption = {}
    if system.encrypted:
        pairing = Pairing()
        pairing.make()
        encryption = {"ssl_certfile": pairing.certificate, "ssl_keyfile": pairing.private_key}
    logger.info(f"Starting server on {', '.join(hosts)}, port {system.port}{', encrypted' if encryption else ''}")
    uvicorn_server = uvicorn.Server(
        uvicorn.Config(
            app=server.app,
            # The default one breaks a talk when two tasks send at the same moment
            ws="websockets-sansio",
            log_level=console_log_level.lower(),
            # The addresses of the memory page contain what was searched for
            access_log=False,
            # Nothing stands in front of the server, so nobody may tell it the
            # address of a client
            proxy_headers=False,
            **encryption,
        )
    )
    uvicorn_server.run(sockets=open_sockets(hosts, system.port))
    if not uvicorn_server.started:
        sys.exit(3)


if __name__ == "__main__":
    os.umask(0o077)  # the memory, the logs and the cache are for the owner only
    args = parse_args()
    run("DEBUG" if args.verbose else "INFO", args.character)
