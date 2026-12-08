# CueBot Voice Intros: Implementation Plan

## Goal

When the first eligible member joins a Discord voice channel, CueBot plays that
member's approved intro immediately. If music is currently playing, CueBot
pauses it, plays the intro, then resumes the interrupted track from its recorded
playback position.

This is a local-first feature for media that the server or its members are
permitted to use.

## Product Decisions

- The first eligible member to join wins the intro opportunity.
- While an intro is playing, later join events are ignored. Intros are never
  queued behind one another.
- A normal music track pauses for the intro and resumes afterwards; its queue
  position is not advanced.
- Each member has one active, approved intro for each guild.
- Moderators and guild owners can upload, approve, assign, replace, or remove
  an intro for any member.
- Members can submit an attachment or a permitted YouTube/resolver URL for
  moderation. A member cannot activate an unapproved submission.
- URL-derived intros use only the first 10 seconds of the source. Shorter
  sources use their full duration.
- Approved intros are normalized to short Opus files and stored locally.
- The feature is configured per guild: enabled state, review permissions,
  maximum duration, cooldown, and storage limit.

## Playback Behaviour

```text
Music playing
  -> eligible member joins and acquires the welcome lock
  -> record current queue item and playback offset
  -> play member's intro
  -> intro completes
  -> recreate source with FFmpeg seek offset
  -> resume the interrupted music
```

If CueBot is idle, it joins the member's channel, plays the intro, and follows
the existing idle-disconnect behaviour. It must ignore its own voice-state
events and must not move an active music session to a different channel to play
an intro.

The voice playback layer needs explicit modes:

- `idle`
- `music-playing`
- `music-paused-for-intro`
- `intro-playing`
- `resuming-music`

This prevents an intro ending from being mistaken for a normal track ending by
the queue's `AudioPlayerStatus.Idle` handler.

## Data and Storage

Start with a JSON-backed repository stored under `storage/cuebot-intros/`, using
atomic file writes. This avoids a new database dependency and is sufficient for
the bot's single local process. The repository must retain state across restarts.

Store:

- guild intro settings;
- submitted intro asset metadata and approval status;
- source attribution and submitter;
- moderation decision and reviewer;
- each member's active approved intro; and
- per-member cooldown timestamps.

Approved audio belongs in `storage/cuebot-intros/<guild-id>/<member-id>/`.
Temporary downloaded and intermediate source files remain under
`storage/cuebot-temp/` and are deleted after processing. CueBot must never
delete a source file outside its managed storage paths.

## Intro Preparation

Introduce an intro-specific `media-core` preparation service rather than
reusing normal `/play` queueing directly.

```text
Discord attachment or permitted resolver URL
  -> validate input and source policy
  -> retrieve/download through existing ingestion services where applicable
  -> inspect with FFprobe
  -> trim to the first 10 seconds
  -> normalize and encode to Opus with FFmpeg
  -> save as a pending intro asset
  -> moderator approval
  -> assign as the member's active intro
```

The preparation service enforces maximum file size, allowed media types, the
10-second duration cap, and a per-guild storage limit. Resolver URLs, including
YouTube URLs, must use the existing legal-use boundary: only media the server or
member owns or has permission to retrieve and play.

## Discord Commands

The final command design may use slash-command subcommands, with review actions
implemented as moderator-only buttons where useful.

| Command | Audience | Purpose |
|---|---|---|
| `/intro submit attachment:<file>` | Member | Submit an attachment for review. |
| `/intro submit-url url:<url>` | Member | Submit a permitted URL; the first 10 seconds are prepared. |
| `/intro review` | Moderator/owner | List pending submissions and expose approval actions. |
| `/intro approve` | Moderator/owner | Approve and optionally activate a submission. |
| `/intro reject` | Moderator/owner | Reject a submission with an optional reason. |
| `/intro assign` | Moderator/owner | Set an approved intro for a member. |
| `/intro remove` | Moderator/owner | Remove a member's active intro or asset. |
| `/intro settings` | Moderator/owner | Configure enablement, cooldown, limits, and review access. |

## Delivery Plan and Ownership

### 1. Playback proof of concept — Codex

Refactor `VoiceSessionManager` around the explicit playback modes and implement
`playIntroThenResume()` with a fixed local intro file.

Success criteria:

- A song pauses, an intro plays, and the song resumes close to its recorded
  position using an FFmpeg seek resource.
- The interrupted queue item remains current and is not cleaned up.
- The regular queue does not advance when the intro ends.
- `/skip`, `/stop`, player errors, and disconnects behave safely during an
  interruption.

### 2. Playback review and test design — Claude

Review the proposed state transitions and produce tests for simultaneous joins,
the bot's own join, repeat joins, invalid media, player errors, skip/stop during
an intro, disconnects, and failed resume attempts.

### 3. Intro repository and preparation — Antigravity

Implement the JSON repository, managed intro storage, attachment preparation,
and URL/resolver preparation with first-10-second trimming. Deliver focused unit
tests for persistence, validation, approval state, and cleanup.

### 4. Discord moderation workflow — Antigravity

Implement the `/intro` command family, permission checks, review buttons, and
clear user-facing status messages against the repository interface.

### 5. Voice-state integration — Codex

Add the `voiceStateUpdate` listener, a per-guild welcome lock, cooldown checks,
active-intro lookup, and channel/session protections. Join events received while
the lock is held are ignored rather than queued.

### 6. Final integration and QA — Codex and Claude

Integrate all modules, resolve review findings, update command and deployment
documentation, run the automated suite, and perform a real Discord voice test.

## Handover Protocol

Every agent completing a voice-intro phase must add a Markdown handover under
`docs/handovers/` before handing work off. The handover must name its recipient
in a `Send to:` heading and include:

- completed scope and changed files;
- commands run and their results;
- known risks or unverified behaviour; and
- a focused prompt for the named next agent.

The next agent must create the following handover before it finishes its own
phase. This keeps work between Codex, Claude, and Antigravity explicit and
traceable in the repository.

## Definition of Done

- The active song resumes at an acceptable approximation of its paused point.
- Only the first eligible join during an active intro window plays an intro.
- The normal music queue order survives every successful intro interruption.
- Moderators can approve and assign intros; users cannot activate unapproved
  submissions.
- Attachments and permitted resolver URLs produce a retained Opus intro of at
  most 10 seconds.
- Guild settings and approved intros survive a bot restart.
- Playback, preparation, and moderation failures leave the bot in a safe,
  recoverable state with useful logs.
