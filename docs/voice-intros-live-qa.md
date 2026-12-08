# Voice Intros: Live Discord QA

The automated tests pass (`pnpm typecheck`, `pnpm test`). Only a live Discord
voice session can check the voice connection, permissions, Opus playback and
resume behaviour. Run this on the test server from
`docs/discord-test-server-setup.md`, on the home Mac (see
`docs/deployment-home-server-mac.md`).

## Before you start

1. Build and re-register the commands, as `/intro` is new:
   `pnpm build && pnpm --filter @mediaforge/cuebot register`
2. Restart CueBot (LaunchAgent or `pnpm start:cuebot:prod`).
3. In the test server, as a moderator: `/intro settings enabled:true`.

## Checklist

1. **Submit and approve.** As a non-moderator, `/intro submit` a short MP3 with a
   start and duration. The reply is private and says pending review. As the same
   member, try `/intro approve`: it is refused. As a moderator, `/intro review`
   and press Approve: the message updates with no error.
2. **Interrupt and resume (the core case).** `/play` a track of three minutes or
   more and let it reach about 1:30. Have the member with the intro join the
   voice channel. The music pauses, the intro plays, the same track resumes.
   **Write down the resume position against 1:30 and the silent gap.** More than
   about one second of drift on an MP3 is a bug to fix.
3. **Queue intact.** `/queue` shows the same upcoming tracks in order and the
   resumed track hands over to the next one normally.
4. **Idle welcome.** With CueBot out of voice and nothing queued, the member
   joins: CueBot joins, plays the intro and leaves about 15 seconds later.
5. **Simultaneous joins.** Two members with intros join together: exactly one
   intro plays, the second is ignored.
6. **Cooldown.** `/intro settings cooldown_seconds:60`. Leave and rejoin within a
   minute: no intro. Rejoin after a minute: the intro plays.
7. **Other channel.** While CueBot plays music in channel A, a member joins
   channel B: CueBot stays in A and keeps playing. Check the AFK channel too.
8. **URL submission.** `/intro submit-url` with a permitted URL: the clip is
   10 seconds or less. A non-media URL gives a clear "unsupported" message.
9. **Soundboard and pickers.** `/intro submit-soundboard`, `/intro my-intros`,
   `/intro assign` and `/intro delete` each show their picker or buttons and
   work.
10. **Skip, stop and restart.** During an intro, `/skip` moves to the next track
    and `/stop` leaves cleanly with no errors in the log 30 seconds later.
    Restart the bot: settings, approved intros and assignments are all still
    there.

## Afterwards

Note the step 2 measurements and anything that failed in `STATUS.md`, then
merge the `feature/voice-intros` pull request if everything passed.
