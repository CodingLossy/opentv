import { makeValidJpeg } from './media.ts';

export const jpeg = makeValidJpeg();
export const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
export const webp = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64');
export const mov = Buffer.from('0000001466747970717420200000020071742020', 'hex');
export const webm = Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810242858102', 'hex');
export const mkv = Buffer.from('1a45dfa3a34286810142f7810142f2810442f381084282886d6174726f736b614287810442858102', 'hex');

export function transportStream(packet: 188 | 192) {
  const stream = Buffer.alloc(packet * 5, 0xff);
  for (let start = 0; start < stream.length; start += packet) {
    if (packet === 192) stream.writeUInt32BE(start, start);
    // Null packet (PID 0x1fff), payload only.
    stream.set([0x47, 0x1f, 0xff, 0x10], start + packet - 188);
  }
  return stream;
}

function utf16(text: string) {
  const le = Buffer.from(text, 'utf16le');
  return [le, Buffer.from(le).swap16()];
}

// In both languages a 0x9b continuation byte precedes a code point straddling byte 512.
function splitHtml(text: string) {
  const start = '\ufeff<html>private-detail ' + text;
  return Buffer.from(start + ' '.repeat(511 - Buffer.byteLength(start)) + text + '</html>');
}

export const localErrorPages = [
  Buffer.from('<h1>Gateway Timeout</h1>'.repeat(17)),
  // 'G' aligns with TS or M2TS sync bytes. A NUL, UTF-16 padding or a
  // multibyte character crossing the four-packet sample is still text.
  Buffer.from('<h1>Gateway Timeout</h1>'.repeat(17) + '\0'),
  Buffer.from('Gateway Timeout'.padEnd(94).repeat(4), 'utf16le'),
  Buffer.from('G\u7f51\u5173\u9519\u8bef'.padEnd(94).repeat(4), 'utf16le'),
  Buffer.from('G503 Gateway Timeout'.padEnd(188).repeat(4).slice(0, -1) + '\u2026'),
  // Each UTF-8 noncharacter ends exactly at the four-packet sample boundary.
  ...['\ufffe', '\uffff'].map(char => Buffer.from('G503 Gateway Timeout'.padEnd(188).repeat(4).slice(0, -3) + char + ' retry')),
  // These 47- and 24-byte log lines align G with every TS or M2TS sync byte.
  Buffer.from('Graph execution failed: \x1b[31mout of memory\x1b[0m\n'.repeat(16)),
  Buffer.from('[E] GPU: \x1b[31merror\x1b[0m\n'.repeat(16)),
  Buffer.from('[E] GPU: \x9b31mfailure\x9b0m\n'.repeat(16), 'latin1'),
  // A partial final packet can already contradict the preceding sync bytes.
  ...[188, 192].map(size => Buffer.from(((size === 188 ? '' : '[E] ') + 'GPU: \x1b[2Kfailed').padEnd(size).repeat(2) + 'Aborted')),
  // Two complete M2TS packets in length, including the four-byte prefixes.
  Buffer.from('[E] GPU: \xe9chec du test'.padEnd(24).repeat(16), 'latin1'),
  Buffer.from('[E] GPU: \x1b[2Kfailed'.padEnd(24).repeat(16)),
  // Windows-1252 punctuation and ANSI cursor positioning look binary before the third M2TS sync byte.
  ...['can\x92t load', 'error \x96 retry', '\x1b[1;1Hfailed'].flatMap(message =>
    [384, 385, 386, 387].map(length => Buffer.from(('[E] GPU: ' + message).padEnd(24).repeat(17).slice(0, length), 'latin1'))),
  // 400-byte TS-aligned and 408-byte M2TS-aligned diagnostics with Windows-1252, ANSI cursor moves, embedded NULs, or four 0xff bytes.
  ...['can\x92t load', '\x1b[1;1Hfailed', 'err\0failed', 'can\x92\x1b[Hfail\0', 'bad \xff\xff\xff\xff data'].flatMap(message => [
    Buffer.from(('Graph execution failed: ' + message + '\n').padEnd(47).repeat(9).slice(0, 400), 'latin1'),
    Buffer.from(('[E] GPU: ' + message).padEnd(24).repeat(17), 'latin1'),
  ]),
  // Latin-1 diagnostics whose prefix and 0xff run resemble an MPEG-TS adaptation field.
  ...['G503\t ' + '\xff'.repeat(8), 'GPU:  ' + '\xff'.repeat(32)].flatMap(message => [
    Buffer.from(message.padEnd(188).repeat(3).slice(0, 400), 'latin1'),
    Buffer.from(('[E] ' + message).padEnd(192).repeat(3).slice(0, 408), 'latin1'),
  ]),
  Buffer.from('G'.repeat(400)),
  ...['Bad gateway', '502 Bad Gateway', 'Error', 'Gateway – unavailable', 'Gateway 网关错误', '⚠️ 网关错误']
    .flatMap(message => [...utf16(message), ...utf16(message + '\0')]),
  ...utf16('\ufeff<!-- proxy --><html>private-detail</html>\0'),
  ...utf16('\ufeff<center><h1>502 Bad Gateway</h1></center>'),
  Buffer.from('\x1b[31m<html>private-detail</html>\x1b[0m\0'),
  Buffer.from('\x9b31mBad gateway\x9b0m', 'latin1'),
  Buffer.from('\x1b[38:2::255:0:0mBad gateway\x1b[0m'),
  Buffer.from('<html><body><svg/></body></html>'),
  Buffer.from('x'.repeat(511) + '\x1b[0m'),
  splitHtml('国内网关错误'), splitHtml('アクセスできません'),
  Buffer.from('fixture\0'), Buffer.from('AQID', 'base64'),
];
