# Durable background workspace

Briand uses one module directory and application service for site chat and MCP.
The browser submits accepted work to a durable queue. It can disconnect while
an account worker reads and writes the owner's DWN under the same wallet approval
as Briand. Record policies and app metadata live in encrypted DWN modules.

```mermaid
flowchart LR
  Site[Site chat] --> API[Authenticated gateway]
  MCP[Connected MCP agents] --> API
  API --> Jobs[Encrypted durable job ledger]
  Jobs --> Worker[Generic account worker]
  Worker <--> DWN[Owner DWN]
  Jobs --> Builder[App planning and code generation]
  Builder --> Worker
  Worker --> Artifact[Validated static artifact]
  Artifact --> Pages[Cloudflare Pages publication]
  App[Independent frontend app] --> Wallet[Web wallet]
  Wallet --> DWN
```

## Data and authority

- `packages/shared/src/module-directory.ts` merges starter/catalog modules,
  `modules/index.json`, and private user imports. Site and MCP use this registry.
  Internal workspace, app, permission and encryption modules are excluded from
  generic imports, capture and generated-app bindings. Maintained services own
  those records; existing stored imports cannot override that boundary.
- `packages/server/src/capture-service.ts` extracts bounded candidates, validates schemas,
  matches identities, and checks a per-module, version-pinned capture policy.
  Explicit routine save requests authorize that save; automatic capture from
  other conversation data requires per-module opt-in. An explicit review or
  disabled policy is honored for both. Sensitive, uncertain or conflicting
  changes wait for review. One pass prepares every record in a request, so the
  job waits once and the owner decides them together (`POST /api/background/reviews`
  with a list of decisions), inline in the chat that asked and in the Inbox.
  Missing module access for several records becomes one wallet request. Receipts
  support undo against the recorded version. `packages/server/src/background-chat.ts` completes requested saves before composing
  a response and exposes `records_save` for other structured changes. Literal
  watchlist requests default new symbols to `watching`, preserve existing
  holdings, and require no company lookup or briefing schedule.
- Browser control APIs require an owner-signed, unrestricted `RecordsWrite`
  grant for `background-workspace/v1`, plus fresh proof of the browser key.
  `packages/server/src/workspace-management.ts` checks public DWN revocation records on every
  control request without any gateway DWN identity or user key. The older
  read-only Assistant association remains sufficient only for stateless
  inference/usage. Existing browsers must renew permissions once after upgrade.
  Endpoints come from the wallet's DID service entries. Identities without service
  metadata retain the wallet SDK's discovery fallback. There is no provider
  allowlist. A failed check at a selected server still blocks management access;
  it never switches to an unrelated server to obtain a successful result.
- `apps/web/src/background-client.ts` reuses Briand's browser delegate, checks the account
  machine's key, and seals credentials to that machine without a second wallet
  approval. The gateway stores ciphertext. Chat requests its core workspace
  permissions at connection. Attachments and Personal Apps request access when
  used. Additional data modules use the standard wallet dialog with only
  missing permissions. `sealWorkspaceSession` exports the
  delegate, never the owner identity, and retains non-delegated `ModulesQuery`
  grants needed to read private definitions. It includes the delegate's derived
  X25519 agreement key using the SDK's `ensureDelegateX25519PrivateKey` helper;
  plain did:jwk export carries only the signing key. The worker normalizes older
  exports too, so existing sessions recover decryption without another approval.
  Regression checks must decrypt saved records, not just verify write receipts.
  Existing separately approved worker
  sessions remain usable. Worker session replacement retains still-valid grants
  from earlier browser delegates and checks revocation for every operation.
  Stopping background work evicts all retained delegates. Readiness comes from
  the worker session and is restored on reload, rather than an enable-button flag.
- `packages/server/src/background-dwn-store.ts` validates real current grants, persists a
  signed encrypted outbox entry before sending, and reads the result back from
  the DWN before reporting success. A historical signature alone does not permit
  background execution after revocation. Explicit renewal can reconcile a
  previously prepared operation without creating a second record.
- Jobs, progress, checkpoints and results are encrypted on the gateway's durable
  volume. Personal data is not restricted to browser memory: the hosted model
  and account worker process the data needed for the requested work.
- Actor IDs are set by authenticated code. An MCP connector can inspect/cancel
  its own jobs. It cannot approve private field sharing on the owner's behalf.
- For a missing module, the web wallet installs its authored definition on the
  selected DWN and issues the requested record grants in the same ceremony.
  A connector also needs the owner's approval for that named tool and collection.
  Its approval link opens the original job. The gateway checks the worker's live
  permissions, binds consent to the current connector registration, and resumes
  that job. Reads return current DWN rows. Browser sync conveys no module authority.
  The integration cases in `packages/server/src/background-mcp.test.ts` exercise a fresh
  Watchlist and a second authored module under the default save policy.

## Queue and recovery

The gateway is a single SQLite authority. Run one gateway machine with its
persistent volume. Multiple independent replicas do not share this queue.
Claims, leases and generations fence stale attempts; each account has one running
job. Followups use an atomic outbox, including when an account's active queue is
full. Schedules coalesce missed intervals after downtime.
Nested capture checkpoints retain a live reference to the parent lease deadline,
so heartbeats extend deadlines passed to the worker. `JOB_LEASE_LOST` is reclaimed
or retried by the queue; it must never be mapped to a user data-review decision.

Closing a tab detaches its observer. Explicit cancellation invalidates the claim;
already admitted remote writes remain visible and can be reviewed or undone.
Grant loss produces `waiting_permission`, review produces `waiting_review`, and
missing operator services produce `waiting_configuration`. Unknown execution
errors expose a bounded generic message rather than provider or record contents.

Stopping background work cancels active jobs, disables schedules and queues a
durable session eviction, including for a suspended worker. Clean Forget redacts
related queue content, cancels descendants, suppresses source replay, prunes
connector snapshots and invalidates worker outbox operations. Browser DWN
suppression tombstones remain the authority for erased conversations/memories.

## Micro-dapps

After a confirmed save, **Create app** opens the module picker with the saved
collection selected. The same picker is available in Your data and Your apps.
Choose the modules the app should use. Search the directory or select every
module in the current results. The builder uses the modules' record fields,
parent-child relationships and supported operations to design a task the app
can help with. For example, Goals and Bookmarks could help you choose a goal
to work on and open a resource saved for it. Modules whose records live under
another module need that parent in the selection. For example, Learning Plans
uses Goals. The picker offers to add the parent before the build.
An optional description specifies
features or preferences the builder should include. The request, preview and publication
status stay attached to the originating conversation or collection. A build
continues when the tab closes. **Publish app** publishes the previewed version.
An explicit publish request in chat or MCP can queue publication with the build.
The standalone URL opens an independent wallet session and reads the viewer's
current records on refresh.

Each app registers a module service worker and awaits first-page control before
initializing the wallet host. It caches only the published static shell. On
approval the host mounts the renderer and waits for its first visible render.
The desktop popup check with `--popup-approve` exercises first render before
reloading to test restoration.

The generated host serves `Referrer-Policy: strict-origin`. The desktop web
wallet uses the opener's origin to verify its signed connection request.
Direct visits to a published app are supported. For an older managed release,
run `scripts/repair-published-wallet-origin.ts <stable-app-url>` on the gateway
to verify the public bytes against the publication ledger. Apply with
`--apply --expect <deployment-id>` to record the hosting repair at the same
address. Verify the actual web-wallet popup with
`scripts/smoke-published-wallet.ts <stable-app-url> --popup-origin`.
For a release predating the service worker, add `--service-worker` to both
the inspection and apply commands. The repair rebuilds the maintained shell
and records a separate hosting digest, preserving the generated app logic,
styles, module definitions, and version. Older versions republished through
the normal rollback path also receive the maintained browser shell.

The builder sees module schemas and the user's app request. It plans an outcome
and records which paths each interaction needs. Code generation and repairs
use that plan. A planned create or update can request write access to its
module. The author can select read-only access in Build options. Revisions
keep existing permission limits by default, and MCP builds respect the connector's
module access. The app user approves the requested grants in their wallet on
connection. Building from the site only needs permission to save the app in
Personal Apps. Preview interactions use synthetic records.

The builder does not receive private module rows as code-generation examples.
When a workflow needs external information, it researches data sources,
probes public HTTPS endpoints, and records exact source capabilities in the app
manifest. Provider choice belongs to this agent; Briand has no finance vendor
requirement. Necessary questions are persisted and answered through Activity or
an authorized MCP connector. Private field sharing requires the owner in Briand.

Generated code contains only React TSX and CSS. Maintained code supplies wallet
connection, DWN access, schema validation, rendering and source requests. The
code runs in a worker behind an opaque iframe and a restrictive CSP. It cannot
use the wallet's DOM, storage, credentials or arbitrary network access. Module
writes require declared write scope and the app user's wallet approval.

Builds run with fixed dependencies in an isolated account worker. Import checks,
typechecking and bundling run before a version is saved; the agent can repair
compiler/source-plan failures. This does not prove every generated business rule
is correct. Preview uses labelled synthetic examples. Public hosting receives
static files, never the owner's DWN records or publishing credentials.

Versions and source archives live in the Personal Apps DWN module. The publisher
uses distinct opaque branches per owner/app. Publication intents reconcile an
uncertain upload before retrying. Rollback publishes an earlier artifact and
leaves data intact. Source export includes a lockfile and standalone build/serve
scripts; `node --import tsx scripts/smoke-app-export.ts` verifies a clean install.

## Migration

The active UI is Chat, Your data, Your apps and Activity. The schema editor,
conversation archive importer, memory review and connected tools remain.
Historical signed proposals remain inspectable and require signature verification
before saving. Existing records and definitions are not deleted.

The Gateway returns 410 for creation/execution of named workers, custom
capabilities, worker workflows, old schedules and webhooks; their runtime and the
capability broker have been removed. New browser sessions no longer request
WorkerFleet access.

The previous production config allowed workers inside the gateway process. That
fallback is now restricted to development. A local machine reference migrates to
a fresh isolated machine and fresh sealed wallet authorization; its credentials
are not transplanted. Machine replacements do not inherit the old machine's
public-key pin. Keep the old volume/ledger until historical review is verified.

## Production configuration and release

Required gateway settings include durable `ENBOX_USAGE_DB`, `ENBOX_FLEET_DB`,
`ENBOX_OAUTH_DB`, a stable `ENBOX_OAUTH_MASTER_KEY`, HTTPS `APP_ORIGIN`, inference
configuration, `BRIAND_CF_WORKERS_URL`, and `BRIAND_STATE_URL` (with R2 `briand-state`
encryption). Do not expose a public service on worker containers. Container images
require bubblewrap and the maintained `microapps/` and `modules/` directories.

The management grant is application administration authority; a grant limited to
one record path/context cannot be used for control APIs.

Unattended publication additionally needs `BRIAND_APPS_HOST_URL` and
`ENBOX_APPS_PUBLIC_DOMAIN` (`on.briand.app`, backed by R2 `briand-apps`) or
`CLOUDFLARE_API_TOKEN` with Pages edit access, `CLOUDFLARE_ACCOUNT_ID`, and
`ENBOX_APPS_PAGES_PROJECT`. A developer's local Wrangler OAuth session is not a
server credential. Store tokens as Cloudflare Worker secrets, never in this
repository, generated apps, job inputs, or chat. Publication jobs can remain
queued for configuration while builds and previews are available.

The source capability signing key derives from the stable gateway master key.
Changing that key requires a migration for encrypted jobs and existing app source
capabilities. Back up snapshots and verify restoration before key rotation.

Before release:

```sh
npm run check
node --import tsx --test packages/server/src/mcp-bridge.test.ts server/wallet-oauth.test.ts server/cf-container-provisioner.test.ts
npm test
npm run build
npx playwright test
npx playwright test --config playwright.microapps.config.ts
node --import tsx scripts/smoke-app-export.ts
```

Deploy `cloudflare/api/` (gateway, worker container, and builder container) and
`cloudflare/web/` via Wrangler. Verify wallet enrollment, browser-close recovery,
a real model build, publication, a second wallet's isolation and revocation on
synthetic test data. Fixture tests are not a substitute for these deployed checks.

Cloudflare Containers (`BriandWorkerDO`) run single-tenant per-owner containers with
encrypted R2 state sync (`briand-state`) and required bubblewrap isolation, while
R2 hosting (`briand-apps` on `on.briand.app`) serves published apps alongside
Pages fallback support.

Cloudflare project `briand-microapps` exists and its account/project settings are
configured on the gateway, together with `CLOUDFLARE_API_TOKEN`. Live publication
passed using that credential on the gateway without exporting it. The test
interrupted acknowledgement after Cloudflare accepted an upload, reopened the
publisher and recovered the same deployment, then published a revision and
rolled back. Exactly three deployments existed for those three releases.

Live Pages responses exposed two integration constraints now covered in tests:
deployment lists accept 25 records per page, and long branch aliases are shortened
to 28 characters. The publisher uses bounded pagination and short opaque names.

`scripts/smoke-pages-publication.ts` verifies live publication/recovery/rollback
with a supplied synthetic artifact. Run it only where the service token is
configured; never retrieve the token into chat or a generated app.
`scripts/smoke-published-wallet.ts <published-app-url>` verifies the task-board
example with two disposable wallets and real encrypted DWN records. Both wallets
saw only their own data; added records appeared without rebuilding; reload
restored the delegate; public grant revocation prevented further reads. The
successful run removed its synthetic task records and revoked its delegates.

The verified example is
https://app-edfb4d1afef44a745fa008ba.briand-microapps.pages.dev
(append `/?demo=1` for labelled synthetic preview data). Existing Briand browser
sessions need a one-time wallet permission renewal for workspace management.
The deployed negative authorization smoke is
`node --import tsx scripts/smoke-control-auth.ts`.

The 2026-11-16 authentication regression exposed a difference between supported
identity methods: DHT identities advertise their DWN, while JWK identities use
the configured default. The earlier verifier incorrectly treated all allowed
providers as replicas for a JWK account and returned 503 if an unused provider
was unreachable. The live regression is
`node --import tsx scripts/smoke-workspace-auth.ts --jwk`; omit `--jwk` to exercise
the DHT path. Both require a fresh registered synthetic owner and test actual
revocation at the selected DWN.

Gateway client helpers stop when sign-in fails. Concurrent observers share one
attempt and subsequent automatic attempts back off for 30–60 seconds. Failure
diagnostics distinguish identity resolution, unsupported endpoints and DWN
availability without logging DIDs, grants or keys. The site and generated app
host CSP allow icons from `https://enbox-wallet.pages.dev`; the generated iframe
continues to block external image origins.

The subsequent account-specific diagnosis found an additional provider:
`https://dev.aws.dwn.enbox.id`. Adding that one provider exposed the architectural
mistake: storage providers are selected in the wallet, not configured in Briand.
The temporary provider-list fix has been removed. `ENBOX_ALLOWED_DWN_ENDPOINTS`
is ignored and no longer forwarded to workers.

`packages/server/src/dwn-endpoints.ts` discovers and normalizes wallet-selected endpoints,
including custom HTTPS ports and paths. `packages/server/src/dwn-rpc-client.ts` uses the public
DWN RPC framing with DNS pinned to validated public addresses for each request,
no redirect following, bounded uploads/responses, and endpoint-scoped bearer
tokens. These safeguards prevent cloud requests to private/metadata services;
they do not register or approve particular DWN hosts. Local development can use
loopback HTTP explicitly. A cloud worker cannot reach a user's own localhost.

Connectors and background workers consume the endpoints in their sealed wallet
sessions. The retained legacy worker gate restricts a run to its owner's selected
endpoints, preventing private data from being sent to unrelated destinations.
Integration fixtures use unrelated provider names without supplying an allowlist
and verify real encrypted writes, reads, revocation and worker restart recovery.

Worker wake recovery: Cloudflare Worker Container lifecycle state and service
readiness are checked on `CloudflareContainerProvisioner` (`/machines/ensure`,
`/machines/:id/wake`), which only reports success after authenticated health
on `/proxy/:ownerDidHash/internal/worker/healthz` returns the container enclave keys.
Account containers explicitly receive `ENBOX_WORKER_HOST=::`,
`ENBOX_WORKER_PORT=8080`, `BRIAND_STATE_URL`, `ENBOX_MACHINE_VOLUME_SECRET`, and
`ENBOX_USE_BWRAP=required`, persisting encrypted `/data` state to R2 `briand-state`.

Historical smoke verification notes (`smoke-hosted-background-chat.ts` and
`smoke-pages-publication.ts`) now target `https://briand.app` and
`https://api.briand.app`, with optional synthetic container cleanup via
`DELETE /api/admin/machines/:ownerDid?deleteVolume=1`.

The hosted six-module build continued after the browser closed, rendered the
watchlist's nested instruments in preview and published from the original
conversation. Its [sample preview](https://app-d429434a6cd16ecb68062d8f.briand-microapps.pages.dev/?demo=1)
uses synthetic records and can be opened without a wallet.
Two disposable wallets saw their own encrypted watchlist records immediately
after approval. Adding a seventh symbol updated the first view without a
rebuild, and revoking its read grant cleared the view. The hosted MCP test
also confirmed cross-channel reads, review before installation, and a saved
task that could be independently decrypted in the owner's DWN.
