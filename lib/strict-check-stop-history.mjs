// Private, one-shot outside-host child. The supervisor enforces the deadline.
import { receiveStopHistoryCheck } from "./strict-protected-history.mjs";

process.stdout.write(await receiveStopHistoryCheck(process.stdin));
