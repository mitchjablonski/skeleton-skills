"""The agent host's stop store for #75. Disabled: no launcher slot uses it.

`open_stop_store(node, plan, selection, instance_id)` is for one gated launch.
`instance_id` is the host's own pin of the enrolled stop store, never read from
the store. `register()` claims the next receipt generation from the stored
highest one, under the store's lock, and refuses if any generation is active,
whoever registered it. Each call is made at most once: after a lost reply only
an operator can tell what was written. So each waits for as long as its phase
has left, `seconds`, and sends nothing if that is over. Strict stays unverified.
"""
from hashlib import sha256
import json
from pathlib import Path
import runpy

_LIB = Path(__file__).resolve().parent
_host_reply = runpy.run_path(str(_LIB / "strict-supervisor-handoff.py"))["_host_reply"]
_WORKER = str(_LIB / "strict-launcher-stop-store.mjs")
_CONTEXT = ("projectId", "sessionId", "reviewRoundId")
_MAX_GENERATION = 1_000_000


class StopStore:
    def __init__(self, node, plan, context, instance_id, worker):
        self._node, self._plan, self._context = node, plan, context
        self._instance, self._worker = instance_id, Path(worker)
        self._done, self.sequence = set(), None
        self.helpers = []  # Those not proven gone. The launcher must own this before the first call.

    @property
    def context(self):
        return dict(self._context)

    def _ask(self, operation, seconds, **rest):
        if operation in self._done:
            raise RuntimeError("stop store already asked")
        if not seconds > 0:
            raise RuntimeError("no time left to ask the stop store")
        self._done.add(operation)  # Before the call, so an interruption uses it up too.
        frame = json.dumps({"operation": operation, "plan": self._plan, "context": self._context, **rest})
        return json.loads(_host_reply(self._node, self._worker, [], frame.encode(), seconds=seconds, helpers=self.helpers))

    def register(self, seconds):
        """The generation that is now active for this launch, or an exception."""
        reply = self._ask("claim", seconds, instanceId=self._instance)
        if (type(reply) is not dict or set(reply) != {"generationSequence"}
                or type(reply["generationSequence"]) is not int
                or not 1 <= reply["generationSequence"] <= _MAX_GENERATION):
            raise RuntimeError("generation registration unknown")
        self.sequence = reply["generationSequence"]
        return self.sequence

    def retire(self, observed, seconds):
        """True once the store holds the restart tombstone for this generation."""
        if self.sequence is None or observed["generationSequence"] != self.sequence:
            return False
        reply = self._ask("retire", seconds, instanceId=self._instance, observed=observed)
        return (type(reply) is dict and set(reply) == {"retiredGeneration"}
                and type(reply["retiredGeneration"]) is int and reply["retiredGeneration"] == self.sequence)

    def enrollment(self):
        """The fields of the handoff's FinalizationEnrollment for this generation."""
        name = json.dumps(self._context, sort_keys=True, separators=(",", ":")).encode("ascii")
        directory = self._plan["storeParent"] + "/stop-v1/" + sha256(name).hexdigest()
        return (self._node, directory, *self._context.values(), self.sequence)

    def retain(self, request, seconds):
        """True once the host holds the exact receipt request, before its writer runs."""
        reply = self._ask("retain", seconds, instanceId=self._instance, generationSequence=self.sequence,
                          request=request.decode("ascii"))
        return type(reply) is dict and reply == {"retainedRequest": sha256(request).hexdigest()}


def open_stop_store(node, plan, selection, instance_id, *, worker=_WORKER):
    """`worker` is for tests."""
    return StopStore(node, dict(plan), {name: selection[name] for name in _CONTEXT}, instance_id, worker)
