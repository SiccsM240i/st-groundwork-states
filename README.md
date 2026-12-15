# st-groundwork-states

# Groundwork – Internal States Fixer

A lightweight SillyTavern extension that adds a 1-click **Regenerate States** button above the chat input to generate or repair missing/incomplete `INTERNAL STATES` blocks on the last AI message—without touching or regenerating the prose.

Designed for the **Groundwork** preset (supports `<!-- STATES_START -->`, `<internal_states>`, and `[STATES Turn: ...]` formats).

## Features
- **Automatic Status Check:** Detects whether the last AI reply has valid states, is missing `INTERNAL THOUGHTS` (`Incomplete States — Regenerate`), or dropped the block completely (`Missing States — Generate`).
- **Prose-Safe Patching:** Strips any broken states block, requests only the missing/updated `INTERNAL STATES` block from your active LLM, and appends it cleanly back to the last message.
- **Zero Setup:** Works out of the box with your currently active SillyTavern connection and preset.

## Installation
1. Open SillyTavern and go to **Extensions** (stacked blocks icon).
2. Click **Install Extension**.
3. Paste the repository URL and click **Save**:
   ```text
   [https://github.com/SiccsM240i/st-groundwork-states](https://github.com/SiccsM240i/st-groundwork-states)
