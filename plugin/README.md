# compact-by-pruning

Answers a Claude Code compaction with the same conversation, pruned instead of summarised.
Everything you wrote and everything the assistant said to you stays. Thinking goes, and old
large tool results, notices from background tasks, and briefs and messages to subagents are cut
to their first 300 characters plus a note saying where the full text is. With
`COMPACT_BY_PRUNING_WRITE_BODIES=prose`, so are the bodies of old documents written to prose
files.

- Off unless the session's environment has `COMPACT_BY_PRUNING=on`. Then run `/compact`.
- The full text of everything it cuts is saved, in clear text, under
  `<transcript folder>/<session id>/pruned/`. Nothing deletes those files.
- It makes no network request and starts no process.
- Where Claude Code's organization guard loads (a Team or Enterprise login, or a machine with
  managed settings), a plugin installed by a user never answers a compaction: it has to be
  seated by an administrator.
- The install on a personal plan is untested: the plugin has only run seated on an organization
  account.

Installation, settings, what it reads and writes, and the design record:
https://github.com/CiroVilmer/compact-by-pruning
