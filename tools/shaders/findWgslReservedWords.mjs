import language from './wgslReservedWords.json' with { type: 'json' };

const reservedWords = new Set(language.words);

/**
 * Find reserved identifier tokens without treating comments or identifier substrings as code.
 * This is a development-only lexical check, not a WGSL parser or native compilation substitute.
 * @param {string} code Actual WGSL text, including shared fragments.
 * @returns {{word:string,line:number,column:number}[]} Errors with one-based lines and UTF-16 columns.
 */
export function findWgslReservedWords(code) {
  const identifier = /[_\p{XID_Start}][\p{XID_Continue}]*/uy;
  const diagnostics = [];
  let index = 0;
  let line = 1;
  let lineStart = 0;
  let blockDepth = 0;
  let lineComment = false;
  while (index < code.length) {
    const current = code[index];
    const next = code[index + 1];
    if (
      current === '\r' ||
      current === '\n' ||
      current === '\v' ||
      current === '\f' ||
      current === '\u0085' ||
      current === '\u2028' ||
      current === '\u2029'
    ) {
      index += current === '\r' && next === '\n' ? 2 : 1;
      line++;
      lineStart = index;
      lineComment = false;
      continue;
    }
    if (lineComment) {
      index++;
      continue;
    }
    // WGSL block comments nest; a // inside one does not start a line comment.
    if (blockDepth > 0) {
      if (current === '/' && next === '*') {
        blockDepth++;
        index += 2;
      } else if (current === '*' && next === '/') {
        blockDepth--;
        index += 2;
      } else {
        index++;
      }
      continue;
    }
    if (current === '/' && next === '/') {
      lineComment = true;
      index += 2;
      continue;
    }
    if (current === '/' && next === '*') {
      blockDepth = 1;
      index += 2;
      continue;
    }
    identifier.lastIndex = index;
    const token = identifier.exec(code);
    if (token === null) {
      index++;
      continue;
    }
    const word = token[0];
    if (reservedWords.has(word)) {
      diagnostics.push({ word, line, column: index - lineStart + 1 });
    }
    index += word.length;
  }
  return diagnostics;
}
