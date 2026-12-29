// Chromium may compact its log into tables before migration runs. Their blocks
// are Snappy-compressed and omit key prefixes shared with the previous entry.
// https://github.com/google/leveldb/blob/main/doc/table_format.md
function varint(data: Buffer, at: number): [value: number, next: number] {
  let value = 0;
  for (let scale = 1; ; scale *= 128) {
    const byte = data.readUInt8(at++);
    value += (byte & 127) * scale;
    if (byte < 128) return [value, at];
  }
}

function unsnappy(data: Buffer) {
  let [size, at] = varint(data, 0);
  // Snappy cannot expand beyond this ratio. Do not trust a damaged length.
  if (size > data.length * 32) throw new Error('Invalid Snappy length');
  const out = Buffer.alloc(size);
  let end = 0;
  while (at < data.length) {
    const tag = data[at++];
    const kind = tag & 3;
    let length = (tag >> 2) + 1;
    if (kind === 0) {
      if (length > 60) {
        const bytes = length - 60;
        length = data.readUIntLE(at, bytes) + 1;
        at += bytes;
      }
      data.copy(out, end, at, at += length);
      end += length;
      continue;
    }
    const bytes = kind === 3 ? 4 : kind;
    let offset = data.readUIntLE(at, bytes);
    at += bytes;
    if (kind === 1) {
      length = ((tag >> 2) & 7) + 4;
      offset += (tag >> 5) << 8;
    }
    if (!offset || offset > end || end + length > size) throw new Error('Invalid Snappy copy');
    // Copies may overlap their own output.
    while (length--) out[end] = out[end++ - offset];
  }
  return out;
}

function* entries(file: Buffer, handle: Buffer): Generator<[key: Buffer, value: Buffer]> {
  const [offset, next] = varint(handle, 0);
  const [size] = varint(handle, next);
  const raw = file.subarray(offset, offset + size);
  const block = file.readUInt8(offset + size) === 1 ? unsnappy(raw) : raw;
  const end = block.length - 4 - 4 * block.readUInt32LE(block.length - 4);
  let key: Buffer = Buffer.alloc(0);
  for (let at = 0; at < end;) {
    const [shared, a] = varint(block, at);
    const [unshared, b] = varint(block, a);
    const [length, c] = varint(block, b);
    key = Buffer.concat([key.subarray(0, shared), block.subarray(c, c + unshared)]);
    at = c + unshared + length;
    yield [key, block.subarray(c + unshared, at)];
  }
}

/** Yields complete keys without their 8-byte sequence suffix, and values. */
export function* tableEntries(file: Buffer): Generator<[key: Buffer, value: Buffer]> {
  const footer = file.subarray(-48);
  let at = 0;
  // Skip the metaindex handle. The index handle follows it.
  for (let i = 0; i < 2; i++) [, at] = varint(footer, at);
  for (const [, handle] of entries(file, footer.subarray(at))) {
    for (const [key, value] of entries(file, handle)) yield [key.subarray(0, -8), value];
  }
}
