// Match complete source tokens at the cursor. An unterminated quoted string
// must stop verification even when the repair engine returned a closed one.
function tokenize(source: string): string[] | null {
  const token = /[ \t\r\n]+|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[{}[\],:]|[^"'{}[\],: \t\r\n]+/gy;
  const tokens: string[] = [];
  while (token.lastIndex < source.length) {
    const match = token.exec(source);
    if (!match) return null;
    if (!/^[ \t\r\n]/u.test(match[0])) tokens.push(match[0]);
  }
  return tokens;
}

function decodeString(token: string): string {
  if (token.startsWith('"')) return JSON.parse(token);
  // Preserve JSON escapes and translate only the quoting convention.
  const body = token.slice(1, -1).replace(/\\[\s\S]|"/gu, part => {
    if (part === "\\'") return "'";
    return part === '"' ? '\\"' : part;
  });
  return JSON.parse('"' + body + '"');
}

// Keep the significant digits and decimal exponent. Converting only through
// Number would silently equate 9007199254740993 with 9007199254740992.
function decimalValue(text: string): string | null {
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(text);
  if (!match) return null;
  const fraction = match[3] ?? '';
  const digits = (match[2] + fraction).replace(/^0+/u, '');
  if (!digits) return '0';
  const significant = digits.replace(/0+$/u, '');
  const exponent = Number(match[4] ?? 0) - fraction.length + digits.length - significant.length;
  return match[1] + significant + 'e' + exponent;
}

/** Check that the proposed event retains each source field and value in its original container. */
export function verifyEventRepair(raw: string, value: Record<string, unknown>): 'closed-event-wrapper' | 'repaired-event-syntax' | null {
  const tokens = tokenize(raw);
  if (!tokens || tokens[0] !== '{') return null;
  const input = tokens;
  let index = 1;
  let changedSyntax = false;
  let missingWrapper = false;

  function consume(token: string): boolean {
    if (input[index] !== token) return false;
    index += 1;
    return true;
  }

  function matchesValue(expected: unknown): boolean {
    const token = input[index++];
    if (token === undefined) return false;
    if (expected === null) return token === 'null';
    if (Array.isArray(expected)) return token === '[' && matchesContainer(expected, false);
    if (typeof expected === 'object') {
      return token === '{' && matchesContainer(expected as Record<string, unknown>, false);
    }
    if (typeof expected === 'string') {
      if (token[0] !== '"' && token[0] !== "'") return false;
      if (token[0] === "'") changedSyntax = true;
      return decodeString(token) === expected;
    }
    if (typeof expected === 'number') {
      return Number.isFinite(expected) && decimalValue(token) === decimalValue(String(expected));
    }
    return typeof expected === 'boolean' && token === String(expected);
  }

  function matchesContainer(expected: Record<string, unknown> | unknown[], root: boolean): boolean {
    const close = Array.isArray(expected) ? ']' : '}';
    const length = Array.isArray(expected) ? expected.length : Object.keys(expected).length;
    if (consume(close)) return length === 0;
    const seenKeys = new Set<string>();
    let count = 0;
    while (count < length) {
      let member: unknown;
      if (Array.isArray(expected)) {
        member = expected[count];
      } else {
        const token = input[index++];
        if (!token) return false;
        let key = token;
        if (token[0] === '"' || token[0] === "'") key = decodeString(token);
        else if (!/^[\p{L}_$][\p{L}\p{M}\p{N}_$-]*$/u.test(token)) return false;
        if (seenKeys.has(key) || !Object.prototype.hasOwnProperty.call(expected, key)) return false;
        seenKeys.add(key);
        if (token[0] !== '"') changedSyntax = true;
        if (!consume(':')) changedSyntax = true;
        member = expected[key];
      }
      if (!matchesValue(member)) return false;
      count += 1;
      if (consume(close)) return count === length;
      if (root && index === input.length) {
        missingWrapper = true;
        return count === length;
      }
      if (consume(',')) {
        if (consume(close)) {
          changedSyntax = true;
          return count === length;
        }
      } else {
        changedSyntax = true;
      }
    }
    return false;
  }

  try {
    if (!matchesContainer(value, true) || index !== input.length) return null;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) return null;
    throw error;
  }
  if (changedSyntax) return 'repaired-event-syntax';
  return missingWrapper ? 'closed-event-wrapper' : null;
}
