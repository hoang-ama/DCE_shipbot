import { StringDecoder } from 'node:string_decoder';

/** Parse a single AMI response/event, preserving the colon in header values. */
export function parseStanza(text) {
  const message = {};
  for (const line of text.split(/\r?\n/)) {
    const ix = line.indexOf(':');
    if (ix <= 0) continue;
    const key = line.slice(0, ix).trim();
    if (!key) continue;
    message[key] = line.slice(ix + 1).trim();
  }
  return message;
}

/**
 * AMI TCP frames are CRLFCRLF-delimited. TCP may split both Unicode data and
 * message boundaries arbitrarily; StringDecoder preserves split UTF-8 bytes.
 */
export class AmiFramer {
  constructor(onMessage, maxFrameChars = 2_000_000) {
    this.onMessage = onMessage;
    this.maxFrameChars = maxFrameChars;
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
  }

  push(chunk) {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    while (true) {
      const match = /\r?\n\r?\n/.exec(this.buffer);
      if (!match) break;
      if (match.index > this.maxFrameChars) throw new Error('AMI frame quá dài');
      const block = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const trimmed = block.replace(/^Asterisk Call Manager\/[^\r\n]+\r?\n?/, '').trim();
      if (!trimmed) continue;
      const message = parseStanza(trimmed);
      if (Object.keys(message).length) this.onMessage(message);
    }
    if (this.buffer.length > this.maxFrameChars) throw new Error('AMI frame quá dài');
  }
}
