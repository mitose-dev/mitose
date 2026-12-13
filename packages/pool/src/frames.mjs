// Length-prefixed v8-serialized frames over a stream socket (same structured-clone
// semantics as child_process "advanced" serialization, which Vitest's forks pool uses).
import { serialize, deserialize } from 'node:v8';

export function writeFrame(sock, value, cb) {
  const body = serialize(value);
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32LE(body.length, 0);
  sock.cork();
  sock.write(head);
  const ok = sock.write(body, cb);
  sock.uncork();
  return ok;
}

export function readFrames(sock, onFrame) {
  let chunks = [];
  let size = 0;
  let need = -1;
  sock.on('data', (data) => {
    chunks.push(data);
    size += data.length;
    for (;;) {
      if (need < 0) {
        if (size < 4) return;
        const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
        need = buf.readUInt32LE(0);
        chunks = [buf.subarray(4)];
        size -= 4;
      }
      if (size < need) return;
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
      const frame = buf.subarray(0, need);
      const rest = buf.subarray(need);
      chunks = rest.length ? [rest] : [];
      size = rest.length;
      need = -1;
      onFrame(deserialize(frame));
    }
  });
}
