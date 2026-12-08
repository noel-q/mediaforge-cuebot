# STATUS: MediaForge + CueBot

- ID: P04
- Tier: C
- Status: Active
- Last updated: 2026-12-08
- Definition of done: A local-first batch media processing pipeline and companion Discord playback bot demonstrating deterministic FFmpeg command planning, automated stage execution, and test-backed media workflows without external cloud services.

## Done so far
- Core pipeline and CueBot playback done; launchd service running; repo public with launch assets.
- Voice Intros feature built and committed on `feature/voice-intros`, to go up as a draft PR into master. Typecheck, 59 tests and secret check pass.
- Hosting stays on the home Mac: YouTube blocks datacentre IPs, so cloud hosts cannot play YouTube (see docs/deployment-home-server-mac.md).

## Left
- Live Discord QA for Voice Intros; test /search fix; merge the PR after QA; two untracked empty _tmp_5_ files need approval before deletion.

## Blocker
- Needs a live Discord voice session.

## Next action
- Noel runs the live Discord Voice Intros QA: docs/voice-intros-live-qa.md.
- Due: none

## Human-only tail
- Approve any commit, push, deploy, publish or spend.
