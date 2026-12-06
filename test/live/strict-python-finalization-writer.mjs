// Host-only child of the opt-in fixture. The host sends its enrollment in
// argv and owns both private pipes. The stopped namespace starts neither end.
import { receiveStopReceiptChild } from "../../lib/strict-stop-receipt-child.mjs";

const enrollment = JSON.parse(process.argv[2]);
const reply = await receiveStopReceiptChild(process.stdin, enrollment);
process.stdout.write(JSON.stringify(reply));
