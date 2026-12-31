# Pulse Upload Protocol

<!-- BEGIN GENERATED: protocol-version (from package.json pulseProtocol — edit that, then run `npm run protocol`) -->
| | |
|---|---|
| Spec revision | `2.11` |
| Protocol majors accepted | 2 |
<!-- END GENERATED: protocol-version -->

This document specifies the wire contract between a Pulse client and any
server that wants to receive uploads from it. It is independent of
`@mieweb/pulsevault` — a server that implements everything in this document
is Pulse-compatible whether or not it uses this package. `@mieweb/pulsevault`
is the reference implementation.

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHOULD**, **SHOULD
NOT**, and **MAY** in this document are to be interpreted as described in
[RFC 2119](https://www.ietf.org/rfc/rfc2119.txt).

## 1. Overview

A server (the "operator") mints an `artifactId` and a capability `token`,
then returns them to a Pulse client as an anonymous reservation (§2.1) or
presents them via a deep link or QR code (§3). The client uploads the
artifact's bytes to the server using the [TUS v1
resumable upload protocol](https://tus.io/protocols/resumable-upload) (§4),
authenticated with the token on every request (§5). The server validates,
stores, and serves the finished artifact (§6, §7).

No central authority is involved. Any server implementing this document MAY
be used by any Pulse client. Lifecycle decisions — `artifactId` minting,
token issuance, expiry policy, secret rotation, revocation — are entirely the
operator's responsibility (§5.4). This document fixes the wire shape only,
never the policy behind it.

## 2. Capability discovery

A server MUST expose an unauthenticated `GET {prefix}/capabilities` endpoint.
Its JSON body is defined by
[`protocol/schemas/capabilities.schema.json`](protocol/schemas/capabilities.schema.json):

<!-- BEGIN GENERATED: capabilities (from protocol/schemas/capabilities.schema.json — edit that, then run `npm run protocol`) -->
| Field | Type | Required | Description |
|---|---|---|---|
| `protocolVersion` | integer | Yes | Protocol major this server implements. Also sent as the `Protocol-Version` header on every response. |
| `protocolRevision` | string | Yes | Spec revision this server implements, `major.minor`. The minor counts additions older clients can ignore. |
| `minSupportedVersion` | integer | Yes | Oldest protocol major this server accepts. Clients whose newest protocol is older get 426 Upgrade Required. |
| `maxSupportedVersion` | integer | Yes | Newest protocol major this server accepts. |
| `kinds` | string[] | Yes | Artifact kinds this server accepts. |
| `allowedExtensions` | object | Yes | Allowed file extensions per kind, lowercase with the leading dot. |
| `maxUploadSize` | number | Yes | Largest artifact the server accepts, in bytes. |
| `checksum` | object | Yes | Checksum algorithms accepted in `Upload-Metadata.checksum`. |
| `singleFileMp4` | boolean | No | Since 2.8. True when the server accepts a single published Pulse MP4 (mp4-v1) and preserves its original bytes. Clients use the related-artifact upload when false or absent. |
| `anonymousReservations` | `true` | No | When true, the host accepts an unauthenticated POST {prefix}/reservations for a fresh upload capability (§2.1). An absent field means the host does not advertise this option. |
| `videoReplies` | `true` | No | When true, viewers can list and reserve separate video replies at {prefix}/artifacts/{id}/replies (§2.2). Absence means disabled. |
| `viewLinks` | boolean | No | Whether `POST {prefix}/artifacts/<id>/view-link` mints read-only view links (§6.4). Absent before protocol 2.2, which a client treats as false. |
<!-- END GENERATED: capabilities -->

A client pairs only if its protocol range overlaps
`[minSupportedVersion, maxSupportedVersion]` (§7). If it doesn't, the client
MUST NOT pair, and SHOULD show an actionable message ("update the app" /
"this server needs an update") rather than a generic error. A client MUST
ignore fields it doesn't recognize.

`checksum.algorithms` describes capability, not whether verification is
actually wired in for every upload — a server MAY list an algorithm it's
capable of checking even where the operator hasn't enabled that check. A
client MUST treat an absent or empty list as "no checksum verification".

A server response to this endpoint MUST NOT include any secret. Every other
response from the server MUST include a `Protocol-Version` header carrying
the integer from `protocolVersion`.

### 2.1 Anonymous upload reservations (optional)

An operator that accepts a new upload without an existing session or pairing
link MAY implement `POST {prefix}/reservations` on its host and advertise
`anonymousReservations: true` in discovery. The client checks for that flag
before requesting a reservation. The request requires no body, credentials or
QR scan.

On success the host returns HTTP `201` and a JSON object with the following fields.

| Field | Meaning |
|---|---|
| `artifactId` | A fresh, server-generated UUID for the video. |
| `token` | The upload capability scoped to this reservation (§5.4). |
| `server` | The full public base URL of the upload server, including its path prefix (§3). |
| `expiresAt` | Expiry of the upload capability, in whole seconds since the Unix epoch. |
| `upload` | Optional pairing link (§3) carrying the same server, artifact ID and token. |

The client uses these credentials for the usual authenticated TUS upload (§4).
The host controls issuance and expiry and supplies the reservation route.
The reference plugin and core advertise the endpoint when configured.

### 2.2 Video replies (optional)

A host that offers anonymous reservations and view links MAY enable
`videoReplies`. With this flag, viewers of a published video may see its direct
replies and post their own. Both calls use the original video's **view** token
as an Authorization bearer over HTTPS. The token demonstrates access to the
parent. It confers no permission to change the parent or upload under its ID.

- `POST {prefix}/artifacts/{id}/replies` takes JSON `{"atMs": 3200}` with a
  nonnegative integer playhead in milliseconds (at most 2147483647). It
  returns a fresh §2.1 reservation with `replyTo` containing the parent's
  `artifactId` and the same `atMs`. Use the new upload credential for this
  video. Clients must confirm the association before sending any bytes.
  Publishing separately still uses §2.1. The two operations require distinct
  user choices. Never silently switch between them.
- `GET {prefix}/artifacts/{id}/replies` returns a JSON object with `replies`,
  up to 50 direct children in newest-first order. Each has `artifactId`,
  `atMs` and a read-only `token` for that child. If the response includes
  a positive integer `nextBefore`, request the next page with
  `?before=<nextBefore>`. Repeat with a child's own view token to follow a
  nested thread. Clamp untrusted timestamps to the movie's duration.

The host lists a reply only after the child video is ready and its owner
requests a playback link. Listing never grants access back up the tree.
The host bounds child credentials by the viewer's access and the child's
publication lifetime. Responses are private and must not be cached. Keep
tokens out of indexes, navigation history and logs. A disabled host omits
the flag and returns 404 on both routes. Previously issued media links
remain valid under their existing expiry policy.

## 3. Pairing (deep link)

A server presents a pairing link or QR code in one of two equivalent forms
(since 2.4), carrying the same parameters:

```
pulsecam://?v=1&artifactId=<uuid>&server=<origin>&token=<token>
https://mieweb.github.io/pulse/open#v=1&artifactId=<uuid>&server=<origin>&token=<token>
```

- **`pulsecam://`**: the parameters are the query string. Every Pulse release
  opens it, but phone cameras and browsers don't open custom schemes reliably.
- **`https://`**: a Universal Link (iOS) / App Link (Android) on the link host
  the Pulse app claims. When Pulse is installed the OS opens it straight from
  the link; when it isn't, the link opens a static page that sends the person
  to the store and offers a `pulsecam://` fallback. The parameters are the
  **fragment**, which is never sent in an HTTP request, so the link host never
  receives the token. The link host is fixed (an app can only claim domains it
  was built with); `server` still points at the deployment's own server, so
  uploads never touch the link host.

In both forms the parameters are encoded as
`application/x-www-form-urlencoded` in UTF-8: `name=value` pairs joined by
`&`, a space written `+` or `%20`, and every other reserved character
percent-encoded. A client MUST decode them that way, so a `+` in a value is a
space.

A client that accepts the `https://` form MUST treat it exactly like the
`pulsecam://` form with the same parameters. A server that wants every Pulse
release to open its links directly keeps the `pulsecam://` form until the
releases that claim the link host are installed.

- `v` (REQUIRED): the deep-link schema version. A client MUST refuse and
  explain (not silently misparse) a `v` it doesn't recognize.
- `artifactId` (REQUIRED): a UUID minted by the server. The client uses this
  directly as the `artifactId` in `Upload-Metadata` (§4) — it MUST NOT
  perform a separate "reserve" round-trip when an `artifactId` is already
  present in the link.
- `server` (REQUIRED): the full **base URL** to upload to — origin plus
  whatever path prefix the operator mounted the upload routes under (e.g.
  `https://vault.example.org/pulsevault`), not merely the origin. A client
  MUST treat every route in §2/§4/§6 as `${server}/<path>` and MUST NOT
  assume or invent a separate prefix of its own. A client MUST reject any
  `server` value that is not `https://`, with the sole exception of
  `http://localhost` or a private IP literal for local development — this
  exception MUST NOT be silently extended to any other plaintext origin.
- `token` (OPTIONAL): a credential the client forwards unchanged on every
  subsequent request (§5). It is the server's to define and a client needs to
  understand none of it; the two things a client MAY read from it are in
  §5.6. Servers SHOULD treat this as short-lived and scoped to the
  `artifactId` (or a session it anchors, §5.4), not a standing general
  credential — see §5.4 for the recommended (but not required) capability-
  token shape.

A client SHOULD ignore parameters it does not recognize, so links minted by
an older or newer server stay valid. The parameters are defined by
[`protocol/schemas/deep-link.schema.json`](protocol/schemas/deep-link.schema.json).

A client SHOULD display the server's origin (and, where feasible, its TLS
certificate fingerprint) to the user before uploading anything, rather than
silently proceeding — this is a trust-on-first-use decision the user should
be able to see and decline.

### 3.1 Link hints (optional, protocol 2.7)

A link is one upload. It MAY also say which place in the operator's app that
upload is for and what to call it, so the client can open its recorder on what
it already has for that place instead of starting empty. A client that
predates this ignores all of it.

**The place is in the token, not the link.** The operator's key for the place
— a ticket, a team's update, a library — is the `ref` claim of the link's
`token` (§5.4), and nowhere else: there is no `ref` parameter. A client reads
it from the token as §5.6 says, and keeps what it has for a place — the
recording in progress, the link to upload it with — under `server` + `ref`.
A newer link to the same place takes over from the one the place holds, so the
next upload for the place uses the newer link's `artifactId` and `token`; §5.6
defines "the same place", "newer", and when the newer link may take over. A
link whose token has no readable `ref` — an older server, a token of another
shape, no token — is a plain link, handled exactly as before, and the
parameters below are ignored on it.

The key is signed into the token, so a server that verifies its tokens refuses
one whose `ref` was changed, and nobody can build a link that points someone's
place, and the recording made for it, at an upload of their own. That holds
only under the conditions of §5.6: the server verifies the token on every
request, and the operator uses a different `ref` for every owner and place.
The client can't check the signature itself.

Four optional parameters say what to call things. They act only on a link
whose token carries a `ref`:

- `label` (≤ 60 characters): what to call the place, e.g. a ticket's title.
- `name` (≤ 80 characters): what to name a new recording made for the place,
  e.g. "Huddle update". Absent, the recording starts unnamed.
- `app` (≤ 30 characters): the name of the operator's app, shown with `label`.
- `return` (≤ 512 characters): a page in the operator's app to go back to
  after the upload, held to the same `https://` rule as `server`, with no
  username or password. A client MUST ignore one that breaks any of this.

A character, here and in §5.4 and §5.6, is a Unicode code point — not a byte,
and not a UTF-16 code unit.

They are **not signed**: text from whoever built the link, who may not be the
operator. A client:

- MUST NOT treat them as coming from the server, nor let them change where
  anything is uploaded or which place a link is for.
- MUST show `label`, `name` and `app` as plain text on one line, never as
  markup. Before showing them it SHOULD replace control characters (C0 and C1,
  and the line and paragraph separators U+2028 and U+2029) with a space, drop
  bidirectional-formatting characters (the Unicode `Bidi_Control` property),
  trim them, and cut them at the lengths above.
- MUST open `return` only when the person asks for it (a tap), never by
  itself, and MUST NOT add the token or anything else to it. It SHOULD show
  the URL's host: an `app` beside it says nothing about where it leads.

Every parameter travels in clear in the link, in its QR code, and wherever a
link is logged or previewed, so an operator SHOULD keep anything private out
of `label` and `name`. A link read from a QR code is opened on another device
than the page that shows it — there is no page to go back to, and a shorter
link is an easier code — so an operator SHOULD leave `app` and `return` off
it.

## 4. Upload transport (TUS)

Upload transport MUST be [TUS v1](https://tus.io/protocols/resumable-upload)
core protocol (creation + core resumable upload). A server MUST mount:

| Method | Path | Purpose |
|---|---|---|
| `POST` | `{prefix}/upload` | Create a resumable upload |
| `PATCH` | `{prefix}/upload/<id>` | Append a chunk at `Upload-Offset` |
| `HEAD` | `{prefix}/upload/<id>` | Query the current offset |
| `DELETE` | `{prefix}/upload/<id>` | Delete the upload and its artifact, in flight or finished |

`PATCH` bodies MUST be the raw bytes for that offset
(`Content-Type: application/offset+octet-stream`) — never base64-encoded or
wrapped in another envelope.

### 4.1 `Upload-Metadata`

The TUS `Upload-Metadata` header (comma-separated `<key> <base64(value)>`
pairs) MUST be parsed for at least:

<!-- BEGIN GENERATED: upload-metadata (from protocol/schemas/upload-metadata.schema.json — edit that, then run `npm run protocol`) -->
| Key | Type | Required | Description |
|---|---|---|---|
| `artifactId` | string (uuid) | Yes | The artifact's id. For the video it's the pairing link's `artifactId`; related artifacts use a fresh UUID. Legacy aliases `videoid` and `projectid` are still accepted. |
| `filename` | string | Yes | Original file name. Its extension must be allowed for `kind` (see `/capabilities`). |
| `kind` | `video`, `project`, `captions`, `thumbnail` | No | Artifact kind. Defaults to `video`. |
| `pulseFormat` | `mp4-v1` | No | Since 2.8. Set to mp4-v1 on a single published MP4 video anchor after the server advertises singleFileMp4: true. Omit for the related-artifact upload. |
| `relatedTo` | string (uuid) | No | The artifact this one belongs to: the video, for its captions, beat manifest and thumbnail. A capability token for the video also authorizes artifacts related to it. |
| `checksum` | string | No | `<algorithm>:<hex digest>` of the finished file, verified by servers that check checksums. |
| `name` | string | No | Display title (the draft name), sent on the video. Display-only; servers trim and cap it. |
| `appVersion` | string | No | Since 2.1. Version of the app that uploaded it, e.g. `2.1.0 (45)`. Stored with the artifact. Display-only; servers trim and cap it. |
<!-- END GENERATED: upload-metadata -->

`name` and `appVersion` are display metadata only: they MUST NOT influence
storage paths, routing, or authorization, and consumers MUST escape them for
their output context.

Metadata values are base64 per the TUS spec; a free-form value such as `name`
MUST be base64 of its **UTF-8** bytes. A client that base64-encodes a raw
Latin-1 string (e.g. a browser `btoa()`) corrupts any non-ASCII title (accents,
emoji), so encode the UTF-8 bytes explicitly.

A client MUST always send `artifactId` (not only the legacy aliases) on new
uploads. A server MUST continue accepting `videoid`/`projectid` as aliases
for `artifactId` for back-compat with clients built before `artifactId`
was the only spelling — this alias requirement holds until a protocol major
removes it (§7).

### 4.2 Resumption

A client MUST always issue a `HEAD` request to learn the authoritative
offset before resuming an interrupted upload — it MUST NOT trust a locally
cached byte count, which can be stale (server restart, a partial write that
never committed, clock differences between client and a previous session).

### 4.3 `Location` header validation

The TUS spec permits the `POST /upload` response's `Location` header to be
absolute or relative, and takes no position on where it may point. A client
MUST resolve `Location` against the request's own origin and MUST reject
(rather than follow) a result whose origin differs from the server it is
already talking to. Without this check, a malicious or compromised server
could return an absolute `Location` on a different host and receive every
subsequent `HEAD`/`PATCH`/`DELETE` request for that upload — each carrying
the bearer token per §5.1 — redirecting the credential to that host instead.
This is the "token redirect" threat named in
[RFC 6750 §10.4](https://datatracker.ietf.org/doc/html/rfc6750#section-10.4)
(a bearer token accepted by, or in this case sent to, a party other than the
one it was issued for) and matches the same-origin validation
[OWASP recommends](https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html)
for any server-supplied redirect target before resending credentials.

### 4.4 Consistent request routing (server-side)

A server implementation MUST resolve which artifact a `PATCH`/`HEAD`/`DELETE`
request under `{prefix}/upload/<id>` applies to the same way for every
purpose within that request — the identifier an authorization check is run
against MUST be the exact identifier the request is actually applied to. A
server MUST NOT use one code path (e.g. a hand-rolled URL parser feeding an
`authorize` hook) to decide "which artifact is this for" and a different code
path (e.g. an underlying TUS library's own request routing) to decide "which
artifact do I actually read or write" — any divergence between the two lets a
party authorized for one artifact write to, or probe, a different artifact
they are not authorized for, by exploiting a URL shape the two parsers
disagree on (e.g. extra path segments after the real id, which many routers
accept on a wildcard route). Where a server is layered over an existing TUS
implementation, resolve the identifier for authorization by calling that
library's own identifier-resolution logic directly (or an exact copy of it)
rather than an independent reimplementation — two parsers that happen to
agree on well-formed requests can still silently disagree on adversarial
ones.

## 5. Authentication

### 5.1 Token transport

A client MUST send the pairing token as `Authorization: Bearer <token>` on
every `POST`/`PATCH`/`HEAD`/`DELETE` request to `{prefix}/upload*`, and SHOULD also
send it as `?token=` on `GET` requests to a watch/playback URL (some servers
validate playback links without requiring a header, e.g. for browser
playback). See §4.3 for why the resource URL these requests target must
itself be validated before the token is attached to a request against it.

### 5.2 Server-side verification

A server MAY implement authentication however it chooses — this document
does not mandate a scheme. A server MUST reject requests it cannot authorize
with `403` (or `401` if no credential was presented at all), and SHOULD do
so before any bytes are accepted for a new upload. This applies uniformly to
every phase of an upload's lifecycle — creation, each `PATCH` chunk, `HEAD`
offset queries, and `DELETE` (both the in-flight-cancel route and the
finalized-artifact route) — not only to the initial `POST`. A server
implementation MUST NOT skip authorization for `PATCH`/`HEAD` merely because
an internal helper failed to recover the artifactId from the resource URL;
that failure MUST be treated as an authorization failure (reject), not as
"no artifactId to check, so allow." See §4.4 for the related requirement
that the artifactId resolved for this check must be the one the request is
actually applied to.

### 5.3 Rejection responses

Error responses MUST be JSON of the shape `{ "ok": false, "error": string }`.

### 5.4 Recommended capability-token shape (non-normative)

Servers that don't already have an auth scheme are encouraged (not required)
to use a stateless, HMAC-signed token with at least:

```json
{ "artifactId": "<uuid>", "iat": 1234567890, "exp": 1234569690, "kid": "2026-06", "issuer": "https://vault.example.org" }
```

`kid` lets a secret rotate with an overlap window instead of instantly
invalidating every outstanding token. `iat` (signed alongside `exp`) closes a
clock-skew gap where signing only expiry would let a slow clock accept an
expired token. `issuer` prevents a token minted by one deployment from being
replayed against a different one that happens to share a secret. A token MAY
authorize an artifact other than the one it names if that artifact declares
the token's `artifactId` as its `relatedTo` (§8) — this lets one token cover
an entire upload session (a pulse's video plus its captions, beat manifest and
thumbnail) rather than requiring one token per artifact.

A token MAY also carry an opaque `ctx` claim (protocol 2.3): host data signed
with the rest — who the upload is for, where it goes — that the server stores
with the artifact the token creates and hands back to its own hooks, so the
host needs no table keyed by artifactId. A client never reads it.

A token MAY carry a `ref` claim (protocol 2.7): the operator's key for the place
the upload goes to, a string of 1–200 characters, one per owner and place,
issued with an `exp`. A client reads it (§3.1, §5.6). The server doesn't act
on it: a token is good or not whatever its `ref`, and a `ref` that isn't such
a string is ignored.

When a token names a pulse's video, a server SHOULD hold the token to the
shape of a pulse (§8): the video only under the token's own `artifactId`, with
no `relatedTo`, and a thumbnail, beat manifest or captions only under another
id, `relatedTo` the token's. Otherwise one token can create any number of
artifacts under ids of the client's choosing, or take the video's own id with a
thumbnail so the video itself can never land.

This shape is exactly what `@mieweb/pulsevault`'s `issueCapabilityToken`/
`verifyCapabilityToken`/`createCapabilityAuthorize` implement, but any server
is free to use its own scheme entirely — only §5.1–§5.3 and §5.6 are
normative.

### 5.5 View tokens (non-normative)

The pairing token is a full capability: whoever holds it can upload to the
artifact, delete it, and create artifacts related to it. A watch link that
carries it is unsafe to share. A server that offers view links (§6.4) mints a
separate **view token** for reading an artifact and the artifacts
`relatedTo` it. A host with video replies enabled also accepts that token
as proof of access to the parent for §2.2. `@mieweb/pulsevault`'s view token has the §5.4 claims plus
`"use": "view"`, and is signed with a key derived from the deployment's
secret, so a verifier that predates view tokens rejects one outright instead of
treating it as an upload capability. `createCapabilityAuthorize` accepts it
only for reading media or its status. Minting a view link for the original
(`share`) needs the pairing token itself, so a view link cannot extend itself.

### 5.6 What a client reads from a token (protocol 2.7)

A token is the server's: a client forwards it unchanged (§5.1) and needs to
understand none of it. From a token of the §5.4 form a client MAY read two
claims, and MUST NOT act on anything else in it:

- `exp`, to show when a link expires and to stop offering an upload the server
  would refuse. The server decides whether a token is still good.
- `ref`, the place the upload is for (§3.1).

**Reading them.** The claims are the part of the token before its first `.`,
decoded as base64url without padding
([RFC 4648 §5](https://www.rfc-editor.org/rfc/rfc4648#section-5)) into the
UTF-8 text of one JSON object. A token with no `.`, or whose first part isn't
that, has no readable claims: a client MUST treat it as a credential it can't
read — no known expiry, no `ref` — and not as expired or as a bad link. A
client MAY also read nothing from a token whose claims lack any of
`artifactId`, `iat`, `exp`, `kid` and `issuer` as
[`capability-token.schema.json`](protocol/schemas/capability-token.schema.json)
types them, so a server that wants its claims read issues all five. `exp` is a
number of seconds since the Unix epoch. `ref` is a string of 1–200 characters
with no unpaired surrogate; a client MUST read any other `ref`, and a `ref` in
a token without a numeric `exp`, as none.

**A client can't verify `ref`.** It has no key, so what it reads is what the
link says, and only the server can tell whether the server signed it. So:

- A server that issues tokens with a `ref` MUST verify the token's signature
  on every request (§5.2), refusing one whose claims were changed. Where
  requests are accepted unverified, anyone can write a token with any `ref`.
- The operator MUST use a different `ref` for every owner and place: two
  people's uploads to the same ticket carry different keys. A key shared
  between owners would let one person's valid link take over another's place.
- A client MUST send the server the token it read the `ref` from, unchanged.

**The same place.** Two links are for the same place when their `server` and
their `ref` are both equal:

- `ref` is compared code point for code point. No Unicode normalization, no
  case folding: `Ticket:42` and `ticket:42` are two places.
- `server` is compared as the string the link carries (decoded, §3), with one
  trailing `/` removed if it ends in one, and otherwise exactly: no case
  folding, and no normalization of the host, the port or the path.
  `https://vault.example.org/pulsevault` and
  `https://vault.example.org/pulsevault/` are one server;
  `https://VAULT.example.org/pulsevault` and
  `https://vault.example.org:443/pulsevault` are two more.

An operator therefore writes `server` the same way in every link, and a
place's `ref` the same way every time.

**Newer.** A place holds one link: the `artifactId` and `token` its next
upload uses. Of two links for a place, the newer is the one whose token
expires later (`exp`); of two that expire at the same second, the one the
client received last. Nothing else orders them: `exp` and `ref` are all a
client may act on. A link that isn't newer than the one the place holds never
takes over; the client opens the place as it is. An operator that wants each
link for a place to take over from the ones before it therefore issues them
with an expiry that never goes down — which one lifetime for all of a place's
links gives by itself.

**Accepted, refused, unknown.** A client learns whether the server takes a
link's token from the status request (§6.5) for the link's `artifactId`,
carrying the link's token (§5.1):

- **Accepted**: the server answers `200`. So does any other request that
  carries the token on a route the server authorizes (§5.2) and that it
  answers with success, such as the upload's creation (§4).
- **Refused**: the server answers `401` or `403`. The client drops the link;
  the place keeps what it has.
- **Unknown**: anything else — `404` from a server without the status route, a
  `5xx`, no answer at all. A client MUST NOT treat unknown as accepted. It MAY
  ask again later.

Until the server has accepted its token, a link's `ref` is **unconfirmed**. An
unconfirmed `ref`:

- MUST NOT replace or discard the link a place already holds. That place keeps
  its link and its recording, and a client opened from the unconfirmed link
  shows the place as it is.
- MAY become the link of a place that holds none — including one whose link
  the server refused, or whose token has expired. Its first upload is then
  what the server accepts or refuses.
- MUST NOT be shown as verified: until the token is accepted, nothing the
  client shows may say that the server or the operator's app vouches for the
  place.

A server that verifies its tokens refuses a forged link, and the place then
still has its real one.

## 6. Storage and validation

### 6.1 Readiness

A server MUST NOT serve (via `GET`) an artifact's bytes until the upload is
fully written and any payload validation has passed. An in-progress or
rejected upload MUST return `404` from the serving route, not partial or
corrupt bytes.

### 6.2 Serving

A server MUST expose `GET {prefix}/artifacts/<artifactId>` returning either
the bytes directly or a redirect to a URL serving them (e.g. a presigned
object-storage URL). The kind is resolved server-side; it is not encoded in
this URL. A server MUST also expose `DELETE {prefix}/artifacts/<artifactId>`.
A TUS `DELETE {prefix}/upload/<id>` removes the artifact the same way,
whether its upload is in flight or finished.

### 6.3 Checksum (optional)

If a server supports checksum verification (advertised via `/capabilities`),
it SHOULD verify the client-supplied `checksum` metadata against the
finished file before marking the upload ready, and MUST reject a mismatch
with `422` and remove the rejected bytes. This is at-rest integrity
verification on the finished artifact — it does not substitute for
in-transit (TLS) integrity, and does not verify individual chunks as they
arrive.

### 6.4 View links (optional, protocol 2.2)

A server that reports `viewLinks: true` in `/capabilities` (§2) MUST expose
`POST {prefix}/artifacts/<artifactId>/view-link`. Authorized with the pairing
token (§5.1), it returns a read-only link to a **finished** artifact:

```json
{ "token": "<view token>", "expiresAt": 1790000000 }
```

The token opens the artifact, and the artifacts `relatedTo` it, as
`GET {prefix}/artifacts/<artifactId>?token=<token>` until `expiresAt` (seconds
since the Unix epoch). Viewers can also access its thread where enabled
(§2.2). They cannot edit, delete or extend the original (§5.5).
The server decides how long each link works. It returns `404` for an artifact
that isn't finished (or when view links aren't enabled), and `403` when it
won't link to that artifact. A client that wants a shareable link asks for one
right after the upload finishes, while its pairing token is still valid; a
server without `viewLinks` offers no shareable link, and the client MUST NOT
share the pairing token in its place.

#### Share previews (optional, protocol 2.11)

For a video whose creator and host allow a link preview, a successful view-link
response MAY include a `Pulse-Preview` header. Its value is an opaque identifier
matching `^[A-Za-z0-9_-]{16,256}$`. The JSON response is unchanged. A client
that recognizes this header can share the following HTTPS URL on the same
server and prefix, keeping the view token in the fragment.

```text
{prefix}/previews/<previewId>#id=<artifactId>&token=<viewToken>
```

Without a valid header, use the ordinary playback link. Do not infer preview
support from a protocol revision or `singleFileMp4`. A server advertising a
preview MUST make the page and its image available when issuing the link.
The initial HTML includes an absolute [Open Graph](https://ogp.me/) `og:image`
URL. A crawler can retrieve the page and JPEG without cookies or JavaScript.
Opening the full link also provides playback using the fragment.

The preview ID MUST NOT authorize playback, related artifacts, replies or
changes. Preview HTML and its image URL MUST NOT contain playback or upload
credentials. Stop serving the preview when the link expires or the upload
is removed or replaced. Third-party services may keep their own cached copies.

### 6.5 Status and poster (optional, protocol 2.3)

A server MAY expose `GET {prefix}/artifacts/<artifactId>/status`, authorized
like opening the artifact (§5.1; a view token, §5.5, is enough), reporting
where an upload is so a page waiting on it needs nothing from the host. Its
body is defined by
[`protocol/schemas/artifact-status.schema.json`](protocol/schemas/artifact-status.schema.json):
`state` is `unknown`, `uploading`, `processing` (the server is converting the
bytes for the web) or `ready`, with the bytes received against the declared
length while uploading, and whatever outcome the host recorded once finished.
A server that converts videos for the web also reports what the conversion did
(`webReady`, protocol 2.5): nothing, a remux, a transcode, a new container, or
why it was skipped (the original then serves). While a conversion runs it may
report how far it has got (`progress`, 0–1, protocol 2.6); a conversion still
waiting for its turn has none. The response MUST NOT be cached.

A server MAY also expose `GET {prefix}/artifacts/<videoId>/poster`, authorized
as opening the video. Serve the embedded title card if supported (§8), or
the finished thumbnail `relatedTo` the video as in §6.2. Return `404` when
no poster is available. The public preview does not change this authorization.

An unfinished upload whose client died (an app killed mid-upload sends no
TUS `DELETE`) would otherwise answer `409` to every later create of the same
`artifactId`. A server SHOULD let a create authorized by the same token take
over such an upload once it has been idle for a while, instead of refusing it
until cleanup runs.

## 7. Versioning

The protocol has a version `major.minor`, written once in `@mieweb/pulsevault`'s
`package.json` (`pulseProtocol`) — the reference implementation reads it from
there, and npm keeps it for every published release.

- The **major** changes only for breaking changes. It's `protocolVersion` in
  `/capabilities` and the `Protocol-Version` header, and it's what pairing
  compares.
- The **minor** counts additions an older client or server can safely ignore
  (a new optional field, key or header). It's `protocolRevision`.

A server MUST report `protocolVersion`, `protocolRevision`,
`minSupportedVersion` and `maxSupportedVersion` via `/capabilities` (§2), and
`Protocol-Version` on every response. A client supports a range of majors;
it pairs only if that range overlaps the server's, and speaks the highest
major both support. If they don't overlap, it MUST NOT pair, and SHOULD
surface a clear, specific message rather than a generic failure.

### 7.1 Changing the protocol

Every fact about the protocol lives in `protocol/`: the JSON Schemas in
`protocol/schemas/`, and `protocol/openapi.json`, generated from the plugin's
route schemas. The field tables in this document are generated from the same
files (`npm run protocol`). CI enforces the rules:

- Anything under `protocol/` changes → `pulseProtocol.version` MUST change.
- A **breaking** change — removing a field, key or parameter; making one
  required; removing an allowed value; changing a type — MUST bump the major.
  Anything else bumps the minor.
- Every version MUST have a row in the history below saying what changed.

### 7.2 `Pulse-Client` (since 2.1)

A client SHOULD send `Pulse-Client` on every request, saying what it is and
which protocol majors it speaks:

```
Pulse-Client: Pulse/2.1.0 (45; ios); protocol=1-2
```

On uploads and artifact requests, a server MUST answer
`426 Upgrade Required` when the client's newest major is older than the
server's `minSupportedVersion`, with a JSON body carrying `error`,
`minSupportedVersion` and `maxSupportedVersion`. `/capabilities` MUST always
answer, so the client can learn why. A request without the header is handled
as before this header existed. A client that gets `426` SHOULD tell the user
to update the app. See
[`protocol/schemas/pulse-client.schema.json`](protocol/schemas/pulse-client.schema.json).

A client SHOULD also check `/capabilities` again before starting an upload to
a server it paired with earlier: a server can be upgraded in between.

### 7.3 Where it's defined

<!-- BEGIN GENERATED: schemas (from protocol/schemas/ — edit that, then run `npm run protocol`) -->
| File | Defines |
|---|---|
| [`openapi.json`](protocol/openapi.json) | Every HTTP route, generated from the plugin |
| [`artifact-status.schema.json`](protocol/schemas/artifact-status.schema.json) | GET /artifacts/<id>/status response |
| [`beat-manifest.schema.json`](protocol/schemas/beat-manifest.schema.json) | Beat manifest |
| [`capabilities.schema.json`](protocol/schemas/capabilities.schema.json) | GET /capabilities response |
| [`capability-token.schema.json`](protocol/schemas/capability-token.schema.json) | Capability token claims |
| [`deep-link.schema.json`](protocol/schemas/deep-link.schema.json) | Pairing link parameters |
| [`pulse-client.schema.json`](protocol/schemas/pulse-client.schema.json) | Pulse-Client request header |
| [`upload-metadata.schema.json`](protocol/schemas/upload-metadata.schema.json) | TUS Upload-Metadata keys |
| [`view-link.schema.json`](protocol/schemas/view-link.schema.json) | POST /artifacts/<id>/view-link response |
<!-- END GENERATED: schemas -->

### 7.4 History

| Version | Change |
|---|---|
| 1.0 | First version. `/capabilities` and pairing links carried `uploadUnit` (`segment` or `merged`). |
| 2.0 | **Breaking:** `uploadUnit` removed from `/capabilities` and pairing links — a pulse always uploads as one video (§8). Clients built for 1.0 required it. |
| 2.1 | Added `protocolRevision` to `/capabilities`, the `Pulse-Client` header with `426 Upgrade Required` (§7.2), and `Upload-Metadata.appVersion` (§4.1). |
| 2.2 | Added read-only view links: `viewLinks` in `/capabilities`, `POST {prefix}/artifacts/<id>/view-link` (§6.4), and the view token's `use` claim (§5.5). |
| 2.3 | Added `GET {prefix}/artifacts/<id>/status` and `GET {prefix}/artifacts/<id>/poster` (§6.5), the capability token's `ctx` claim (§5.4), and the pulse-shape rule for creates (§5.4). |
| 2.4 | Added the `https://mieweb.github.io/pulse/open#…` pairing link form (§3), with the parameters in the fragment. |
| 2.5 | Added `webReady` to the status response (§6.5): what the server's conversion did. |
| 2.6 | Added `progress` to the status response (§6.5): how far a running conversion has got. |
| 2.7 | Added link hints (§3.1): the capability token's `ref` claim (§5.4), which a client reads to know the place an upload is for, and the optional pairing link parameters `label`, `name`, `app` and `return`. Wrote down what a client reads from a token, when two links are for the same place, which is newer, and when a client may trust what it read (§5.6), and how a link's parameters are encoded (§3). |
| 2.8 | Added optional `singleFileMp4` capability (§2) and `pulseFormat: mp4-v1` on a single published video anchor (§8). Related-artifact uploads continue to work. |
| 2.9 | Added opt-in discovery of a host’s anonymous upload reservation endpoint (§2.1). |
| 2.10 | Added optional discovery, listing and reservations for timestamped video replies (§2.2). |
| 2.11 | Added the optional `Pulse-Preview` response header and share page (§6.4), and described embedded JPEG title cards (§8). |

## 8. Artifact relationships (`relatedTo`)

### Single-file publication (protocol 2.8)

A client that can write the [Pulse MP4 profile](https://mieweb.github.io/pulse/mp4-format.html)
MAY upload the published video, beats, credits and any shared WebVTT captions in one
MP4 when the destination advertises `singleFileMp4: true`. Create one TUS upload
with the pairing link’s artifact ID, `kind: video`, a `.mp4` filename and
`pulseFormat: mp4-v1`. Omit `relatedTo`. There are no companion uploads in
this form. A receiver offering it MUST accept the anchor as complete on its own and
preserve its original bytes for download. It MAY derive playback renditions,
captions or posters separately. The marker identifies the client’s chosen format.
It does not authenticate embedded credits or validate the file.

A creator-selected title card can travel as one embedded JPEG in
`moov/udta/meta/ilst/covr/data` (iTunes type 13, followed by four locale bytes
and the JPEG). Use at most 512 KiB and at most 2048 pixels on either edge.
Extract the picture from the original file before converting any rendition.
Prefer the approved picture over an automatically chosen frame. An absent
or unreadable card does not prevent playback.

If the capability is absent or false, a conforming client MUST use the existing
related-artifact form below. Check the flag itself before a new upload. The
protocol revision, accepted extensions and artifact kinds do not imply support.
Keep a resumable upload in the form used at its creation. A server that
advertises the new capability MUST still accept existing clients’ unmarked
videos and related artifacts.

### Related-artifact publication

A pulse (a short composed of one or more recorded clips) uploads as **one
video** — the session anchor, named by the pairing link's `artifactId` (§3) —
plus these related artifacts:

- **captions** (`kind: "captions"`, `<draftId>.vtt`) — WebVTT for the whole
  video, OPTIONAL (absent when the video has no speech or no on-device model
  was available); MAY carry word-level inline cue timestamps like
  `<00:00:01.500>word` for karaoke rendering;
- a **beat manifest** (`kind: "project"`, e.g. `<draftId>-beats.pulse`)
  listing the pulse's beats (below);
- a **thumbnail** (`kind: "thumbnail"`, `<draftId>.jpg`) — the pulse's poster
  frame.

A **beat** is a timestamp range inside the video: where one recorded clip
starts and ends (`startMs`/`endMs`). A pulse's beats are contiguous and sum to
the video's `durationMs`. The beat manifest is groundwork for keyframe-aligned
deep links / HLS; it does not change how the video is uploaded.

```json
{ "version": 1, "type": "beat-manifest", "durationMs": 47320,
  "beats": [ { "segmentId": "<local id>", "order": 0, "startMs": 0, "endMs": 4210 } ] }
```

Every non-anchor artifact SHOULD declare `relatedTo` pointing at the anchor
`artifactId` so a single capability token can authorize the whole session
(§5.4).

A video reply is a separate anchor with its own upload and access scope.
Use the optional host relationship in §2.2. The `relatedTo` field remains
reserved for media belonging to a single publication.

## 9. Compatibility notes

A client or server MAY support additional, non-normative extensions to this
contract (additional `Upload-Metadata` keys, additional kinds, additional
`/capabilities` fields) as long as doing so does not break a client/server
that only implements what's written here. Changes to the protocol itself
follow §7.1.
