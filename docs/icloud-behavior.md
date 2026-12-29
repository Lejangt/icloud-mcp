# What iCloud supports with an app-specific password

Measured on 22 December 2026 with a real account. Write tests touched only self-created test objects and deleted them again. Anything not tested is marked as not tested.

## Overview

| Capability | Works | Note |
| --- | --- | --- |
| Publish a calendar | Yes | `POST` with `CS:publish-calendar`, answer 202 |
| Share a calendar | Partly | Removing a share works, `CS:set` not tested |
| Event attachments | Yes | Add and remove tested, remove answers 204 |
| Contact photos | Yes | Write converts to gateway URL, read needs login |
| Sync tokens | Yes | `sync-collection` on calendars and contacts |
| Free and busy of other people | No | `free-busy-query` gives 400, outbox gives 403 |
| Reminder lists | Partly | `MKCALENDAR` gives 201 but Apple hides them in the new Reminders app |
| Flag colors | Yes | Three `$MailFlagBit` flags plus `\Flagged` |
| Junk keywords | Yes | `$Junk` and `$NotJunk` are stored |
| Server side search | Partly | Basic fields work, `References` and `In-Reply-To` header search is unreliable, `prop-filter` is unreliable |
| MOVE of messages (IMAP) | No | Use `COPY` plus `UID EXPUNGE` |
| SPECIAL-USE | No | Not in capabilities |

## Calendar (CalDAV)

The partition host has the form `pNNN-caldav.icloud.com`.

`CS:pre-publish-url` carries an href on every calendar, including calendars that were never published. It is only the address that would apply. `CS:publish-url` on an unpublished calendar is an empty element with status 200. Only a published calendar carries a `D:href` inside `publish-url`. Rule for code: only a `publish-url` with an href means published.

Publishing uses `POST` on the calendar URL with `Content-Type: application/xml` and this body:

```xml
<CS:publish-calendar xmlns:CS="http://calendarserver.org/ns/"/>
```

The answer is 202. Unpublishing uses `<CS:unpublish-calendar/>` and also answers 202. After that `publish-url` is empty again.

Sharing uses `POST` with this body:

```xml
<CS:share><CS:remove><D:href>mailto:...</D:href></CS:remove></CS:share>
```

The answer is 200. `CS:set` was not tested because it sends an invitation. `CS:allowed-sharing-modes` contains `can-be-shared` and `can-be-published`. `DAV:owner` exists everywhere. `CS:invite` is missing on calendars that are not shared.

`sync-collection` (RFC 6578) works on calendars. An empty token returns everything plus a token. Deleted objects come back with status 404. An invalid token gives 403 with `<valid-sync-token/>`. `getctag` and `sync-token` are readable.

Managed attachments (RFC 8607) work. Upload uses:

```text
POST <event>.ics?action=attachment-add
Content-Disposition: attachment; filename="test.txt"
```

The file name must stand in quotes or the server answers 400. The answer is 200 without a `Cal-Managed-ID` header. After that the event contains:

```text
ATTACH;FMTTYPE=...;SIZE=6;FILENAME=...;MANAGED-ID=<uuid>:https://gateway.icloud.com/...
```

This URL loads with Basic Auth and the app-specific password (200, `application/octet-stream`). Removing an attachment was tested on 22 December 2026:

```text
?action=attachment-remove&managed-id=<id>
```

The answer is 204. `filename*` is ignored, only `filename` counts.

Inline `ATTACH` as BASE64 passes `PUT` unchanged and iCloud keeps it.

Moving an event between calendars uses `MOVE` with `Destination: <full URL>` and `Overwrite: F`. The answer is 201, the source returns 404 afterwards, and the target has a new ETag. `If-Match` is ignored on MOVE (a wrong ETag still gives 201), and the same holds for `attachment-add`. Rule for code: compare the ETag itself directly before the call, a short window remains. iCloud allows one UID only once per account: a PUT of the same UID in a second calendar, or under another name in the same one, always gives 412, even without a condition.

`PUT` of an event returns an ETag but no Schedule-Tag.

Free and busy data of other people does not work. A `free-busy-query` REPORT gives 400. `VFREEBUSY` sent to the schedule outbox gives 403.

Server side `prop-filter` is unreliable. A filter on `ATTENDEE` returned 0 hits instead of 2. Rule for code: always search locally.

VTODO lists accept `MKCALENDAR` with 201. Apple says they do not appear in the new Reminders app.

The calendar exposes limits as properties: `max-resource-size`, `max-attachment-size`, and `max-attendees-per-instance`.

## Contacts (CardDAV)

Contacts use vCard 3.0. `sync-collection` and `addressbook-multiget` work. `addressbook-query` is missing from `supported-report-set`. There is one address book. A `sync-collection` with an invalid token gives 412 (calendars give 403 with `<valid-sync-token/>`).

Limits are `max-image-size` with 229376 bytes and `max-resource-size` with 563200 bytes.

Photo upload uses this line in the `PUT` body:

```text
PHOTO;ENCODING=b;TYPE=PNG:<base64>
```

iCloud converts it to:

```text
PHOTO;TYPE=PNG;VALUE=uri:https://gateway.icloud.com/contacts/...
```

Photo download uses `GET` on that URL with Basic Auth and the app-specific password. It returns 200 with `image/jpeg`. The tested photo was 137 KB. Without login the server returns 401.

Unknown `X-` properties and `item1.X-ABDATE` with a label stay intact.

## Mail (IMAP and SMTP)

Capabilities after login are CONDSTORE, CONTEXT=SORT, ENABLE, ESEARCH, ESORT, ID, IDLE, LIST-STATUS, NAMESPACE, QRESYNC, QUOTA, SASL-IR, SORT, UIDPLUS, UNSELECT, and WITHIN. MOVE, SPECIAL-USE, and THREAD are missing. Moving a message with `COPY` plus `UID EXPUNGE` works. imapflow does this and the uidMap arrives.

`PERMANENTFLAGS` contains `\*`. The server stores `$Junk`, `$NotJunk`, own keywords, and `$MailFlagBit0`, `$MailFlagBit1`, `$MailFlagBit2`.

Flag colors follow RFC 9979 with Bit0 Bit1 Bit2: 000 is red, 100 is orange, 010 is yellow, 110 is green, 001 is blue, 101 is purple, 011 is gray, and 111 is no color. The mapping applies only together with `\Flagged`.

`SEARCH HEADER Message-ID` finds a message only with angle brackets. `SEARCH HEADER References ""` returned only a handful of hits in a large mailbox. `In-Reply-To ""` returned none. Rule for code: never rely on `HEADER` search for `References` and `In-Reply-To`. SUBJECT, FROM, TEXT, BODY, and OR work. They took 200 to 650 ms in a large mailbox.

iCloud stores no own copy in "Sent Messages" when mail goes out over SMTP.

Send limits from Apple: 1000 mails and 1000 recipients per day, 500 recipients per mail, and 20 MB per mail.

## Header layout of received mail and Authentication-Results

This order comes from several hundred evaluated mails, top to bottom:

```text
Return-path
Original-recipient
Received (by pNN-mailgateway-smtp-<pod>, name WITHOUT a dot, with SMTP)
[x-icloud-mail-bwl] x-apple-movetofolder x-apple-action x-apple-uuid (partly missing)
Received (by pNN-icloudmta-smtpin-<region>... or pNN-icloudmta-bulkin-..., with ESMTPS)
x-icl-repid x-icl-info x-icl-score (partly missing), [x-spam-flag and similar in junk]
Authentication-Results: bimi.icloud.com; bimi=...
[x-arc-info] [bimi-location and other bimi lines]
Authentication-Results: arc.icloud.com; arc=...
[x-dmarc-...]
Authentication-Results: dmarc.icloud.com; dmarc=...
Authentication-Results: dkim-verifier.icloud.com; dkim=...
Received-SPF
Authentication-Results: spf.icloud.com; spf=...
here starts the sender mail (DKIM-Signature, Received, ...)
```

So iCloud writes its own results below the second `Received`. The host names in `by` have no dot. Rule for code: match iCloud hosts without a dot and look below the gateway Received lines when reading `Authentication-Results`.

iCloud does not remove forged lines. A test mail with a self-written `Authentication-Results: dmarc.icloud.com; dmarc=pass` and `spf.icloud.com; spf=pass` arrived unchanged. A forged `Received: ... by p00-icloudmta-smtpin-...` arrived unchanged too.

Mail from one iCloud account to another runs over `pNN-icloudmta-asmtp-...` and gets no `Authentication-Results` from iCloud. The order there is Return-path, Original-recipient, Received from the mail gateway, `x-icloud-mail-bwl`, `x-apple-*`, Received from `icloudmta-asmtp`, `x-icl-repid`, the DKIM signature from iCloud, Received from asmtp, then the sender lines including forged ones.

The authenticity rule counts only a complete block directly below the Received line from `icloudmta-smtpin` or `icloudmta-bulkin`. Each method counts only from its own identifier, and when an Authentication-Results stands between the first and the second Received, nothing is reported. A block counts only with `dmarc`, `dkim-verifier` and `spf`, with `spf` last.

The rule was checked against real mail on 22 December 2026 in a large mailbox. It recognized more than 99 percent of messages. Every recognized message had all three results for SPF, DKIM, and DMARC, including results with `none` and `fail`. So iCloud always writes all three. Not recognized were a few messages over `icloudmta-asmtp`, which is correct, plus a few in the inbox where iCloud writes the block above the Received line from `icloudmta-bulkin`. There the sender mail already starts below the second Received, so forged lines in that place must never count.

## Questions to the user in Claude clients

See the docs at `https://claude.com/docs/connectors/building/elicitation.md`.

claude.ai, desktop, and mobile show forms and links only on protocol version 2026-07-28 with `server/discover`, `io.modelcontextprotocol/clientCapabilities` on each call, and `input_required`. On 2025-11-25 and older there are no questions. Older versions must continue at the same endpoint with `initialize`. The claude.ai connector declares elicitation in such a session but shows the question to nobody: an `icloud_mail_send` hangs about 4 minutes and counts as declined. So these sessions never get an elicitation. With `always` the call is refused and the message suggests a new chat in Claude, with `auto` it runs without a question from this server.

Current Claude Code versions connect claude.ai connectors over protocol 2026-07-28 and pass the server question on (elicitation hook and Agent SDK `onElicitation`). Claude Code remembers in `~/.claude/state/mcp-discover-verdicts.json` whether a server speaks 2026-07-28. An entry written before a server update keeps the connection on the old protocol, and the server treats every question as one the client cannot show: with `always` the call is refused, with `auto` it runs without a question. Fix: remove the entry of the connector from that file and reconnect. The debug log then shows `"protocolEra":"modern"` instead of `remembered as a legacy peer from an earlier connect`.

`message` allows 4000 characters at most and shows as one paragraph of plain text. The result with requestState must stay under 32 KiB. Accept an answer for up to 4 minutes.

Some clients fill the form themselves and leave an optional boolean out, so an approval arrives as empty `content: {}`. The server therefore asks for the required `decision` field with `allow` and `deny`.

Link requests in URL mode need https. Claude shows the URL and repeats the call after the user picks "Continue". If the work on the page is not done, return a tool error and do not send the same link again.

Nobody answers in scheduled tasks and in `claude -p`. In Agent SDK sessions somebody answers when the application handles `onElicitation`.
