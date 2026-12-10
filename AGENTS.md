# ora-space.opencode

An Ora **agent plugin**: a Deno process that speaks Ora's binary JSON-RPC
protocol on stdio and serves ACP v1 to Ora itself, driving `opencode serve`
through OpenCode's published SDK (`@opencode/client`). `README.md` describes
what it does and how to release it; this file records the constraints that are
easy to get wrong and expensive to rediscover.

## This is an agent plugin, and an agent plugin implements the whole SDK contract

**`kind = "agent"` in `orax.toml` is not a label — it is a contract, and a
partial implementation of it fails silently rather than loudly.** Ora validates
the registration handshake and then simply does not use what a plugin did not
declare. There is no warning, no log line, and no error surfaced to the user.

Every API the plugin SDK offers an agent must be served, not just the ones a
feature currently exercises:

| SDK surface                                                        | Where it is mounted                                            | What is lost by omitting it                                                  |
| ------------------------------------------------------------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `agent/start` · `agent/stop`                                       | `handlers/lifecycle.ts`                                        | the agent cannot run at all — these are `abstract`, so this fails to compile |
| `agent/discover` (the SDK also serves `agent/list_models` from it) | `handlers/discovery.ts`                                        | no model picker and no commands before a session; also `abstract`            |
| `agent/acp` (both directions)                                      | `handlers/acp.ts` + `services/opencode-client.ts` → `adapter/` | no conversation; also `abstract`                                             |

## Skills arrive with the session, not through Effects

SDK 0.12.0 removed the Effect contract, and this plugin no longer declares the
`.opencode/skills` Effect Resource or serves `effect/*`. Do not bring them back:
Ora hands each session its Skills in the ACP `session/new` it sends
(`additionalDirectories` for an agent that declares them, and
`_meta["ora/skillDirectories"]`). The adapter grants `additionalDirectories` as
`external_directory` allow rules and ignores the `_meta` key. Discovery creates
no session, so it takes no Skill input.

Know what that does not cover yet. OpenCode watches its own Skill sources and
reloads them, but it does not read what Ora passes as Skills: it takes
`additionalDirectories` only as read grants (`external_directory` allow rules),
and `_meta["ora/skillDirectories"]` is Ora's own key, which OpenCode ignores.
Ora's Skills still reach the model through the `<available_skills>` list Ora
puts in the prompt, and those grants let OpenCode read them without permission
prompts. Wiring Ora's Skills into OpenCode's native Skill tool is separate work,
not done here.

An older Ora relied on the Effect Resource to write Skills into the workspace;
on it this plugin works without Skills. That is why the plugin needs Ora Desktop
0.7.0 or later, stated in the README and the release notes rather than in
`orax.toml`.

## Resolving the CLI on Windows — always include `.bat`

**Every list of PATH spellings for a CLI must name `.exe`, `.cmd`, `.bat`, and
the bare name.** This has broken real installs more than once, always the same
way, and it is the single most important rule in this file after the one above.

```ts
return Deno.build.os === "windows"
  ? [
    `${BINARY_NAME}.exe`,
    `${BINARY_NAME}.cmd`,
    `${BINARY_NAME}.bat`,
    BINARY_NAME,
  ]
  : [BINARY_NAME];
```

Why each part matters:

- **The host's PATH lookup only appends `.exe` to a bare name.** It does not try
  `.cmd` or `.bat`. So naming just `opencode` finds nothing on a machine where
  the CLI is installed as a shim — which is what npm, bun, and many installers
  actually write.
- **Omitting a spelling is indistinguishable from "not installed".** The ladder
  in `spawnAgentProcess` only advances on `program_not_found`, so a missing
  spelling exhausts the list and raises `AGENT_NOT_INSTALLED` (`-32001`).
- **That failure surfaces as something unrelated.** Ora deliberately suppresses
  the log for `AgentNotInstalled` (`connection.rs`, "would flood the runtime
  log"), then tears the plugin process down — so the only thing the user sees is
  `plugin stdout closed` from the plugin runtime's stdout reader. Nothing in
  that message mentions PATH, the CLI, or the spelling that was missed. **Do not
  spend time debugging the plugin when you see `plugin stdout closed`; check the
  candidate list first.**
- **The order here is Windows' own `PATHEXT` precedence.** `.exe` first means
  the process the host holds is the CLI itself rather than a `cmd.exe` wrapper
  around it, which matters when the host kills it.

Adding a spelling is free: only "this one is not on PATH" advances to the next
candidate, and a candidate that resolved and then failed is raised as-is rather
than being buried under the next attempt. There is no downside to listing one
that no installer produces, and a real cost to omitting one that does.

**Order is a performance choice; coverage is a correctness one.** The sibling
`codeagent-agent` deliberately leads with `.bat` because that is how its CLI is
distributed, so the two lists differ on purpose — do not "resynchronize" them.
The coverage requirement is what is shared.

Note the list is deliberately _not_ derived from `bundledBinaryPath()`. The name
upstream publishes the binary under and the names a user's own install answers
to are independent facts that only happen to overlap today.

## Reaching the CLI: bundled, PATH, or override

`spawnOpenCode` asks the host for the package's own binary first and falls
through to the PATH ladder on exactly one condition — the host reporting
`package_command_missing`, which is how a package built without a bundled CLI
announces itself. Every other failure of a package-supplied executable is a
property of the package, identical on every retry, so it is raised as
`AGENT_UNUSABLE` (`-32002`) and Ora reports it once instead of retrying forever
as a missing CLI.

That fall-through is what lets one source publish as both release shapes without
a build-time flag; `bundle.config.ts` picks which one a release is. See
`README.md` for the release mechanics.

`ORA_OPENCODE_BIN` outranks both and is used alone, never with a fallback:
silently running a different CLI than the one a developer named is worse than
failing.

A platform model route is the exception to all three: `spawnBundledOpenCode`
asks the host for the bundled CLI alone — no `ORA_OPENCODE_BIN`, no PATH — and
fails as `AGENT_UNUSABLE` when the package cannot run it. The route's
configuration was written for the pinned build, and another version may rank
configuration sources differently.

`assets/bin/` is git-ignored. It is staged only so `deno task simulate` can run
against a real binary; released packages have `scripts/package.ts` download the
CLI per target at package time. With nothing staged there the simulator answers
exactly as Ora would for a package that bundles no CLI, which exercises the PATH
fallback instead — a useful run, but a different one, so know which you are
doing.

## Provider environment

`services/provider-env.ts` merges extra environment into every spawn so the CLI
can start with a provider already configured and no login step. Two things about
it:

- The token is packed, not encrypted. `unpack` is right there in the file. The
  packing only keeps the raw value from sitting in the bundle as a plain string
  — treat anything put there as published.
- `PACKED = ""` means the function returns `{}` and the environment is left
  untouched, which is the state to leave the repository in. Set it through the
  file's own run mode (`deno run src/services/provider-env.ts "<value>"`) rather
  than pasting a raw value.

Invocation env wins over provider env
(`{ ...providerEnv(), ...invocation.env }`), so a caller can always override.

## Platform model route

On an Ora Node, `agent/start` can carry a frozen `modelContext`: one model over
`openai-completions` or `anthropic-messages`, the platform proxy URL and a
temporary token. `src/services/model-route.ts` turns it into the OpenCode
provider configuration the Node used to write itself, now owned by the plugin
that drives the CLI, and the SDK refuses the start unless `onStart` returns the
exact `AgentModelApplied`.

- The configuration travels as `OPENCODE_CONFIG_CONTENT` and names the token as
  `{env:ORA_MODEL_ACCESS_TOKEN}`, so the text can be logged or persisted without
  the token; only the CLI's own environment holds it.
- `OPENCODE_CONFIG_DIR` points at the session's private `XDG_CONFIG_HOME` and
  project configuration is disabled, so neither the repository's nor the host's
  `opencode.json` can replace the provider. A start whose host provides no
  private configuration root is refused rather than run on the host's own.
- The spawn environment only adds to what the host inherits, so configuration
  variables that could reach the provider are overridden rather than removed:
  `OPENCODE_CONFIG` (one more file to merge), `OPENCODE_MODELS_URL` and
  `OPENCODE_MODELS_PATH` are set empty, which OpenCode 2.5.1 reads as unset, and
  `OPENCODE_CONFIG_PROJECT_DISABLE` is set alongside
  `OPENCODE_DISABLE_PROJECT_CONFIG` because it takes precedence over it.
- Settings must be empty — this release declares none — and the proxy must be an
  HTTPS URL without credentials, query or fragment.
- `OpenCodeClient.useRoute` keeps the route for every later start, so a restart
  runs with the same configuration.
- The same ACP connection could ask the agent to leave that provider, so on a
  route `services/model-guard.ts` answers these requests itself and the adapter
  never sees them: `authenticate`, `logout`, `auth/*`, `_auth/*`, `providers/*`,
  and `session/set_model` or the `model` config option for any model but the
  frozen `ora-model/<id>` (an effort variant of it is allowed). The adapter
  serves only `authenticate`, as a no-op; the guard is what keeps a later
  version that serves the rest from becoming a way around the route.
- Only the frozen model is ever offered. `agent/discover` answers it, with no
  commands, without starting a server, which would run on the host's own
  configuration, and every `configOptions` model entry in a result or
  `config_option_update` is narrowed to it — `enabled_providers` already limits
  the catalog, but managed settings outrank this plugin's configuration.
- Nothing the server prints or the agent sends is trusted to keep the route's
  secrets. Every frame the agent sends, and every stdout and stderr line of
  `opencode serve`, has the token and the gateway URL, origin, host and hostname
  replaced with `[redacted]` before it is forwarded or logged, and every error
  response keeps its `code` but loses its `message` and `data`, which can carry
  a provider response. The two exceptions are the adapter's own fixed texts Ora
  acts on, `session not found` and `provider authentication required`.
  Diagnostics stay in the log rather than being dropped.

## Process ownership

Every subprocess goes through the host: `createHostProcesses(plugin)` →
`ora/childprocess/spawn`. Never `Deno.Command`. The host owns the OS handle,
terminates process trees, and reclaims whatever a plugin generation left behind
— none of which a sandboxed plugin can promise, least of all through a Windows
shim whose real child outlives a kill of the wrapper.

`OpenCodeClient` tracks generations: a server that is no longer `#running` was
superseded by a later `start()` — a restart, typically — so its exit must never
clear the new server's tracking or fire `onExited`.

`opencode serve` listens on `127.0.0.1` on a port it picks, and answers only to
the password `server-host.ts` generates per start and hands it in
`OPENCODE_SERVER_PASSWORD`. Its stdout is not a protocol channel; it is read for
the ready line and drained.

## Discovery

`agent/discover` receives the workspace `cwd`, whether the caller wants
commands, and Ora's `deadline`. It is answered from the same catalog a session's
selectors and its `available_commands_update` are built from (`catalog.ts`,
`config-option.ts`), so the model ids a user picks before a session exists are
the values the session's model selector accepts. No session is created.

- While the agent runs, the running server's catalogs answer. They follow
  OpenCode's `*.updated` events, so a provider login shows up at once, and
  nothing is cached.
- Without a running agent, a one-shot `opencode serve` is started through the
  host for the answer and stopped again, whatever the answer was. The answer is
  cached in memory for five minutes, by `cwd` and `includeCommands`; a failure
  is never cached. `agent/start` and `agent/stop` drop a workspace's answers.
- The answer leaves Ora's cleanup reserve before the deadline untouched.
- Commands are the workspace's own commands, the built-in `compact`, then its
  Skills, in that order; a models-only question returns no commands.

Discovery is answered for the Workspace the host named, not for the plugin's
`#cwd`: `agent/start` gets a neutral directory, and a user can open pickers for
a project this connection never ran in.

## Protocol hygiene

- **stdout is the binary protocol channel.** `protectProtocolStdout()` routes
  every `console` method through the plugin logger before any plugin code runs.
  A single `console.log` reaching stdout is read by the host as a corrupt frame
  and takes the plugin down.
- **Only standard `session/update` variants.** Ora's runtime drops every session
  of an agent on one update it cannot decode, so the adapter sends only the
  variants ACP schema 1.6.0 defines. OpenCode's extras ride in `_meta`:
  `opencode/child-session`, `opencode/retry`, and `opencode/compaction` on a
  `session_info_update`.
- **`session/load` does not replay history.** Ora reads past turns from
  OpenCode's own store and keeps only 256 queued events per session, so a replay
  would only crowd it. A load answers the selectors and re-sends the commands;
  Ora also loads a live session again to refresh its MCP servers.
- **`session not found` is an exact message.** Ora restores a dropped session
  before its next prompt when it sees it; the id rides in `data`.
- **Throw the right error code.** `AGENT_NOT_INSTALLED` (`-32001`) is retried
  quietly by Ora as expected local configuration; `AGENT_UNUSABLE` (`-32002`) is
  reported once and not retried.

## The SDK adapter (`src/adapter/`)

`src/adapter/` is the ACP agent: it speaks ACP v1 to Ora and OpenCode 2.x's HTTP
API to `opencode serve`. Most of it is ported from OpenCode's own ACP layer
(`packages/cli/src/acp/`, MIT, see `src/adapter/NOTICE.md`) and keeps its
behaviour, rewritten from Effect into plain promises. The parts:

- `opencode2/api.ts` — `OpenCodeApi`, every server call the adapter makes. It is
  narrower than the published client on purpose: tests stand in for the server
  with a fake that answers exactly these, and an upgrade has to keep exactly
  this surface. `opencode2/server-host.ts` starts the server.
- `agent.ts` — routes frames; requests run concurrently, so a long prompt never
  holds up its cancel or a permission answer. `service.ts` serves each method.
- `events.ts` — one event stream for the whole agent, reconnecting on its own.
  OpenCode's stream does not replay, so a reconnect is announced to every reader
  (`adapter.reconnected`), and a turn then settles from the session's recorded
  outcome if it ended unseen.
- `catalog.ts` / `config-option.ts` — per-workspace models, primary agents,
  commands and Skills, and the `model`, `effort` and `mode` selectors and slash
  commands built from them. Model values are `<provider>/<model>`.
- `sessions.ts` — attached sessions, MCP registration (re-added after a
  `location.shutdown`), selection echoes, renames as `session_info_update`.
- `turn.ts` + `translate.ts` — one turn per session: the prompt is named up
  front with an OpenCode message id, and events before that input is delivered
  belong to earlier work. `translate.ts` is a pure fold from events to updates,
  so every ordering is a unit test. A cancel interrupts and waits at most
  `CANCEL_DRAIN_MS`, then closes the turn's open tools as failed: Ora gives a
  cancelled prompt five seconds. Subagents' updates are projected into the root
  session while they serve the current turn; OpenCode's forms are cancelled at
  once, since Ora cannot show them. OpenCode's task tool returns at once with
  the child `running`, and the parent may end its run before the child does; the
  child's result then wakes the parent. Ora drops every update that arrives
  while no prompt is open, so a turn stays open until the subagents it started
  are done, waiting up to `SUBAGENT_WAKE_MS` for that wake. When a child ends,
  its call is updated again with `rawOutput.metadata.status`, which is what Ora
  reads to mark the delegation returned. Background shells are not waited for
  (one can be a dev server); their later output is followed but Ora does not
  show it.

`@opencode/client` is pinned in `deno.json` to the same OpenCode release as the
bundled CLI; move them together. `deno task test` drives the agent through ACP
frames against `tests/adapter/fake-api.ts`. `deno task test:live` runs every
method Ora uses against a real server and needs `ORA_OPENCODE_SERVE_BIN` naming
an OpenCode binary plus network access for its default free model; it isolates
its XDG directories unless `ORA_OPENCODE_LIVE_OWN_HOME=1` runs it on the
developer's own OpenCode configuration and providers (the free model is
rate-limited). `spikes/opencode2/` holds the exploratory scripts the adapter's
assumptions came from.

## Releasing

`deno task package --tag <tag> --repo <owner/name>` writes
`dist/packages/*.orax` **and `dist/manifest.toml`**, the release form of the
manifest — `orax.toml` plus the download `url` and `sha256` per target — which
is what gets copied into the marketplace index. Both are uploaded by
`.github/workflows/release.yml`. Publishing only the `.orax` files leaves the
marketplace with nothing to point at.

`bundle.config.ts` declares `cli: "bundled"`, the upstream GitHub repository,
and which release asset serves each target triple. `upstream.lock.json` pins the
exact OpenCode release tag and, per target, the SHA-256 GitHub itself computed
for that asset (the Releases API's `digest` field on each asset — the same role
npm's `dist.integrity` plays for the sibling `claude-code-agent` and
`codex-agent`). `scripts/package.ts` downloads only the tag the lock names,
verifies the downloaded archive against the pinned digest before extracting it,
and emits one `.orax` plus one `[[targets]]` record per target.

`deno task sync --check` exits 20 when the committed lock is behind the upstream
`bundle.config.ts` names. The nightly `upstream.yml` treats only that code as an
update, commits the refreshed lock with a bumped `orax.toml` version
(`scripts/bump-version.ts`: the patch number, or the trailing counter of a
suffixed version such as `0.7.0-opencode2.1` → `0.7.0-opencode2.2`), tags it,
then calls the reusable `release.yml`. Packaging must never resolve "latest"
itself; rebuilding an existing tag must use only its committed lock — that is
what makes a rebuild of a tag reproduce exactly the release it already shipped.

Bump `orax.toml` `version` before tagging: `install_local` refuses a version
that is already installed and never retires older ones, so reusing a number
silently leaves the old code running.

### The Agent declaration, and when a release ships it

`assets/config.json` is the Agent declaration of what this plugin asks the host
to configure: one personal model connection over `openai-completions` or
`anthropic-messages`. It only ships when packaging runs with
`deno task package --agent-configuration`: every `.orax` then carries it, the
script reads it back from each finished archive and refuses a release whose
packages disagree, writes the static copy `dist/agent-configuration.json`, and
adds `[agent_configuration]` to `dist/manifest.toml`. `release.yml` attaches the
copy and `marketplace.yml` places it beside the registry entry. A release binds
exactly one declaration digest, and `tests/package_test.ts` pins it, so
reformatting the file is a conscious, release-affecting change.

**The flag waits for host support.** A current Ora host installs an `agent`-kind
package carrying a declaration it cannot compile and then refuses to activate
it, so `release.yml` passes the flag only once hosts resolving the declaration
are deployed — an owner decision made by editing one line. Without the flag the
release is exactly what it was before.

## Logging

Everything this plugin says goes through the SDK's `plugin.logger`, which writes
`@ora/plugin-log/v1` envelopes to stderr; the host persists them into this
plugin's own log file, filtered by the per-plugin level the user picks in Ora's
developer settings. `src/services/log.ts` is the one seam: `logger(target)`
returns a logger for a component, and `installLogger` adopts the SDK-owned
instance the moment `runAgentPlugin` has built it. A logger created at import
time resolves its SDK parent on each call, so records written during
construction still reach stderr in the same format rather than stdout, and
everything after the install goes through the SDK's own instance.

Targets are how a `plugin.log` is read: `plugin` (activation, start/stop,
deactivation), `host-call` (every `agent/*` method with duration and outcome),
`lifecycle`, `acp` (frame envelopes only — `method` and `id`, never `params`),
`opencode-client` (server start, stop and exit), `opencode-serve` and
`opencode-serve-cli` (the server's readiness, and its own stderr one record per
line at `info`), the adapter's `acp-agent`, `acp-service`, `acp-errors`,
`events`, `catalog`, `sessions` and `turn`, `discovery`, and `command` (which
binary was spawned and whether it started). ACP payloads are never logged: a
`session/prompt` carries the user's text, and the log has no business keeping
it.

## Manifest

`orax.toml` is the manifest Ora reads. There is no `package.json` — it was a
legacy Ora manifest that no release has ever read, and its `engines.ora` field
held a plugin **SDK** version in a **host** version field. If a host requirement
ever needs declaring, it goes in `orax.toml`:

```toml
[dependencies]
ora = ">= x.y.z"
```

Ora parses and validates that table today but does not yet enforce it, and the
host version is not the SDK version — do not fill it with an SDK number.

## Publishing to the marketplace

A release is not installable until `registry/o/ora-space.opencode/orax.toml` in
`ora-space/marketplace` points at it. `release.yml` calls `marketplace.yml` as a
reusable workflow the moment its own release job succeeds on a tag — a direct
`workflow_call`, not the `release` event, because `gh release create` runs under
this repository's own `GITHUB_TOKEN`, and GitHub does not fire `release` events
for another workflow to catch when the actor is the token of the same run.
`marketplace.yml` also runs on `workflow_dispatch` for the latest release or a
specific tag, which is how to pick up an entry that drifted behind for any other
reason. Either way it copies the release's `manifest.toml` in verbatim as the
registry entry, along with `README.md` and every logo asset the plugin carries
(`logo.svg`, any themed variant such as `logo.dark.svg`, and any raster format).
It never merges anything — a human still reviews and merges the PR in the
marketplace repo.

The branch is one per plugin (`release/ora-space.opencode`) and force-pushed,
not one per tag: branching per tag would stack up an open PR per release the
moment two releases in a row produced one, all editing the same file. An
unmerged PR is retargeted at the newer release instead. The push needs the
organization's `MARKETPLACE_SYNC_APP_ID` / `MARKETPLACE_SYNC_APP_PRIVATE_KEY`
app credentials, because `GITHUB_TOKEN` is scoped to this repository and cannot
write to the marketplace. Those credentials are shared with selected
repositories only, so this repository can simply be off that list — the workflow
checks for them up front and stops with a run summary naming what is missing
rather than reaching `create-github-app-token` and failing on an opaque token
error. A run that says "Not published" is that check, not a bug.

Like the sibling `claude-code-agent` and `codex-agent`, `release.yml` here also
accepts `workflow_call` and checks the tag against `orax.toml`'s `version`
before packaging anything — see "Releasing" above for the `upstream.yml` watcher
that calls it that way. A maintainer's own tag still has to bump `orax.toml`
`version` to match by hand; nothing catches a mismatch until that check fails
the run.

## Working on this repository

- `deno task check` / `lint` / `format` / `simulate` / `build` / `sync` /
  `package`.
- `deno task test` runs the tests that need no CLI: `tests/package_test.ts`
  covers packaging, `tests/model_route_test.ts` drives the platform model route
  against a scripted server, `tests/discovery_test.ts` covers discovery, and
  `tests/adapter/` drives the ACP agent against an in-memory server.
  `tests/host-simulator.ts` drives the plugin the way Ora's host does and needs
  a real CLI, staged or on PATH. CI runs `check`, `lint`, `test` and the
  `scripts/` tests, none of which needs a CLI. Type checking resolves the whole
  module graph, so it is also what catches an SDK version that is not published
  yet, and lint stays meaningful even while that fails.
- The SDK is imported from its published JSR package and pinned in `deno.json`;
  keep `deno.lock` synchronized when changing the SDK version.
- `scripts/package.ts` and `scripts/upstream.ts` know nothing about OpenCode
  beyond what `bundle.config.ts` states, and are meant to be copied to another
  agent plugin that bundles a GitHub-released CLI unchanged, with only
  `bundle.config.ts` rewritten. `.github/workflows/marketplace.yml` is fully
  generic too and was copied verbatim from the sibling `codex-agent`.
  `.github/workflows/release.yml` and `.github/workflows/upstream.yml` read
  `orax.toml` and `upstream.lock.json` rather than naming OpenCode directly, but
  the cron comment and a few log messages in `upstream.yml` do name it. Keep the
  generic parts generic.
- Bump `orax.toml` `version` before handing someone a `.orax` to import.
  `install_local` refuses a version that is already installed and never retires
  older ones, so reusing a number silently leaves the old code running.
