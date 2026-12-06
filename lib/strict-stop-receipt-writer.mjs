// Internal host supervisor child. The parent owns the private socket and
// supplies its trusted enrollment separately from the one request on stdin.
import { receiveStopReceiptChild } from "./strict-stop-receipt-child.mjs";

const enrollment = JSON.parse(process.argv[2]);
const reply = await receiveStopReceiptChild(process.stdin, enrollment);
process.stdout.write(JSON.stringify(reply));
