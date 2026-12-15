# argus-terminals

The `terminals` module of [Argus](https://github.com/hundredeyed/argus), a tiny server for AI, built like vim. Version
0.2.24; it works with Argus ^0.2.0.

terminals that stay alive, from [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`). Every herdr-core method is a route, `POST /api/terminals/<method>`, whose body is the method's params and whose description and schemas are herdr-core's own; a terminal's screen (`GET /api/terminals/terminal.attach`) and the terminals' changes (`GET /api/terminals/events.subscribe`) are WebSockets. Other modules get the same as `app.modules.terminals` (`call`, `events`, `attach`), and `onCall` tells them of every answered call. The terminals live in herdr-core, so they outlive a restart of the Argus server.
The terminals module needs herdr-core running (`hc server start`; it starts on first use of `hc`). It reaches the socket `hc` itself uses (`HC_SOCKET`, else `$XDG_RUNTIME_DIR/herdr-core/<session>.sock`, else `~/.local/state/herdr-core/<session>/<session>.sock`, the session from `HC_SESSION` or `default`); its settings name another:

```json
{ "modules": { "terminals": { "settings": { "session": "work" } } } }
```

Without herdr-core at start, the module still starts, on the copy of herdr-core's API it ships (0.1.21): its routes answer 503 `TERMINALS_UNAVAILABLE` until herdr-core is there, and it connects on its own, every `reconnectMs` (1 s). A connection lost later comes back the same way. Anyone with the token gets the user's shell through this module, as anyone who can reach herdr-core's socket does.

## Install

```sh
argus install hundredeyed/argus-terminals
argus restart
```

`argus install` takes the newest version that this Argus and the modules installed beside it work with; `@<version>`
pins one, `@^0.1` keeps to a range. `argus update` moves it on later, never to a version that breaks a module.
`argus skill terminals` describes every endpoint; [MODULE.md](MODULE.md) describes the module in full.

## Develop

A module is developed inside the Argus core, where `argus install` puts it:

```sh
git clone git@github.com:hundredeyed/argus.git && cd argus && npm install
node cli/src/main.ts install hundredeyed/argus-terminals
cd modules/terminals && git switch main       # install checks out a release; work on main
```

In `modules/terminals/`, with the core's tools: `npm run verify` (format, lint, types: the core's rules), `npm test`
(the Docker stores of the core, `docker compose up -d --wait` there, for the tests that need them), and from the
core's folder `node cli/src/main.ts check terminals` for the module contract. The tests import the core's code and test
helpers by relative path (`../../../src/`, `../../../test/helpers.ts`).

## Release

Raise `version` in `package.json` (and `argus.updated`), commit, tag `v<version>` and push the tag:
`argus update` takes it wherever the modules that need this one allow.
