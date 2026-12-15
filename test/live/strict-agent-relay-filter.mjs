// Trusted host worker: text replies are length-prefixed. A 0xFFFF request
// returns one fixed-size status record without closing; 0x0000 finishes the parser.
import { once } from 'node:events';
import { createStrictPtyOutput } from '../../lib/strict-pty-output.mjs';

const filter = createStrictPtyOutput();
const kinds = [null, 'osc', 'dcs', 'apc', 'pm', 'sos', 'csi', 'escape'];
const STATUS_QUERY = 0xffff;
const header = Buffer.alloc(2);
let headerUsed = 0;
let body = null;
let bodyUsed = 0;

async function writeStatus() {
  const pending = filter.withheld();
  const index = kinds.indexOf(pending?.kind ?? null);
  if (index < 0) throw new Error('filter-protocol');
  const record = Buffer.alloc(9);
  record[0] = index;
  record.writeBigUInt64BE(BigInt(pending?.bytes ?? 0), 1);
  if (!process.stdout.write(record)) await once(process.stdout, 'drain');
}

async function respond(input) {
  // Buffer is a Uint8Array subclass; the parser intentionally requires the
  // intrinsic Uint8Array tag, so give it an ordinary view.
  const result = Buffer.from(filter.push(new Uint8Array(input)), 'ascii');
  if (result.length > input.length || result.some(b => b !== 10 && (b < 32 || b > 126))) {
    throw new Error('filter-protocol');
  }
  const frame = Buffer.alloc(2 + result.length);
  frame.writeUInt16BE(result.length);
  result.copy(frame, 2);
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
        if (size === STATUS_QUERY) {
          await writeStatus();
          headerUsed = 0;
          continue;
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
