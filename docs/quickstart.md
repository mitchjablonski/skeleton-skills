# skel quickstart

The human reviews the plan. The agent runs the review and fill commands.

1. **Human:** follow [Install](../README.md#install) to clone the CLI and install
   the plugin. Run the guide's `node` command for `skel install` from your project,
   then restart Claude Code. The plugin doesn't put `skel` on your PATH.
2. **Agent:** `skel init "<title>"`, write the skeleton (real files and
   signatures, every body a fenced `SKEL_TODO` stub), then `skel serve` and
   give the human the whole URL, including `#t=…` (`skel review` writes a
   static page instead).
3. **Human:** click a line number to comment. Choosing a verdict only updates
   your draft. Click **Copy feedback for Claude** and paste it into chat, or
   give a clear yes in chat. After changes, review the new version again.
4. **Agent:** apply every comment. After the human approves, run
   `skel approve`: bare when they said yes in chat, or
   `skel approve --reviewed <version>` with the version from the feedback
   they pasted. Never pass a version the human didn't give you. Run it only
   after their explicit yes; the human answers any permission prompt.
5. **Agent, per step:** `skel next`, fill only inside the active fences,
   test, then `skel done`.
6. **Agent:** run the full project test suite, then ask the human whether to
   finalize. If they agree, run `skel finalize`. The human answers any
   permission prompt.

When skel refuses:
- **`done`, `SKEL_TODO` left:** finish that step's fences.
- **`done` or `finalize`, drift** (a `file:line` diff outside the fences, a
  whitespace-only change, or a new, changed or deleted file): restore only the
  reported lines. Or propose the structural change; once the human agrees,
  `skel reshape`, edit, and get the new version approved.
- **The hook asks about, or refuses, an edit outside the fence:** that's a
  skeleton change. Propose it, and don't retry it another way.
- **`approve`, a diff since the reviewed version:** tell the human what
  changed and have them reload the page and look again. Then approve with the
  new `--reviewed` from their paste, or bare after a new yes in chat.
- **A step filled without `skel next`:** `skel start <id> --force` reopens it,
  so `skel done` can check it.
