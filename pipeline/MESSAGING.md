# Messaging ingest — channel-agnostic contract + per-app adapters

The messaging analyses (`messages_lead.mjs`, `messages_mood.mjs`, `messages_split.mjs`) do not care which messaging app you use. They read durable SQLite tables built by `messages_import.mjs` from a **normalized message log** you produce with whatever adapter fits your platform.

## The contract: `messages.ndjson`

One JSON object per line, one line per message:

```
{"ts": "<ISO 8601 timestamp>", "direction": "in" | "out", "counterpart": "<opaque stable id>", "channel": "<source app label>"}
```

- `ts` — when the message was sent/received. Date resolution is all the analyses use; keep full timestamps if you have them.
- `direction` — from you (`out`) or to you (`in`).
- `counterpart` — a STABLE opaque identifier for the other party. **Hash it** (the import step never needs real names/numbers; `messages_import.mjs` will additionally hash whatever you pass, so raw phone numbers never reach the database).
- `channel` — free label ("voice", "imessage", "sms", "whatsapp"). Lets you ingest several sources and study per-channel coverage.

Run `node messages_import.mjs path/to/messages.ndjson` to (re)build `messages_daily` (+ optional on/off-target split tables, see the script header).

## Adapters (how to get a message log out of each app)

| Source | Export path | Notes |
|---|---|---|
| **Google Voice** | Google Takeout → Voice → per-conversation HTML files | Parse each HTML for timestamps + direction; the conversation filename carries the counterpart. |
| **iMessage / SMS (Apple)** | No native export. Two working routes: (1) on a Mac, [imessage-exporter](https://github.com/ReagentX/imessage-exporter) reads `~/Library/Messages/chat.db` directly (needs Full Disk Access); (2) on **Windows or Mac**, make a LOCAL, unencrypted iPhone backup (iTunes / Apple Devices app) and point imessage-exporter at the backup ROOT (`-p <backup dir>`) — confirmed working on vanilla Windows. Export txt, parse timestamp/direction/handle lines into the contract. Paid alternative: iMazing exports CSV directly from a backup. |
| **Android SMS/RCS** | [SMS Backup & Restore](https://play.google.com/store/apps/details?id=com.riteshsahu.SMSBackupRestore) → XML | Each `<sms>` element has `date`, `type` (1=in, 2=out), `address`. |
| **WhatsApp** | Per-chat "Export chat" (txt) | Line-per-message text format; sender name prefix gives direction. Painful for many chats (per-chat manual export). |
| **Telegram** | Desktop app → Settings → Advanced → Export Telegram data (JSON) | Clean machine-readable JSON, the easiest adapter of the set. |

## Coverage honesty (read before trusting any messaging analysis)

A message log only covers the channels you exported. If your social traffic migrated between apps over the years, your captured volume series has **coverage breaks** that look exactly like behavior changes. The analyses take a switch date (`MESSAGING_SWITCH_DATE` in `pipeline/config/settings.mjs`) and treat the well-covered side as primary and the degraded side as a falsification window — set it from your own history, and prefer ingesting MULTIPLE channels (the `channel` field exists for this) over pretending one app is your whole social life.
