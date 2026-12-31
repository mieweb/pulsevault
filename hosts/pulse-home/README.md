# Public PulseVault

The public origin is `https://pulse.os.mieweb.org`. A new client can publish a compiled Pulse and give someone a read-only playback link without creating an account.

1. Read `GET /pulsevault/capabilities`. This host advertises `anonymousReservations: true` and `singleFileMp4: true`.
2. Call `POST /pulsevault/reservations` for a new artifact ID and a short-lived upload credential. The response also has a same-device Pulse link. Keep the credential on the uploading device.
3. Upload the compiled MP4 to the TUS endpoint with `kind: video` and `pulseFormat: mp4-v1`. The host serves the exact uploaded bytes, including embedded captions and chapters. Clients using the earlier format can upload the unmarked video and its related files as before. Call the video’s view-link endpoint and share the read-only playback URL. See the [protocol](../../PROTOCOL.md#21-anonymous-upload-reservations-optional).

## Title cards

A public anonymous `mp4-v1` upload with a valid embedded JPEG can have a
[share preview](../../PROTOCOL.md#share-previews-optional-protocol-211). When
the creator requests a view link, the server reads the title card and
returns an opaque `Pulse-Preview` header. The underlying MP4 remains unchanged
and contains the only stored copy of the image. It counts once toward the
upload and storage limits. Other uploads retain their ordinary playback links.

The preview page at `/pulsevault/previews/<key>` and the JPEG at
`/pulsevault/previews/<key>/image.jpg` need no video credentials. Only the
complete link carries the playback fragment. On the public origin the browser
hands that fragment to the existing Pulse player. Other deployments play the
video on their own origin. The page uses a generic title and omits draft names.

The quota ledger associates each key with the upload generation and view-link
expiry. Deletion, replacement or expiry ends access at the origin. Neither
route permits storage in HTTP caches, but messaging services can retain
their own copies. Keep these routes and `/pulsevault/preview.js` available
through the reverse proxy. Preserve the response header on `/view-link`.

## Shared video replies

The public unit enables `PULSEVAULT_VIDEO_REPLIES=true`. A host without this exact setting keeps replies off. To disable them here, set `PULSEVAULT_VIDEO_REPLIES=false` in the existing root-owned `/mnt/pulse-data/config/public.env` and restart `pulsevault`. Set it back to `true` and restart to restore the thread. The environment file overrides the unit. Check the `videoReplies` flag in discovery and both [thread routes](../../PROTOCOL.md#22-video-replies-optional). With replies off the flag is absent and both routes return 404. Playback and independent publishing continue.

Anyone holding an original video link can view its thread and reserve a new video reply while enabled. This applies to existing links too. A reply has its own owner and view link and consumes the normal allowance. The quota database stores a reply's parent and child IDs, playhead, order and expiry. No bearer tokens or draft names enter the index. A finished reply appears when its owner requests a view link. Uploads authorized before disabling can finish and appear when re-enabled. Existing media links stay playable until their own expiry.

The SQLite reply table and indexes are created at startup. Pending replies survive the owner credential’s 30-second clock tolerance. This does not extend the expiry of a published reply. Verify posting, playback, nested replies and the switch using `npm run test:host` with isolated data on Node 24.

## Public allowance

Per-minute limits are separate for each route and client IP. The homepage, its script, each preview route, the player script and the thread list each allow 60 requests per minute. Each reservation route allows 30 requests per minute. These limits include invalid requests and apply before protocol checks, body parsing, media lookups or authorization. They do not count video playback ranges or TUS chunks.

A source IP may start two distinct Pulses per rolling 24 hours. Each Pulse may contain up to 10 MiB in total. That limit applies to the compiled MP4 or, for the earlier format, to the sum of the video and its related files. Fetching a reservation, sending another part of the same Pulse, and resuming a transfer do not use another publish slot. People who share a public IP share its allowance. The service returns HTTP 429 with a retry time for the rolling IP limit and HTTP 413 for an oversize Pulse. It stores a keyed digest of the source IP in the quota ledger. The host caps the total admitted media at 8 GiB by default. The anonymous host has no public upload index or password-based account routes.

## Deployment

Before accepting requests, the single host scans the local artifact metadata and reconciles the quota ledger. It counts stored bytes for finished files and reserves the full upload length for resumable transfers. The free-space check reserves only the bytes still to arrive. It uses the local TUS offset after each write and rebuilds these offsets on restart. Files from older installations count toward their original Pulse and the storage limit, including multiple files of one kind. A new upload still needs an unused kind. An existing Pulse never consumes another IP slot while any of its files remain. Missing media frees its quota and disappears from reply listings on restart.

Back up media and SQLite state together before upgrading. Startup replaces the unique index on active file kinds so older duplicates can be counted. If those duplicates exist, a build requiring the old unique index cannot open the upgraded ledger. Restore the matching pre-upgrade snapshot for that rollback. To turn replies off, use the switch above and leave the data in place.

The sample unit expects a `pulsevault` service account and a persistent volume for media and configuration. Set `PULSEVAULT_ISSUER` to the exact HTTPS origin, configure `HOST` and `PORT` for the listener, and keep a strong `PULSEVAULT_SECRET` and stable `PULSEVAULT_KEY_ID` in the root-owned environment file. For a reverse proxy, set `PULSEVAULT_TRUSTED_PROXY` there to the immediate trusted proxy address after verifying its forwarding policy. The default uses the direct peer address.

The Node 24 checkout is at `/opt/pulsevault/repo`. The dedicated volume at `/mnt/pulse-data` holds uploaded media, quota state and the root-readable `config/public.env` file. Retain the issuer, signing key and key ID across updates so existing links keep working. Back up the volume separately from the guest.

To release a reviewed commit, build the root with `npm ci` and `npm run build`. The host uses the root Fastify dependency. Install [pulsevault.service](pulsevault.service) in `/etc/systemd/system`, reload systemd and restart `pulsevault`. Verify both capabilities, a direct reservation, a resumable upload and playback using a read-only link. Run `npm run test:host` to check both upload formats and persistence against an isolated local host. Check quota exhaustion on an isolated instance so the test does not use the public caller's allowance.

The phone’s destination picker, editable collaboration links, and larger allowances with Apple or Google sign-in are tracked in [Pulse issue #434](https://github.com/mieweb/pulse/issues/434).
