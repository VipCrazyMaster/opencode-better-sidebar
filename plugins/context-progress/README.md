# @streetturtle/opencode-context-progress

Compact context usage widget for the OpenCode sidebar.

<img src="https://raw.githubusercontent.com/streetturtle/opencode-better-sidebar/main/assets/context-progress-screenshot.png" alt="Context Progress sidebar screenshot" width="520" />

## What it shows

- **Line 1:** context progress bar + percentage used
- **Line 2:** consumed tokens / model context window / session cost

## How it works

- Uses the latest assistant response with token data
- Token count formula: `input + output + reasoning + cache.read + cache.write`
- Context window is read from the active provider/model metadata
- After a completed compaction and before the next assistant response, shows the summary size estimate (`output + reasoning`) with a `~` prefix; the next assistant response replaces it with real usage
- Bar color changes with usage:
  - normal (theme accent color): `< 70%`
  - warning: `>= 70%`
  - danger: `>= 90%`
- **Pinned in the sidebar**: stays fixed below the session title while other sidebar plugins scroll underneath it, with a single blank separator row and one extra blank row at the very bottom of the sidebar. The detail row (tokens / window / cost) hides while scrolling (speed-aware fade) and returns when scrolled back to the top
- **Cost fallback**: uses OpenCode's session/message cost when available; when the configured model has no price, reads model prices read-only from CC Switch's local `~/.cc-switch/cc-switch.db` (`model_pricing` table) and computes the cost from token usage. If no price exists in either place, the widget simply shows `$0.00`

## Install

Requires OpenCode 2.0 or newer.

```sh
opencode plugin add @streetturtle/opencode-context-progress
```

Project-only: add `"@streetturtle/opencode-context-progress"` to `plugins` in `opencode.jsonc`.
