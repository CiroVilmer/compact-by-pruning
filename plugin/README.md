# compact-by-pruning

Answers a Claude Code compaction with the same conversation, pruned instead of summarised.
Everything you and the assistant wrote stays. Thinking goes, and old large tool results are cut
to their first 300 characters plus a note saying where the full text is.

- Off unless the session's environment has `COMPACT_BY_PRUNING=on`. Then run `/compact`.
- The full text of every result it cuts is saved, in clear text, under
  `<transcript folder>/<session id>/pruned/`. Nothing deletes those files.
- It makes no network request and starts no process.
- Where Claude Code's organization guard loads (a Team or Enterprise login, or a machine with
  managed settings), a plugin installed by a user never answers a compaction: it has to be
  seated by an administrator.

Installation, settings, what it reads and writes, and the design record:
https://github.com/CiroVilmer/compact-by-pruning
