"""The web server: who may connect and what is served."""

import os
import shutil
from uuid import uuid4

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from loguru import logger
from starlette.responses import Response
from starlette.websockets import WebSocketClose

from . import language
from .asr import init_hearing_routes
from .characters import Character
from .config import Config
from .copies import init_copies_routes
from .env import from_env
from .language_change import init_language_routes
from .memory_routes import init_memory_routes
from .pairing import HEADER, Pairing
from .pictures.routes import init_picture_routes
from .service_context import ServiceContext
from .setup import init_setup_routes
from .tts.base import CACHE
from .user import set_user
from .websocket_handler import WebSocketHandler

NO_API_PAGES = {"docs_url": None, "redoc_url": None, "openapi_url": None}


class LocalOnly:
    """Keep other web sites and other devices out.

    Any page open in the browser can reach localhost. Allowed are the server's own
    pages, the Ledgewick app (file://) and programs that send no Origin. The Host
    check stops sites that point their name here.

    `clients` are the addresses that may connect, empty means any. The firewall
    cannot do it: Tailscale lets its own traffic in before ufw sees it.

    A downloaded page opened from the disk also says «file://». With `app_header`
    such an origin needs the header of the app, which a page cannot send.

    With `pairing` the connection is encrypted, and everybody needs the key from the code. Nothing else is asked then: a
    page of another site can send no such header, and the server may get a new address.
    """

    def __init__(
        self,
        app,
        port: int,
        extra_hosts: tuple[str, ...] = (),
        clients: tuple[str, ...] = (),
        app_header: bool = False,
        pairing: Pairing | None = None,
    ):
        self.app = app
        self.pairing = pairing
        self.app_header = app_header
        # This computer itself comes from the address it asks for
        self.clients = {"127.0.0.1", "::1", *extra_hosts, *clients} if clients else set()
        names = ("localhost", "127.0.0.1", *(h for h in extra_hosts if h))
        self.hosts = {f"{name}:{port}" for name in names}
        self.origins = {"file://", *(f"http://{host}" for host in self.hosts)}

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            headers = {k: v.decode("latin-1") for k, v in scope["headers"]}
            origin = headers.get(b"origin")
            client = (scope.get("client") or ("", 0))[0]
            if self.clients and client not in self.clients:
                allowed = False
            elif self.pairing:
                allowed = self.pairing.knows(headers.get(HEADER.lower().encode(), ""))
            else:
                allowed = (
                    headers.get(b"host") in self.hosts
                    and (origin is None or origin in self.origins)
                    and not (self.app_header and origin == "file://" and b"x-ledgewick-app" not in headers)
                )
            if not allowed:
                refuse = (
                    WebSocketClose(code=1008)
                    if scope["type"] == "websocket"
                    else Response("Forbidden", status_code=403)
                )
                return await refuse(scope, receive, send)
        await self.app(scope, receive, send)


class CompanionServer:
    """The talk (/client-ws), the memory page (/memory) and the answers of the first start (/setup), nothing else."""

    def __init__(self, config: Config, character: Character):
        self.config = config
        self.character = character
        self.context = ServiceContext()
        set_user(config.person)
        self.app = FastAPI(title="Companion", **NO_API_PAGES)
        system = config.system_config
        extra_hosts = tuple(
            h
            for h in (
                system.host,
                *system.listen_also,
                *system.allowed_hosts,
                *from_env("LEDGEWICK_LISTEN_ALSO"),
                *from_env("LEDGEWICK_ALLOWED_HOSTS"),
            )
            if h not in ("localhost", "127.0.0.1", "0.0.0.0")
        )
        self.app.add_middleware(
            LocalOnly,
            port=system.port,
            extra_hosts=extra_hosts,
            clients=(*system.allowed_clients, *from_env("LEDGEWICK_ALLOWED_CLIENTS")),
            app_header=system.app_header or os.environ.get("LEDGEWICK_APP_HEADER", "") == "1",
            pairing=Pairing() if system.encrypted else None,
        )
        self.app.include_router(init_memory_routes(self.context))
        self.app.include_router(init_hearing_routes(lambda: self.context.config.asr_config, lambda sound: self.context.asr_engine.async_transcribe_np(sound)))
        self.app.include_router(init_copies_routes())
        self.app.include_router(init_picture_routes(self.context))
        handler = WebSocketHandler(self.context)
        self.app.include_router(init_setup_routes(self.context, handler.reconnect_all))
        self.app.include_router(init_language_routes(self.context, handler.reconnect_all))

        @self.app.websocket("/client-ws")
        async def talk(websocket: WebSocket):
            await websocket.accept()
            language.use_system(websocket.headers.get("x-ledgewick-system", ""))
            client_uid = str(uuid4())
            try:
                await handler.handle_new_connection(websocket, client_uid)
                await handler.handle_websocket_communication(websocket, client_uid)
            except WebSocketDisconnect:
                await handler.handle_disconnect(client_uid)
            except Exception as e:
                logger.error(f"Error in WebSocket connection: {e}")
                await handler.handle_disconnect(client_uid)
                raise

    def initialize(self) -> None:
        """Load the models. Before it nobody can talk."""
        self.context.load(self.config, self.character)

    @staticmethod
    def clean_cache() -> None:
        """Voiced sentences that were left when the server stopped."""
        shutil.rmtree(CACHE, ignore_errors=True)
