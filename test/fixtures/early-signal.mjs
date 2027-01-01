// Python for #75 tests: a real SIGTERM that lands just before the signals are blocked.
export const EARLY = String.raw`
import ctypes, itertools, signal
class Early(BaseException):  # As the launcher's own, so "except Exception" can't hide it.
    pass
def early(call):
    """Run call() with a SIGTERM inside its first blocking mask call, before the mask applies.
    C code alone sends it, from the call's own argument, so Python can run the handler only
    once the mask is on. Returns whether the handler raised, and whether the mask is as before."""
    real, ring = signal.pthread_sigmask, ctypes.CDLL(None)["raise"]  # It returns 0, so filter drops it.
    def mask(how, numbers):
        if how == signal.SIG_BLOCK and numbers:
            signal.pthread_sigmask = real
            numbers = itertools.chain(filter(ring, [int(signal.SIGTERM)]), numbers)
        return real(how, numbers)
    def handler(number, frame):
        raise Early
    before, previous = real(signal.SIG_BLOCK, ()), signal.signal(signal.SIGTERM, handler)
    signal.pthread_sigmask, raised = mask, False
    try:
        call()
    except Early:
        raised = True
    finally:
        signal.pthread_sigmask = real
        after = real(signal.SIG_SETMASK, before)
        signal.signal(signal.SIGTERM, previous)
    return [raised, after == before]
`;
