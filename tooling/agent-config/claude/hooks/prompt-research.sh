#!/bin/sh
# UserPromptSubmit hook: stdout is added to the context of every new user prompt in this project.
# The text is the provider-agnostic standing context rendered for Claude Code, so every provider gets the same meaning.
exec python3 -B -I "/Users/indicium.tech/Desktop/Agents General/10-2026/lg-tv/tmp/stremio-webos25/tools/agent-hooks/emit_standing_context.py" --provider claude --hook-name prompt-research --hook-trigger UserPromptSubmit
