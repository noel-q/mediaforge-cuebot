# CueBot Commands

Run this after command changes:

```powershell
pnpm --filter @mediaforge/cuebot register
```

## User-Facing Commands

| Command | Description |
|---|---|
| `/help` | Show CueBot commands and basic usage notes. |
| `/ping` | Check whether CueBot is online and responding. |
| `/search query:<song>` | Search YouTube and show up to 5 results with Play buttons. |
| `/spotify playlist:<url>` | Import Spotify playlist metadata and queue matched playable results. |
| `/play attachment:<file>` | Play an uploaded Discord audio/video attachment. |
| `/play url:<url>` | Play a direct media URL or supported resolver URL. |
| `/play result:<n>` | Fallback text command for a cached `/search` result. |
| `/queue` | Show the current queue. |
| `/nowplaying` | Show the current track. |
| `/pause` | Pause playback. |
| `/resume` | Resume playback. |
| `/skip` | Skip the current track. |
| `/stop` | Stop playback, clear the queue, disconnect, and clean temp files. |
| `/intro submit attachment:<file> start_seconds:<n> duration_seconds:<n> member:<user>` | Submit an attachment and choose the exact clip range. Moderators may choose another member. |
| `/intro submit-url url:<url> start_seconds:<n> duration_seconds:<n> member:<user>` | Submit a permitted URL and choose the exact clip range. Moderators may choose another member. |
| `/intro submit-soundboard start_seconds:<n> duration_seconds:<n> member:<user>` | Privately list this server's available Discord soundboard sounds, then submit the chosen one for review. Moderators may choose another member. |
| `/intro my-intros` | List your approved intros and select which one plays when you join. |
| `/intro delete` | List your own intro submissions and permanently delete one with a button. |

## Moderator Commands

Intro moderation is limited to the guild owner, members with **Manage Server**, and any role added with `/intro settings reviewer_role`.

| Command | Description |
|---|---|
| `/intro review status:<state>` | List the newest pending submissions, with Approve and Reject buttons for each one. |
| `/intro approve member:<user>` | Show pending intros as named buttons. Optionally choose a member to approve and assign in one click. |
| `/intro reject` | Show pending intros as named Reject buttons. Rejection deletes the stored audio. |
| `/intro assign member:<user>` | Show the approved intro library and assign one with a button. `asset_id` remains an optional fallback. The same item can be assigned to multiple members. |
| `/intro remove member:<user>` | Clear a member's active intro assignment; library items are kept. |
| `/intro settings` | Enable intros, set the per-member cooldown, clip limit, storage limit, and reviewer roles. |

## Voice Intros

Voice intros are **disabled by default**. A moderator turns them on with `/intro settings enabled:true`; submissions are refused until then.

When the first eligible member joins a voice channel, CueBot plays that member's approved intro. If music is playing, the track pauses, the intro plays, and the track resumes from where it stopped. Joins received while an intro is already playing are ignored, not queued. CueBot never moves an active music session to another channel to play an intro.

Intros are capped at 10 seconds, normalised to Opus, and stored under `storage/cuebot-intros/<guild-id>/<member-id>/`. That directory is excluded from git and should be included in host backups. Members cannot activate their own submissions.

## Search Flow

`/search` is the main and only public search command. It searches YouTube, caches results per guild/user for 10 minutes, and displays Play buttons. CueBot downloads/prepares media only after a user selects a result.

Only the user who ran `/search` can use that message's Play buttons. Join a voice channel before using `/play` or selecting a result.

Only use media you have permission to play.

## Spotify Playlist Import

`/spotify playlist:<url>` uses Spotify only for playlist metadata: track titles, artists, duration, and Spotify links. CueBot does not download, stream, or bypass Spotify audio. It searches for playable matches through the existing search pipeline and queues those matches.

## Notes

After re-registering commands, only `/search query:<song>` should appear as the search command in Discord.
