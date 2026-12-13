// Live note frames. A browser edit carries its document identity and a local sequence
// number. Acknowledgements refer to one connection and follow a durable write.
export const SYNC1 = 0, SYNC2 = 1, UPDATE = 2, EDIT = 3;

export function editFrame({ gen, base }, seq, update) {
  const header = new TextEncoder().encode(JSON.stringify({ gen, base, seq }));
  const out = new Uint8Array(2 + header.length + update.length);
  out[0] = EDIT;
  out[1] = header.length;
  out.set(header, 2);
  out.set(update, 2 + header.length);
  return out;
}

export function readEdit(frame) {
  const start = 2 + frame[1];
  const { gen, base, seq } = JSON.parse(new TextDecoder().decode(frame.subarray(2, start)));
  if (typeof gen !== 'string' || !Number.isSafeInteger(base) || !Number.isSafeInteger(seq)) throw new Error('invalid edit');
  return { gen, base, seq, update: frame.subarray(start) };
}
