// Keep a completed bold span stable when the next streamed character follows “）**”.
import { attention } from 'micromark-core-commonmark';
import type { Construct } from 'micromark-util-types';
import type {} from 'remark-parse';
import type { Plugin } from 'unified';

const afterParenthesis: Construct = {
  ...attention,
  tokenize(effects, ok, nok) {
    if (this.previous !== 0xff09 && this.previous !== 0x29) {
      return attention.tokenize.call(this, effects, ok, nok);
    }
    return attention.tokenize.call(this, effects, next => {
      const token = this.events.at(-1)?.[1];
      if (token?.type === 'attentionSequence' && token.end.offset - token.start.offset === 2
        && next !== null && next > 0 && /\p{Script=Han}/u.test(String.fromCodePoint(next))) {
        // Keep the opener flag too. Micromark still pairs runs, including nested
        // emphasis and cases where the bold text starts after the parenthesis.
        token._close = true;
      }
      return ok(next);
    }, nok);
  },
};

export const remarkHanBold: Plugin = function () {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({ text: { 42: afterParenthesis } });
};
