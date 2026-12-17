# Device sign-in for Claude Code: what codzee.io needs

The Codzee plugin for Claude Code (1.1.0 and later) signs in without VS Code and without
pasting anything back: the developer confirms a short code on codzee.io, and the plugin
picks up the sign-in by itself. It works over SSH and on remote machines too.

Until these endpoints exist, the plugin falls back to today's `/editor/connect` page and a
pasted code. Nothing changes for the VS Code extension.

## What the developer sees

1. They type `/codzee:login` in Claude Code.
2. Claude Code shows: "Open codzee.io/activate and confirm the code WDJB-MJHT", and opens the browser there.
3. On codzee.io they sign in. The page shows **Connect Claude Code**, the code, the workspace and the computer name. They click **Connect**.
4. Claude Code says: "Signed in to acme · 5 of 5 editor reviews left."

## 1. `POST /api/editor/device/start`

No authentication. Request:

```json
{ "deviceName": "Claude Code on Het's MacBook", "client": "claude-code" }
```

Response `200`:

```json
{
  "deviceCode": "<secret, 32+ random bytes, base64url>",
  "userCode": "WDJB-MJHT",
  "verificationUri": "https://www.codzee.io/activate",
  "verificationUriComplete": "https://www.codzee.io/activate?code=WDJB-MJHT",
  "interval": 5,
  "expiresIn": 600
}
```

- `userCode`: 8 characters from an alphabet without look-alikes (`BCDFGHJKLMNPQRSTVWXZ`), shown as `XXXX-XXXX`.
- `verificationUri` and `verificationUriComplete` must be on `www.codzee.io` (or the API host). The plugin refuses to open any other host.
- `interval` (seconds between polls) and `expiresIn` (seconds the codes live) are optional; the plugin defaults to 5 and 600.
- The OAuth spellings (`device_code`, `user_code`, `verification_uri`, `verification_uri_complete`, `expires_in`) are accepted too.

## 2. `/activate` page

- Requires sign-in (redirect to `/login?callbackUrl=/activate?code=…` and back).
- Pre-fills the code from `?code=`; otherwise a box to type it.
- Shows: **Connect Claude Code**, the code, the **workspace** (with the existing "switch it in the dashboard first" hint), the **computer name** from `deviceName`, and **when the sign-in was started** ("Started: 3 minutes ago").
- Above Connect, in bold: "Only connect if you just ran /codzee:login yourself. Codzee will never send you this link." Someone could start a sign-in and send another person the link with their code; if that person clicked Connect, the sender's Claude Code would be signed in to their workspace.
- Buttons: **Connect** and **Cancel**.
- After Connect: "Claude Code is connected. You can close this tab." No redirect, and no editor is opened.
- After Cancel: "Sign-in cancelled."
- Never mentions VS Code.

## 3. `POST /api/editor/device/token`

No authentication. The plugin calls it every `interval` seconds:

```json
{ "deviceCode": "<from start>" }
```

| Situation | Response |
| --- | --- |
| Connect clicked | `200 { "token": "czed_…" }`, the same editor token `/api/editor/exchange` returns today. Works once: the device code is spent. |
| Not clicked yet | `400 { "error": "authorization_pending" }` |
| Polling faster than `interval` | `400 { "error": "slow_down" }` (the plugin adds 5 s) |
| Codes expired | `400 { "error": "expired_token" }` |
| Cancel clicked | `400 { "error": "access_denied" }` |

A `message` field may be added for people; the plugin reads `error`.

## Security

- Store only a hash of `deviceCode`. It is a secret; `userCode` is not.
- Both codes expire together (10 minutes) and work once.
- Rate-limit `/activate` code entry per account and per IP, and `device/start` per IP.
- The token is an ordinary editor token: it counts toward the same monthly editor reviews
  (the account's monthly limit) and appears in the list of signed-in editors as the `deviceName`.
  Rename that list from "VS Code" to "Editors".

## How to check it

With the endpoints deployed, `/codzee:login` in Claude Code should show a code, open
`/activate`, and say "Signed in" a few seconds after Connect, with nothing pasted.
