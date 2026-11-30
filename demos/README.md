# Recorded demos

Only reviewed `.json` recordings in this directory are publicly served, at
`/demos/<slug>`. The engine loads them at startup and refuses invalid or duplicate
recordings. No recordings have been selected yet.

Create a recording with `pnpm orch export-demo <run-id> <slug>`. Its default
destination is `.orch/exports/<slug>.json`, outside this public directory.
Review the full file before copying it here: prompts, outputs, instructions and
review notes are included. Account ownership is removed and recognizable API
keys are masked, but automatic redaction does not remove all private information.

Only completed runs can be exported. Mock recordings retain their mock label;
they are not examples of real model performance. Playback never makes model calls.

Restart the engine after adding or removing files. To withdraw a recording,
remove its JSON file and restart. Previously downloaded copies remain with their
recipients.
