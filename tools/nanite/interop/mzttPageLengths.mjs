/** Publish one decoded byte length per external page. Row offsets and the sentinel are in u32 words. */
export function appendPageLengths(packet, rows) {
  const headerWords = rows.length + 1;
  const table = new Uint32Array(headerWords + rows.reduce((sum, row) => sum + row.length, 0));
  let cursor = headerWords;
  for (const [row, lengths] of rows.entries()) {
    table[row] = cursor;
    table.set(lengths, cursor);
    cursor += lengths.length;
  }
  table[rows.length] = cursor;
  const result = Buffer.concat([packet, Buffer.from(table.buffer)]);
  result.writeUInt32LE(packet.length, 20);
  return result;
}

/** Bind the optional MZB1 section at admission, before any length is used to size a decoder output. */
export function bindPageLengths(bytes, route) {
  const offset = new DataView(bytes).getUint32(20, true);
  if (offset === 0) return undefined;
  if (offset % 4 || offset >= bytes.byteLength || (bytes.byteLength - offset) % 4) {
    throw new RangeError('Invalid MZB1 page length section.');
  }
  const words = new Uint32Array(bytes, offset);
  const rows = route[0];
  if (words[0] !== rows + 1 || words[rows] !== words.length) throw new RangeError('Invalid page length rows.');
  for (let row = 0; row < rows; row++) {
    const at = route[1 + row];
    // The physical address array has a slot for page zero and an end sentinel.
    const externalPages = route[at + 3] - route[at + 1] - 2;
    if (externalPages < 0 || words[row + 1] - words[row] !== externalPages) {
      throw new RangeError('Page lengths differ from the physical route.');
    }
  }
  for (let i = rows + 1; i < words.length; i++) {
    if (!words[i] || words[i] > 16 * 1024 * 1024) throw new RangeError('Invalid decoded geometry page length.');
  }
  return words;
}
