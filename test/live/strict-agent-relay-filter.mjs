// Trusted host worker: push replies carry a length-prefixed plain-text
// frame followed by a 9-byte withheld status trailer; 0x0000 finishes the parser.
import { once } from 'node:events';
import { createStrictPtyOutput } from '../../lib/strict-pty-output.mjs';

const filter = createStrictPtyOutput();
const kinds = [null, 'osc', 'dcs', 'apc', 'pm', 'sos', 'csi', 'escape'];
const header = Buffer.alloc(2);
let headerUsed = 0;
let body = null;
let bodyUsed = 0;

function encodeStatus() {
  const pending = filter.withheld();
  const index = kinds.indexOf(pending?.kind ?? null);
  if (index < 0) throw new Error('filter-protocol');
  const record = Buffer.alloc(9);
  record[0] = index;
  record.writeBigUInt64BE(BigInt(pending?.bytes ?? 0), 1);
  return record;
}

async function writeStatus() {
  if (!process.stdout.write(encodeStatus())) await once(process.stdout, 'drain');
}

async function respond(input) {
  // Buffer is a Uint8Array subclass; the parser intentionally requires the
  // intrinsic Uint8Array tag, so give it an ordinary view.
  const result = Buffer.from(filter.push(new Uint8Array(input)), 'ascii');
  if (result.length > input.length || result.some(b => b !== 10 && (b < 32 || b > 126))) {
    throw new Error('filter-protocol');
  }
  const status = encodeStatus();
  const frame = Buffer.alloc(2 + result.length + status.length);
  frame.writeUInt16BE(result.length);
  result.copy(frame, 2);
  status.copy(frame, 2 + result.length);
  if (!process.stdout.write(frame)) await once(process.stdout, 'drain');
}

try {
  input: for await (const chunk of process.stdin) {
    let offset = 0;
    while (offset < chunk.length) {
      if (body === null) {
        const count = Math.min(2 - headerUsed, chunk.length - offset);
        chunk.copy(header, headerUsed, offset, offset + count);
        headerUsed += count;
        offset += count;
        if (headerUsed !== 2) continue;
        const size = header.readUInt16BE();
        if (size === 0) {
          if (offset !== chunk.length) throw new Error('filter-protocol');
          await writeStatus();
          headerUsed = 0;
          break input;
        }
        if (size > 8192) throw new Error('filter-protocol');
        body = Buffer.alloc(size);
        bodyUsed = 0;
      }
      const count = Math.min(body.length - bodyUsed, chunk.length - offset);
      chunk.copy(body, bodyUsed, offset, offset + count);
      bodyUsed += count;
      offset += count;
      if (bodyUsed === body.length) {
        await respond(body);
        body = null;
        headerUsed = 0;
      }
    }
  }
  if (body !== null || headerUsed !== 0) throw new Error('filter-protocol');
  filter.end();
} catch {
  // No errors, input, or parser state are printed on either output stream.
  process.exitCode = 1;
  process.stdin.destroy();
}
