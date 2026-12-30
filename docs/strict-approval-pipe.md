# Private approval handoff (#75)

This is an unattached host adapter. The launcher still provides a read-only
page. The Linux test exercises the real store, an anonymous pipe and the
approval command with fixture input.

## Before the terminal accepts commands

The launcher must own a fresh one-way pipe for this attachment. Only the
selected authority may write it. Only the protected listener may read it.
The descriptor checks cannot establish ownership. Neither endpoint comes
from a page, project or command.

1. The authority calls `writeOpeningApproval(fd, enrollment, uncertain)`
   once with the independently checked enrollment. It requires an explicit
   known outcome, then reads the pinned skeleton under lock. A single
   nonblocking write carries the schema, the ten public binding fields and
   the approval code. The key, storage paths and enrollment pin stay behind.
2. A false result withholds approval. The caller must cancel the handoff.
   Never wait for a missing frame, retry a write or send the code over a
   fallback channel.
3. Before navigation, pass the complete private line, including its newline,
   and the independently selected startup binding to `openApprovalOffer`.
   Reject a missing, malformed, duplicate or unexpected frame. Only the
   first frame can open an offer. The pipe owner enforces that ordering.

## While the review is open

The listener can call `offer.read(current, page, uncertain)` with the
current full authority binding and the validated page binding. It returns
the page's approval entry or null. The page omits the revision, so comparing
only the page or its two digests would be insufficient. The notes declaration
must come from the independent human interaction on the protected page.
The handoff never clears pending notes.

Invalidate the offer on every commit, including unchanged recapture and
wrong codes. Either can exhaust eligibility at the same revision. Also
invalidate on lost updates, uncertain outcomes, retirement and pipe closure.
Discard the navigation when the offer is invalidated. Never reuse it for
another window, attachment or revision. The authority still checks the typed
code against the current capture and command history.

Publication to a person remains gated on the listener's handling of pending
notes and lost outcomes. No code belongs in a launcher report, URL, command
argument, diagnostic or general state response.
