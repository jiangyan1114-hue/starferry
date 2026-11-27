`codex-model-template.js` is derived from the `gpt-5.6-luna` entry of
`codex-rs/models-manager/models.json` in https://github.com/openai/codex (tag rust-v0.169.0),
licensed under the Apache License 2.0.

Changes: the first line of `model_messages.instructions_template` no longer says the agent is
"based on GPT-5"; slug/display name are filled in per relay model at runtime (lib/v1.js);
context window set to 128000, text-only input, no reasoning-effort levels, no experimental tools.

To refresh for a newer Codex, re-download that file and re-apply the same edits.
