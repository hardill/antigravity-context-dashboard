---
name: context-dashboard
description: Open or inspect the Context Dashboard sidecar panel for current conversation context usage, context breakdown, generation speed (TTFT / tok/s), offline USD cost estimation, cache-drop anomaly detection, model quotas, 53-week token history, full-text search, subagent stats, and local branch snapshot export.
---

# Context Dashboard

This plugin provides an official Antigravity Sidecar UI panel (`context-dashboard/context_board`) rendered in the auxiliary side pane with zero CDP hooks, zero client binary patches, and zero external network requests.

## Opening the Panel

Surface a clickable `sidecar://` pill so the user can open or toggle the sidecar panel:

```markdown
[Context Dashboard](sidecar://context-dashboard/context_board/)
```

## Capabilities (Read-Only & Offline USD Pricing)

- **Context Window, Breakdown & Cache Observation**: Tracks current conversation context against both the platform compression limit and physical model window, renders token breakdown by category from local SQLite `gen_metadata`, and displays a local 5-minute cache observation window countdown.
- **Speed, Latency & Sparkline**: Computes per-turn TTFT, streaming generation speed (`tok/s`), robust IQR-filtered peak `tok/s`, and a recent throughput sparkline.
- **Offline USD Cost & Cache-Drop Anomaly Detection**: Uses built-in offline Standard API USD rates (`promo` / `standard` toggle, no FX/external HTTP requests) to estimate per-turn/session/historical USD cost and cache savings, and flags unexpected short-interval cache drops/clears/misses (automatically excluding compression checkpoints).
- **Subagent Stats & Branch Snapshot Export**: Summarizes child `invoke_subagent` sessions (model, turns, tokens, cache hit rate, USD cost) and exports truncated Markdown/JSONL branch snapshots up to a chosen turn into the conversation's `scratch/` folder.
- **Model Quotas**: Reads live remaining quota fractions and reset times from `GetUserStatus`.
- **Usage Analytics (53-Week Heatmap, Models, Projects, Requests)**: Aggregates Desktop (`~/.gemini/antigravity`) and CLI (`~/.gemini/antigravity-cli`) SQLite `conversations/*.db` and `brain/*/transcript.jsonl` into 12/53-week heatmaps, time-range summaries, model/project breakdowns, and filterable request logs.
- **Full-Text Transcript Search**: Searches local Desktop and CLI `transcript.jsonl` prompts, responses, fenced code blocks, and command outputs.
