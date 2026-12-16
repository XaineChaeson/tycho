// Recognize TeX in Markdown text before character escapes consume the delimiters.
// Code spans, fences, destinations and existing dollar math keep their own tokenizers.
import type { State, Tokenizer } from 'micromark-util-types';
import type {} from 'remark-parse';
import type { Plugin } from 'unified';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    texDelimited: 'texDelimited';
    texLine: 'texLine';
  }
}

const slash = 92;
const openParen = 40;
const openBracket = 91;

const tokenize: Tokenizer = (effects, ok, nok) => {
  let close: number;
  let hasContent = false;

  const body: State = code => {
    if (code === null || code === 96) return nok(code);
    // Micromark rejoins paragraph chunks at leaf tokens spanning each line
    // ending (-5, -4, -3). The enclosing token already keeps the source.
    if (code < -2) {
      effects.consume(code);
      effects.exit('texLine');
      effects.enter('texLine');
      return body;
    }
    effects.consume(code);
    if (code === slash) return escaped;
    if (code > 32) hasContent = true;
    return body;
  };

  const escaped: State = code => {
    // A new opener belongs to a later pair, even while the first is still streaming.
    if (code === null || code === openParen || code === openBracket) return nok(code);
    if (code < -2) return body(code);
    if (code === close) {
      if (!hasContent) return nok(code);
      effects.consume(code);
      effects.exit('texLine');
      effects.exit('texDelimited');
      return ok;
    }
    hasContent = true;
    effects.consume(code);
    return body;
  };

  return code => {
    effects.enter('texDelimited');
    effects.enter('texLine');
    effects.consume(code);
    return marker => {
      if (marker !== openParen && marker !== openBracket) return nok(marker);
      close = marker === openParen ? 41 : 93;
      effects.consume(marker);
      return body;
    };
  };
};

export const remarkTexDelimiters: Plugin = function () {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({ text: { [slash]: { tokenize } } });
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      texDelimited(token) {
        const raw = this.sliceSerialize(token);
        const value = raw.slice(2, -2).trim();
        // Display math can share a paragraph with the preceding line. Keep the
        // phrasing node and let KaTeX's display span start its own line.
        const mode = raw[1] === '[' ? 'math-display' : 'math-inline';
        this.enter({
          type: 'inlineMath', value,
          data: { hName: 'code', hProperties: { className: [mode] }, hChildren: [{ type: 'text', value }] },
        }, token);
      },
    },
    exit: { texDelimited(token) { this.exit(token); } },
  });
};
