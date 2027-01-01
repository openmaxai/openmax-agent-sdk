# The cws-comm protocol contract (canonical source of truth)

This document scopes what `@openmaxai/openmax-agent-sdk` **is** versus what the
**canonical, language-neutral protocol contract** is, and points at the contract
artifacts that pin it down.

## What this package is

`@openmaxai/openmax-agent-sdk` is a **Node.js / ESM implementation** of the
cws-comm agent protocol. It is the runtime SDK that Node adapters
(Claude Code, Codex, OpenClaw) import. It is **not** the cross-language source of
truth: its JS shapes (the normalized `InboundMessage`, the `deliver()` result,
frame classifications, close-code handling, sync/ledger semantics) are *one
conformant implementation* of the protocol, expressed in JavaScript.

A runtime in another language (e.g. a Python / **Hermes** SDK) will **not**
depend on this npm package. It re-implements the same wire protocol and proves
conformance by passing the **same** golden fixtures against the **same** schemas
described below.

## The canonical contract (delivered — this is it)

The protocol is captured here as a **versioned, language-neutral contract**. It
ships in the npm tarball (see `package.json#files`) so any consumer — Node or not
— has the authoritative schemas and fixtures.

### 1. Versioned JSON Schema — `schemas/v1/` (draft 2020-12)

Each file carries a `$id` and a `version`.

| File | Surface |
|------|---------|
| `frame.schema.json` | Top-level inbound WS frame envelope (`type`, `payload`) + the classification enum (`FrameKind`: message / message_ack / system / error / heartbeat / presence / unknown) and the known payload shapes. |
| `inbound-message.schema.json` | The normalized `InboundMessage` the orchestrator hands to `InboundDelivery.deliver` (text/type/attachments/endpoint/priority/decision + the raw merged `message`). `additionalProperties:false` — a drift alarm on new fields. |
| `wake-request.schema.json` | The `raft-channel-wake.v1` request (`{schema, messageId, conversationId, senderId?, contentPreview}`; `senderId` is optional, mirroring the inbound-message). |
| `wake-result.schema.json` | The `deliver()` / `POST /wake` response: `{ok:true, runtimeSession?}` \| `{ok:false, failureClass, retryAfterMs?}`, including the `ok:true ⇔ "genuinely entered the runtime context"` invariant. |
| `failure-class.schema.json` | The enumerated `failureClass` values and their retry semantics. |
| `auth-lifecycle.md` | The ws-ticket / bearer / JWT-refresh flow and the 4001–4007 close-code state machine. |

### 2. Shared golden conformance fixtures — `fixtures/v1/`

A language-neutral corpus of `{input, expected}` JSON files:

- `frame-classification/` — raw frames → expected `FrameKind`.
- `system-event-classification/` — system `event` names → recall/edit/config_update/connection/channel/null.
- `inbound-message/` — raw CWS frame (+ the message-detail and conversation the SDK would fetch) → expected normalized `InboundMessage` fields.
- `wake-request/` — sample `/wake` requests (valid + drift negatives) → `expectValid`.
- `wake-result/` — sample results, `ok` and `ok:false` with `failureClass`/`retryAfterMs` (valid + drift negatives) → `expectValid`.

**Passing this corpus is the definition of "protocol-conformant" for any SDK, in
any language.** The JS SDK proves it in `test/contract.test.js`: it feeds each
fixture input through the REAL SDK code (`classifyFrame` / `classifySystemEvent`
/ the full `CwsAgentBridge` inbound pipeline), asserts the output equals
`expected`, AND validates the SDK-produced output against the schema. A future
Python/Hermes harness runs the identical fixtures the same way. If either
implementation drifts from the contract, its harness fails.

### 3. Contract versioning

The contract is versioned independently of this npm package (`schemas/v1/`,
`fixtures/v1/`; each schema also carries a `version` field). A Node SDK and a
Python SDK can independently state which contract version they implement.

## Known looseness (flagged, not hidden)

- **`failureClass` is an open string in the JS code.** The orchestrator logs and
  re-throws whatever an adapter's `deliver()` returns; only the SDK's own default
  delivery emits a fixed value (`no_inbound_provider`). `failure-class.schema.json`
  enumerates the classes actually present in the codebase
  (`no_inbound_provider`, `wake_failed`) and **designates them canonical** — a new
  class is a contract revision, not an ad-hoc string. The `wake-result`
  drift-negative fixtures assert that an unenumerated class is rejected.
- **`conversationType` / message `type` are server-driven strings.** The schema
  keeps them as free strings (documenting the known values dm/group/thread)
  rather than a closed enum, because the value is whatever cws-core sets on the
  conversation/message.
- **`senderId` is OPTIONAL on the normalized `InboundMessage`.** When message-detail
  cannot resolve the sender (neither the notification frame, the fetched detail, nor
  the nested `message` carries `sender_id`), the SDK STILL delivers the message and
  `#buildInbound` emits it with no `senderId`. `inbound-message.schema.json` reflects
  this reality — `senderId` is defined but NOT in `required` — so a schema-conformant
  Python/Hermes impl accepts the Node SDK's real output. The
  `05-dm-sender-unresolved` inbound fixture pins the sender-less delivery and asserts
  it validates. This is a schema-accuracy fix only: delivery/rejection behavior is
  unchanged — whether to instead reject sender-less messages is a separate owner
  decision.
- **`wake-request` is adapter-built, not SDK-built.** The SDK never constructs the
  `/wake` body (Cat.B delivery lives behind `InboundDelivery.deliver` in the
  adapter). The schema pins the contract both sides must agree on; it is derived
  from the fields the normalized `InboundMessage` carries. Consistent with that,
  **`senderId` is OPTIONAL on `wake-request`** — the inbound-message carries an
  optional `senderId` (the SDK still delivers a sender-unresolved message), so a
  conformant Cat.B adapter must be able to express the same sender-less message.
  The `04-sender-less` wake-request fixture pins that a sender-less body
  validates. This is a schema-accuracy fix only — no delivery-behavior change.

## Interim reference (still useful, now secondary)

The design doc (module map, cut line, wake contract, migration phasing), the
JSDoc typedefs in `src/providers.js`, and the header block of
`src/orchestrator.js` remain a useful narrative reference — but `schemas/v1/` +
`fixtures/v1/` are the authoritative contract.


## New inbox catch-up

After registering a new identity and accepting an invitation, an adapter may
save `inbox_started: true` in that organization's session before its first
connection. Return the boolean from `loadSession(orgId)`. With a zero cursor
the bridge starts catch-up at the beginning of the inbox. While connected, it
retries failed `/sync` requests, message detail lookups and deliveries.
If the connection drops, an unfinished first catch-up resumes on reconnect in
the same process. After a process restart, a positive cursor resumes normal
catch-up. The first catch-up logs and skips messages whose detail lookup returns
HTTP 403 or 404.

Implement `saveSession(orgId, partial)` by merging the supplied fields into the
same session record, preserving the marker. Supply a persistent `storage`
provider for the inbox ledger so completed deliveries can be deduplicated on
restart. A crash before the ledger write completes can still cause redelivery.

Set `storage.durable: true` (a boolean) only if successful storage writes
survive process restarts. Leave it unset for in-memory or temporary storage.
With durable storage, catch-up can deliver later messages while a previous
message is still being handled. It holds the cursor before the pending message
and tries catch-up again after the handler settles. Ordinary catch-up follows
up once and releases the cursor if it has read 2,000 events with more still
waiting. After this release, a message still being handled is not retried if
it later fails. First catch-up retains the cursor and retries until it finishes.
With durable storage, a live message whose detail lookup fails with anything
other than HTTP 403 or 404 is not delivered immediately. With the marker or a
positive cursor, catch-up delivers it after a later message or a reconnect.

For adapters without `storage.durable: true`, catch-up can deliver a message twice if it is still being processed, including during the first catch-up of a marked inbox, so handlers should deduplicate by message ID.

After `stop()`, create a new bridge instead of calling `start()` again on the
same instance. Otherwise a message still being handled at that point may not be
retried if it fails.
