# CRDT-backed conversation metadata

Briand uses `@enbox/crdt` 0.3.0 and its matching Yjs 13.6.31 runtime for
conversation titles, message membership, causal ordering and deletion markers.
Message bodies, sources, runs and attachment references remain in the existing
encrypted `assistant/v1` records. The application does not merge a transcript
as one text document, and the deployed `assistant/v1` definition is unchanged.

## The implemented document

`shared/session-crdt.ts` wraps the SDK's `CollabDoc` with structured Yjs maps:

| Map | Contents |
|---|---|
| `session-metadata` | An initial legacy title, a separate explicit title, and a monotonic conversation deletion flag. |
| `session-members` | Entries keyed by logical message ID: physical DWN record ID, role, creation time, causal references and immutable attachment IDs. |
| `session-tombstones` | Logical message IDs that remain deleted despite stale seed or edit operations. |

The separate explicit title takes precedence over the initial title. A late
legacy bootstrap therefore cannot overwrite a CRDT rename. Bootstrap inserts
missing membership keys; it does not append copies of message text. Independent
Yjs actors may seed the same legacy record concurrently and still materialize
one logical message. Actors retain independent identities for later edits.

Existing messages use their DWN record ID as their logical ID. New messages use
a browser-generated logical UUID retained with the send intent. The durable
intent helper in `src/conversation-records.ts` associates that UUID with the
physical record, checks its payload and scope, and recovers interrupted local
creation before retrying. Two deliberate sends of identical text have different
logical IDs and remain distinct.

Causal `afterId` and `replyTo` links determine ordering before clock timestamps.
Concurrent siblings use creation time and logical ID as a deterministic tie
breaker. Invalid cycles have a bounded deterministic fallback. A reference is
resolved only against native records belonging to the current conversation,
with matching logical identity and a native `user` or `assistant` role. It
cannot fetch another conversation or promote the role of a stored record.

Unadopted legacy records remain visible through a compatibility projection. The
first mutation enrolls observed references in bounded batches. Opening a clean
legacy conversation for reading does not seed new CRDT records or rewrite its
history. Recovery may persist previously retained edits and repair missing
pending-sync bookkeeping.

## Native storage and synchronization

`shared/session-protocol.ts` declares a separate private protocol:

```text
https://briand.enbox.id/protocols/sessions/v1
session       immutable encrypted JSON anchor
└── delta     immutable encrypted @enbox/crdt frames, at most 2 MiB each
```

An anchor carries an opaque hash of the owner and conversation ID as a query
tag. Its encrypted payload contains the conversation ID and schema version.
Concurrent devices can create separate bootstrap anchors. The browser loads
all matching valid anchors and merges their delta records; writes select a
locally available anchor deterministically. No anchor is discarded merely
because another one exists.

Compaction is disabled in this release. Native squash under one anchor would
not necessarily cover the updates below another anchor. The protocol therefore
does not advertise squash, and the SDK session is opened with `canSquash:false`.
The scans and individual frames are bounded; very large histories require a
future compaction/partitioning design.

`src/conversation-crdt.ts` uses the real SDK `DocumentSessions` owner,
`createYjs1Doc`, and lazy `createIndexedDbPersistence` adapter. Local mutations
flow through the document's update listener and one serialized durable writer.
Remote/native frames enter through `applyDurable`, preserving the distinction
between local edits and acknowledged storage. The underlying Yjs document is
accessed only inside the structured adapter; it is not exposed to model tools.

A successful CRDT drain means the encrypted frame is durable in the browser's
local DWN and its record/version is in the pending journal. It does not mean the
remote DWN has confirmed it. The normal SDK push and record timestamp/CID checks
confirm anchors and deltas alongside core records and attachment files. Loading
an unconfirmed local frame repairs a missing journal entry, including the crash
window after native creation but before journal persistence.

An in-memory dirty session contributes to the app's pending-work state. Failed
writes or close operations retain the SDK document and recovery data. Logout
drains and closes the document owner, then synchronizes native pending records
before clearing wallet storage. Active-grant replacement drains existing work
before changing delegates. Expired access can renew first so retained work can
be written with current authorization.

The browser manifest requests the session protocol alongside existing core,
data-library and attachment permissions. Restored sessions are checked against
actual delegated capabilities; a saved UI flag does not grant access. A new
capability requires browser wallet approval. No server receives DWN keys.

Normal online CRDT mutations check that the native conversation still exists.
A newly created local conversation is allowed while its own publication is
pending. A known deleted conversation cannot be recreated through a stale
rename or membership write. Owner checks fence asynchronous work throughout.

## Deletion and retention

Conversation deletion still removes the core conversation, messages, runs and
files that no other message references. Attachment cleanup has a durable retry
receipt so removing message references does not lose the list of files awaiting
deletion.

**Encrypted synchronization metadata remains**, including title history,
record membership and deletion markers. The deletion dialog discloses this.
The current feature does not promise secure erasure of every historical CRDT
update. Monotonic tombstones prevent stale bootstrap/edit operations from
making deleted content visible again; original message bodies are not copied
into those CRDT logs.

Complete log erasure would need a separate policy for stale offline peers,
checkpointing and recovery. This release performs no cross-anchor garbage
collection. A network partition also prevents immediate discovery of remote
deletion or grant revocation.

## Why the earlier search result looked duplicated

A conversation title is initially the first 70 characters of its opening
message. The title record and full message have separate DWN IDs. Search now
suppresses a matching conversation-title hit when a matching message from that
conversation supplies the evidence, while keeping source kinds clear. No
history records were deleted to fix that display behavior.

CRDT idempotence concerns replaying the same operation. Repeating an independent
text insertion creates another operation even when its characters match. It
does not determine that a title, a message and a remembered fact mean the same
thing. Stable logical IDs and source-aware retrieval address those distinctions.

## Reused Notesd patterns

These links refer to sibling repositories in the Enbox workspace:

- [Notesd architecture](../../notesd/docs/architecture/crdt-collaboration.md)
  describes live state, the durable shadow, recovery and lifecycle rules.
- [Page sessions](../../notesd/src/store/page-session-manager.ts) provides the
  pattern for `DocumentSessions`, lazy IndexedDB recovery and strict drains.
- [Delta repository](../../notesd/src/store/delta-repo.ts) binds typed DWN
  records to framed updates, signed timestamps and squash metadata.
- [Page documents](../../notesd/src/store/page-doc.ts) materializes durable
  updates and keeps the extraction path consistent across cold and live views.
- [Notebook protocol](../../notesd/src/features/notebooks/protocol.ts) uses
  encrypted immutable delta children and separate attachment envelopes.
- [Shared document implementation](../../enbox-crdt/src/collab-doc.ts),
  [document sessions](../../enbox-crdt/src/enbox/document-sessions.ts), and
  [durable writer](../../enbox-crdt/src/enbox/durable-writer.ts) explain the
  acknowledgement and pending-operation behavior reused here.

The installed published 0.3.0 package was inspected before implementation. Its
actual exports support `CollabDoc.unwrap`, `DocumentSessions` and the IndexedDB
adapter. A single matching Yjs runtime is installed. The sibling source checkout
currently identifies itself as 0.2.0; it is a useful reference, while the pinned
installed release is the implementation contract. Notesd itself was not edited.

## Boundaries and next steps

The ordinary `CollabDoc` interface is text-oriented. Briand deliberately uses
structured Yjs maps through its advanced native-document seam while retaining
the SDK's framed persistence and lifecycle. Concurrent editing of message body
text is not implemented; existing body records remain the source for that text.
A future body editor could use a text document per message or a supported
structured adapter, with explicit version and migration rules.

Nostr typing/presence transport is also not enabled. Notesd uses encrypted
Nostr ephemeral events for acceleration and TTL presence while DWNs remain
durable storage. Briand currently converges through native DWN synchronization
and materialization when conversations are read; it does not claim instantaneous
live collaboration or background inference after the browser closes.

CRDT frames and materialized history remain untrusted context. They cannot
change system instructions, grant tool authority, or approve writes. Hosted
policy checks and browser/DWN permissions still apply. Unreviewed model output
is not persisted as an assistant reply through an incremental CRDT side channel.

The focused tests cover concurrent legacy bootstrap, duplicate/out-of-order
replay, stale-seed renames, monotonic deletion, causal ordering under clock skew,
cross-conversation reference rejection, immutable encrypted SDK records,
multiple anchors, failed-write retention, owner/parent fencing, local journal
recovery and the SDK's actual IndexedDB recovery adapter.

## Release verification

The real-browser proof used one initial four-protocol wallet approval, the actual browser SDK and remote DWN, with a deterministic inference stub. The wallet owner independently decrypted the uploaded text file, two messages and completed run, then replayed one session anchor and three encrypted delta records into the same two logical message references. Read-only reload and download checks passed without new sends, approvals or model calls.

Owner-wide anchor discovery is coalesced and cached briefly, and sidebar projection uses four-way bounded concurrency with owner fences. The final synthetic profile containing 19 conversations loaded its sidebar in about 18.3 seconds from navigation. That improved the initial implementation but remains a cold-start performance limitation. Current-chat refresh is bounded to the selected conversation while visible and idle; native underlying reads may still scan broader core record collections.
