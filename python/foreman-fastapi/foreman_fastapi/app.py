"""Foreman for FastAPI: the HTTP API and the Dovetail routes in one APIRouter.

For example:

    foreman = Foreman(
        authenticate=lambda token: users.get(token),        # the principal, or None
        authorize=lambda principal, action, resource: True,  # the policy hook
        store=SqlStore(engine),
    )
    app = FastAPI()
    app.include_router(foreman.router)
"""

from fastapi import APIRouter, FastAPI, Request
from fastapi import Response as HttpResponse
from starlette.concurrency import run_in_threadpool

from .api import Api
from .bridge import Bridge
from .dovetail import DovetailServer, dovetail_routes
from .hooks import Hooks
from .providers import provider_for as vault_provider_for
from .rate_limit import RateLimiter
from .resources import Resources
from .runtime import Runtime

# The path of the Dovetail routes in the app.
DOVETAIL_PATH = "/foreman/dovetail"

METHODS = ["GET", "POST", "PATCH", "DELETE", "PUT", "HEAD", "OPTIONS"]


async def read_body(request, limit):
    """The body of a request. With a `limit`, the read stops after the first chunk above it, so a
    large upload fills no memory. The API then refuses it, because it is larger than the limit."""
    chunks, size = [], 0
    async for chunk in request.stream():
        chunks.append(chunk)
        size += len(chunk)
        if limit is not None and size > limit:
            break
    return b"".join(chunks)


class Foreman:
    """The server of Foreman for a FastAPI app.

    `authenticate`, `authorize`, `run_turn`, `on_answer` and `on_error` are the hooks of Api.
    `tracer` is an OpenTelemetry tracer for the spans of the API and of the runtime (ADR 0065).

    With no `run_turn` hook, the built-in runtime runs the agent turns (ADR 0130): give
    `runtime`, or the options of a Runtime (`provider_for`, `tools`, `webhooks`, `prices`,
    `max_steps`). With a `vault` and no `provider_for`, the provider of each agent comes from
    its provider record and the vault. `content_store` and `max_attachment_bytes` are the
    options of the uploads. With `webhooks` (a Webhooks client), the hooks of the registry get
    the session events; `hook_spawn` runs each send (default: a new thread).
    `store` is a record store (default: memory), or give `resources`. `clock` and `ids` are the
    time and the ids of new resources, for tests. `dovetail` gives more options to the
    DovetailServer, as `limits`.

    The Dovetail server uses the same `authenticate` hook. The bridge sends the changed session
    resources and the session events to the room of each session.
    """

    # skillsaw-exempt CQ-PARAM: Public API. A change of the parameters breaks the callers.
    def __init__(
        self,
        authenticate,
        authorize=None,
        store=None,
        resources=None,
        rate_limiter=None,
        run_turn=None,
        on_answer=None,
        on_error=None,
        clock=None,
        ids=None,
        dovetail=None,
        tracer=None,
        runtime=None,
        provider_for=None,
        tools=None,
        webhooks=None,
        prices=None,
        max_steps=20,
        content_store=None,
        max_attachment_bytes=None,
        vault=None,
        hook_spawn=None,
    ):
        self.authenticate = authenticate
        self.authorize = authorize or (lambda *_: True)
        self.resources = resources or Resources(store=store, clock=clock, ids=ids)
        self.bridge = Bridge(self.resources, authorize=self.authorize, clock=clock)
        self.dovetail = DovetailServer(
            authenticate=authenticate, on_error=on_error, **self.bridge.dovetail_hooks(), **(dovetail or {})
        )
        self.bridge.server = self.dovetail
        self.bridge.track(self.resources)
        self.vault = vault
        if webhooks is not None:
            Hooks(self.resources, webhooks, on_error=on_error, spawn=hook_spawn).attach(self.bridge)
        if runtime is None and run_turn is None:
            options = {"tools": tools, "webhooks": webhooks, "tracer": tracer, "prices": prices, "max_steps": max_steps}
            runtime = self._runtime(provider_for, options, on_error)
        self.runtime = runtime
        hooks = {"run_turn": run_turn, "on_answer": on_answer, "on_error": on_error, "tracer": tracer}
        self.api = self._api(rate_limiter, content_store, max_attachment_bytes, hooks)
        self.router = self._routes()

    def _runtime(self, provider_for, options, on_error):
        """The built-in runtime, for the options of the agent loop, or None with no provider."""
        if provider_for is None and self.vault is not None:
            provider_for = vault_provider_for(self.vault)
        if provider_for is None:
            return None
        return Runtime(self.resources, bridge=self.bridge, provider_for=provider_for, on_error=on_error, **options)

    def _api(self, rate_limiter, content_store, max_attachment_bytes, hooks):
        limits = {} if max_attachment_bytes is None else {"max_attachment_bytes": max_attachment_bytes}
        return Api(
            self.resources,
            self.authenticate,
            authorize=self.authorize,
            rate_limiter=rate_limiter or RateLimiter(),
            bridge=self.bridge,
            runtime=self.runtime,
            content_store=content_store,
            **hooks,
            **limits,
        )

    def app(self):
        """A FastAPI app with only the routes of Foreman."""
        app = FastAPI()
        app.include_router(self.router)
        return app

    def _routes(self):
        router = APIRouter()
        router.include_router(dovetail_routes(self.dovetail, DOVETAIL_PATH))

        @router.api_route("/foreman/{rest:path}", methods=METHODS, include_in_schema=False)
        async def foreman_api(request: Request):
            raw = request.scope.get("raw_path")
            path = raw.decode("latin-1") if raw else request.url.path
            body = await read_body(request, self.api.body_limit(path[len("/foreman") :]))
            headers = {name.lower(): value for name, value in request.headers.items()}
            answer = await run_in_threadpool(
                self.api.handle,
                request.method,
                path[len("/foreman") :],
                request.url.query,
                headers,
                body,
            )
            return HttpResponse(content=answer.body or b"", status_code=answer.status, headers=answer.headers)

        return router
