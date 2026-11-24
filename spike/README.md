# The spike

A throwaway experiment, kept as a record. It answered the question the whole project rested on:
does a message handed back to Claude Code without its handle lose its thinking, and does the API
accept the conversation afterwards? It does, and the design record (`docs/design.md`, "Spike
result") has the measurements.

`thinking-drop/` is the mod, `run.sh` the measurement, `inspect-session.mjs` a reader for the
transcripts it produced. Nothing installs the mod: it is in no marketplace, and the seat script
no longer copies it. To run it again where the organization guard loads, it would have to be
seated the way the plugin is.
