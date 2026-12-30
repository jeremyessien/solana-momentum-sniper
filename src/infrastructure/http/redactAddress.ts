import { domainToUnicode } from 'node:url';

// A piece of an address shorter than this is too short to be a key, and taking it out of a message
// would only garble it.
export const MIN_KEY_CHARS = 8;
// A piece longer than this is looked for only as written, in the letter case it was given in. It
// keeps the pattern built for each piece well inside what the engine accepts.
export const MAX_PATTERN_CHARS = 4096;
// A run of key characters longer than this is not also looked for without the words at its ends.
const MAX_WORDED_RUN_CHARS = 128;

// None of them holds a space, so one that lands inside some other value does not cut that value in
// two for whatever reads the text next.
const LABELS = ['[address]', '[host]', '[removed]'] as const;
// Stand-ins used while the text is searched, so that a label already put in is never itself taken
// for part of the address.
const MARK_BASE = 0xe000;
const MARKS = /[\uE000-\uE002]/g;

const decodeOrKeep = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

// Puts `by` wherever the piece occurs, whatever the case of its letters A to Z.
const replacerOf = (piece: string): ((text: string, by: string) => string) => {
  if (piece.length > MAX_PATTERN_CHARS) return (text, by) => text.split(piece).join(by);
  const pattern = new RegExp(piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  return (text, by) => text.replace(pattern, by);
};

// What is left of a run when the words at its start, or the words at its end, are dropped at a
// dash or underscore: "token-0a1b-2c3d" also gives "0a1b-2c3d" and "2c3d", "token-0a1b" and "token".
const withoutWordsAtAnEnd = (run: string): string[] =>
  [...run.matchAll(/[-_]+/g)].flatMap((gap) => [
    run.slice(gap.index + gap[0].length),
    run.slice(0, gap.index),
  ]);

// A key can be only a piece of a part of an address: after a name and an equals sign in the path,
// before a file ending, behind a word and a dash. So a text is cut up several ways. A percent
// sequence ends a run, because it is never part of a key as the key is written elsewhere.
const smallerPiecesOf = (text: string): string[] => {
  const runs = text.split(/%[0-9A-Fa-f]{2}|[^A-Za-z0-9_-]+/);
  return [
    ...text.split(/[/?#&=;,:@]+/),
    ...text.split(/[\s/?#&=;,:@]+/),
    ...runs,
    ...runs.flatMap((run) => run.split(/[-_]+/)),
    ...runs.filter((run) => run.length <= MAX_WORDED_RUN_CHARS).flatMap(withoutWordsAtAnEnd),
  ];
};

// Makes the function that takes a service's address out of text before the text is logged or
// returned. A provider's key can sit anywhere in the address, so this is what is looked for:
//
//  - the address whole: as given, decoded, and as Node writes it;
//  - its host as Node writes it, with and without the port, and as it reads when it is not plain
//    ASCII;
//  - every piece of MIN_KEY_CHARS or more. The pieces are the user name, the password, each label
//    of the host, each piece of the path, each name and value in the query, and the fragment, as
//    Node writes them and decoded. Then each of those, and the address itself as given and
//    decoded, cut up again: at the signs that divide an address (/ ? # & = ; , : @), at those and
//    spaces, into unbroken runs of letters, digits, dashes and underscores, into the words of
//    each run, and into what is left of a run of up to MAX_WORDED_RUN_CHARS when the words at
//    its start or at its end are dropped at a dash or underscore.
//
// The address whole goes first, then `alsoClean` runs, then the host and the pieces go, longest
// first. `alsoClean` is for a rule that reads a name in front of a value, such as "api-key=": run
// after this function it would no longer find a name that a piece of the address had replaced, and
// run before it the address would no longer be found whole.
//
// Nothing else is found. A key is missed when it is written another way than in the address (cut
// short, with its dashes left out, encoded again, with letters outside A to Z in the other case),
// when it is only part of a piece (a key with dots in it behind an exclamation mark, a key with
// dashes in it that has a word on both sides), when it is shorter than MIN_KEY_CHARS, and when
// two pieces run into each other in the text. A host written another way than Node writes it is
// found only inside the address whole. A host is taken out however short it is, which garbles
// text if the host is a common word.
export const createAddressRedactor = (
  address: string,
  alsoClean: (text: string) => string = (text) => text,
): ((text: string) => string) => {
  // Typed as text, but a URL object handed over by mistake must not switch this off.
  const given = String(address);
  const wanted = new Map<string, number>();
  const lookFor = (text: string, label: number, atLeast = 1): void => {
    // The text searched has had these characters replaced, so a piece that holds one must match
    // what the text now reads.
    const piece = text.replace(MARKS, '?');
    if (piece.length >= atLeast && !wanted.has(piece)) wanted.set(piece, label);
  };
  lookFor(given, 0);
  lookFor(decodeOrKeep(given), 0);
  const parts: string[] = [];
  if (URL.canParse(given)) {
    const parsed = new URL(given);
    lookFor(parsed.href, 0);
    // An IPv6 host is written in brackets in an address and without them in Node's errors, and a
    // host name may be given with a closing dot and reported without it.
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    const readableHost = domainToUnicode(bareHost);
    for (const host of [parsed.host, bareHost, readableHost]) lookFor(host, 1);
    const queryParts = parsed.search
      .slice(1)
      .split('&')
      .flatMap((pair) => {
        const at = pair.indexOf('=');
        return at < 0 ? [pair] : [pair.slice(0, at), pair.slice(at + 1)];
      });
    parts.push(
      parsed.username,
      parsed.password,
      ...bareHost.split('.'),
      ...readableHost.split('.'),
      ...parsed.pathname.split(/[/;]/),
      ...queryParts,
      parsed.hash.slice(1),
    );
  }
  // Each part is decoded on its own, so a percent sequence that does not decode somewhere else in
  // the address does not stop this one being read.
  for (const source of [given, decodeOrKeep(given), ...parts, ...parts.map(decodeOrKeep)]) {
    lookFor(source, 2, MIN_KEY_CHARS);
    for (const piece of smallerPiecesOf(source)) {
      lookFor(piece, 2, MIN_KEY_CHARS);
      // A piece cut off at an equals sign may be a value that ends in an encoded one of its own.
      lookFor(decodeOrKeep(piece), 2, MIN_KEY_CHARS);
    }
  }
  // Longest first, so that a host name that happens to occur inside a key does not break the key up
  // and leave the rest of it behind.
  const searchesFor = (isWanted: (label: number) => boolean) =>
    [...wanted]
      .filter(([, label]) => isWanted(label))
      .sort(([a], [b]) => b.length - a.length)
      .map(([piece, label]) => ({
        replace: replacerOf(piece),
        mark: String.fromCharCode(MARK_BASE + label),
      }));
  const whole = searchesFor((label) => label === 0);
  const rest = searchesFor((label) => label !== 0);
  const takeOut = (
    text: string,
    { replace, mark }: { replace: (text: string, by: string) => string; mark: string },
  ): string => replace(text, mark);
  return (text) => {
    // A stand-in that was already in the text would come out as a label where nothing was removed.
    const withoutAddress = whole.reduce(takeOut, text.replace(MARKS, '?'));
    return rest
      .reduce(takeOut, alsoClean(withoutAddress))
      .replace(MARKS, (mark) => LABELS[mark.charCodeAt(0) - MARK_BASE] ?? '');
  };
};
