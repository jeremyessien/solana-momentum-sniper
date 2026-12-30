import { describe, expect, test } from 'vitest';
import { createAddressRedactor, MAX_PATTERN_CHARS, MIN_KEY_CHARS } from './redactAddress.js';

const KEY = '0a1b2c3d-1111-2222-3333-444455556666';

describe('an address with its key in the query', () => {
  const address = `https://mainnet.node-provider.test/?api-key=${KEY}`;
  const redact = createAddressRedactor(address);

  test('the address whole, as given and as Node writes it', () => {
    expect(redact(`request to ${address} failed`)).toBe('request to [address] failed');
    const upper = 'HTTPS://Mainnet.Node-Provider.Test:443/?api-key=KEY-IN-UPPER';
    const { href } = new URL(upper);
    expect(href).not.toBe(upper);
    const redactUpper = createAddressRedactor(upper);
    expect(redactUpper(`request to ${upper} failed`)).toBe('request to [address] failed');
    expect(redactUpper(`request to ${href} failed`)).toBe('request to [address] failed');
  });

  test('the host, and the key on its own, in any letter case', () => {
    expect(redact('getaddrinfo ENOTFOUND mainnet.node-provider.test')).toBe(
      'getaddrinfo ENOTFOUND [host]',
    );
    expect(redact('cannot reach Mainnet.Node-Provider.TEST')).toBe('cannot reach [host]');
    expect(redact(`invalid key ${KEY}`)).toBe('invalid key [removed]');
    expect(redact(`invalid key ${KEY.toUpperCase()}`)).toBe('invalid key [removed]');
  });

  test('a label of the host that is long enough to be a key', () => {
    expect(redact('no endpoint named node-provider here')).toBe('no endpoint named [removed] here');
    // 'mainnet' and 'test' are too short to be one.
    expect(redact('mainnet test')).toBe('mainnet test');
  });

  test('text with none of it in is passed on as it is', () => {
    const plain = 'Minimum context slot has not been reached';
    expect(redact(plain)).toBe(plain);
    expect(redact('')).toBe('');
  });
});

describe('a key elsewhere in the address', () => {
  test.each([
    [
      'in the path',
      'https://node.test/v2/PATH.SECRET~KEY',
      'nothing at /v2/PATH.SECRET~KEY',
      'nothing at /v2/[removed]',
    ],
    [
      'after a semicolon in the path',
      'https://node.test/rpc;PARAM.SECRET~1',
      'bad PARAM.SECRET~1',
      'bad [removed]',
    ],
    [
      'as the password',
      'https://user:PASSWORD-SECRET@node.test/',
      'user:PASSWORD-SECRET@node.test refused',
      'user:[removed]@[host] refused',
    ],
    [
      'as the user name',
      'https://US.ER*NA+ME@node.test/',
      'no user US.ER*NA+ME',
      'no user [removed]',
    ],
    [
      'in the fragment',
      'https://node.test/#FRAG.MENT~SECRET',
      'saw FRAG.MENT~SECRET',
      'saw [removed]',
    ],
    [
      'in the host name',
      'https://secretlabel-abc123.node.test/',
      'no endpoint secretlabel-abc123',
      'no endpoint [removed]',
    ],
    [
      'in a query value that holds an equals sign',
      'https://node.test/?token=abcdefg=hijklmn',
      'bad abcdefg=hijklmn',
      'bad [removed]',
    ],
    [
      'written with percent signs',
      'https://node.test/?token=QUERY%2FSECRET',
      'bad QUERY%2FSECRET',
      'bad [removed]',
    ],
    [
      'written with percent signs, read decoded',
      'https://node.test/?token=QUERY%2FSECRET',
      'bad QUERY/SECRET',
      'bad [removed]',
    ],
    [
      'written with percent signs, read in lower case',
      'https://node.test/?token=QUERY%2FSECRET',
      'bad query%2fsecret',
      'bad [removed]',
    ],
  ])('%s', (_name, address, text, cleaned) => {
    expect(createAddressRedactor(address)(text)).toBe(cleaned);
  });

  test(`a part is taken out from ${MIN_KEY_CHARS} characters, and left when shorter`, () => {
    const redact = createAddressRedactor('https://node.test/seven77/eight888?short=1234567');
    expect(redact('seven77 eight888 1234567 short')).toBe('seven77 [removed] 1234567 short');
  });
});

describe('a key that is only a piece of a part', () => {
  test.each([
    [
      'after a name in the path',
      'https://node.test/rpc;key=MATRIXSECRET99',
      'bad MATRIXSECRET99',
      'bad [removed]',
    ],
    [
      'after an equals sign in the path',
      'https://node.test/v1/key=PATHEQSECRET99',
      'bad PATHEQSECRET99',
      'bad [removed]',
    ],
    [
      'before a file ending',
      'https://node.test/v1/PATHSECRET99.json',
      'bad PATHSECRET99',
      'bad [removed]',
    ],
    [
      'with dashes in it, after an equals sign in the path',
      'https://node.test/v1/key=0a1b-2c3d-4e5f',
      'bad 0a1b-2c3d-4e5f',
      'bad [removed]',
    ],
    [
      'behind a word and a dash',
      'https://node.test/v1/key-DASHSECRETKEY',
      'bad DASHSECRETKEY',
      'bad [removed]',
    ],
    [
      'in a query split with semicolons',
      'https://node.test/?a=1;token=SEMIQUERYSECRET',
      'bad token=SEMIQUERYSECRET',
      'bad token=[removed]',
    ],
    [
      'behind a colon in a query value',
      'https://node.test/?auth=user:COLONQUERYSECRET',
      'bad COLONQUERYSECRET',
      'bad [removed]',
    ],
    [
      'behind an encoded space',
      'https://node.test/?token=Bearer%20SPACESECRET99',
      'bad SPACESECRET99',
      'bad [removed]',
    ],
    [
      'behind a plus sign',
      'https://node.test/?token=Bearer+PLUSQUERYSECRET',
      'bad Bearer PLUSQUERYSECRET',
      'bad Bearer [removed]',
    ],
    [
      'after a name in the fragment',
      'https://node.test/#a=1&key=FRAGAMPSECRET9',
      'bad FRAGAMPSECRET9',
      'bad [removed]',
    ],
    [
      'in an address that does not parse',
      'not an address?api-key=SECRET-KEY',
      'bad SECRET-KEY',
      'bad [removed]',
    ],
  ])('%s', (_name, address, text, cleaned) => {
    expect(createAddressRedactor(address)(text)).toBe(cleaned);
  });
});

describe('the query', () => {
  test.each([
    [
      'each of two values',
      'https://node.test/?first=AB%2FCDEFGH&second=IJ%2FKLMNOP',
      'bad AB%2FCDEFGH and IJ%2FKLMNOP',
      'bad [removed] and [removed]',
    ],
    [
      'a value with no name',
      'https://node.test/?NONAME%2FSECRET',
      'bad NONAME%2FSECRET',
      'bad [removed]',
    ],
    ['a name', 'https://node.test/?SECRET%2FASNAME=1', 'bad SECRET%2FASNAME', 'bad [removed]'],
    [
      'a value outside ASCII',
      'https://node.test/?key=SECRET\u0130KEY',
      'bad SECRET\u0130KEY',
      'bad [removed]',
    ],
  ])('%s', (_name, address, text, cleaned) => {
    expect(createAddressRedactor(address)(text)).toBe(cleaned);
  });
});

describe('how a part is looked for', () => {
  test('every time it occurs', () => {
    const redact = createAddressRedactor('https://node.test/?token=SECRET-TOKEN');
    expect(redact('SECRET-TOKEN, then secret-token, then SECRET-TOKEN')).toBe(
      '[removed], then [removed], then [removed]',
    );
  });

  test('letter for letter, whatever signs it holds', () => {
    const redact = createAddressRedactor('https://user:a.b*c+d$e(f)g@node.test/');
    expect(redact('password a.b*c+d$e(f)g')).toBe('password [removed]');
    // A dot stands for a dot and not for any character.
    expect(redact('password aXb*c+d$e(f)g')).toBe('password aXb*c+d$e(f)g');
    // And a number in braces is not a count.
    const braces = createAddressRedactor('https://user:ab{2}cdefgh@node.test/');
    expect(braces('password ab{2}cdefgh, not abbcdefgh')).toBe('password [removed], not abbcdefgh');
    const odd = 'not [an] address? {with} ^every| \\ sign';
    expect(createAddressRedactor(odd)(`Failed to parse URL from ${odd}`)).toBe(
      'Failed to parse URL from [address]',
    );
  });

  test('an address too long for a pattern is still looked for, as written', () => {
    const address = `https://node.test/?token=${'k'.repeat(5000)}`;
    const redact = createAddressRedactor(address);
    expect(redact(`request to ${address} failed`)).toBe('request to [address] failed');
    expect(redact(`bad ${'k'.repeat(5000)}`)).toBe('bad [removed]');
    expect(redact(`once ${'k'.repeat(5000)} and again ${'k'.repeat(5000)}`)).toBe(
      'once [removed] and again [removed]',
    );
    const huge = createAddressRedactor(`https://node.test/?token=${'k'.repeat(40_000)}`);
    expect(huge('ENOTFOUND node.test')).toBe('ENOTFOUND [host]');
  });

  test('the case of its letters is passed over up to the longest pattern, and not beyond', () => {
    const long = 'Ab'.repeat(150);
    const any = createAddressRedactor(`https://node.test/?token=${long}`);
    expect(any(`bad ${long.toUpperCase()}`)).toBe('bad [removed]');
    const longest = 'Ab'.repeat(MAX_PATTERN_CHARS / 2);
    const within = createAddressRedactor(`https://node.test/?token=${longest}`);
    expect(within(`bad ${longest.toUpperCase()}`)).toBe('bad [removed]');
    const beyond = createAddressRedactor(`https://node.test/?token=${longest}c`);
    expect(beyond(`bad ${longest.toUpperCase()}C`)).toBe(`bad ${longest.toUpperCase()}C`);
    expect(beyond(`bad ${longest}c`)).toBe('bad [removed]');
  });

  test('a piece that holds a stand-in character is still found', () => {
    const redact = createAddressRedactor('https://node.test/?key=ABCDEFG\uE000HIJKLMN');
    expect(redact('bad ABCDEFG\uE000HIJKLMN')).toBe('bad [removed]');
  });

  test('a stand-in that was already in the text does not come out as a label', () => {
    const redact = createAddressRedactor('https://node.test/?token=SECRET-TOKEN');
    expect(redact('\uE000 \uE001 \uE002 SECRET\uE002-TOKEN')).toBe('? ? ? SECRET?-TOKEN');
  });

  test('an address handed over as an object is not ignored', () => {
    const address = new URL('https://node.test/v0/URLOBJECTSECRET') as unknown as string;
    expect(createAddressRedactor(address)('bad URLOBJECTSECRET at node.test')).toBe(
      'bad [removed] at [host]',
    );
  });
});

describe('hosts of other shapes', () => {
  test.each([
    ['a port', 'http://node.test:8899/', 'cannot reach node.test:8899', 'cannot reach [host]'],
    [
      'a port, reported without it',
      'http://node.test:8899/',
      'cannot find node.test',
      'cannot find [host]',
    ],
    [
      'a closing dot, reported without it',
      'https://node.test./',
      'ENOTFOUND node.test',
      'ENOTFOUND [host]',
    ],
    [
      'two closing dots, reported without them',
      'https://node.test../',
      'ENOTFOUND node.test',
      'ENOTFOUND [host]',
    ],
    [
      'a label outside ASCII on its own',
      'https://bücher-geheim.example/',
      'no endpoint bücher-geheim',
      'no endpoint [removed]',
    ],
    [
      'a name outside ASCII and a port, reported as it is sent without the port',
      'https://bücher-geheim.example:8443/',
      `cannot reach ${new URL('https://bücher-geheim.example/').hostname}`,
      'cannot reach [host]',
    ],
    [
      'IPv6, reported without its brackets',
      'http://[2001:db8::dead:beef]:8899/',
      'ECONNREFUSED 2001:db8::dead:beef:8899',
      'ECONNREFUSED [host]:8899',
    ],
    [
      'a name outside ASCII, reported as it reads',
      'https://bücher-geheim.example/',
      'cannot reach bücher-geheim.example',
      'cannot reach [host]',
    ],
    [
      'a name outside ASCII, reported as it is sent',
      'https://bücher-geheim.example/',
      `cannot reach ${new URL('https://bücher-geheim.example/').hostname}`,
      'cannot reach [host]',
    ],
  ])('%s', (_name, address, text, cleaned) => {
    expect(createAddressRedactor(address)(text)).toBe(cleaned);
  });
});

describe('parts that overlap', () => {
  test('a host name inside a key does not break the key up', () => {
    const redact = createAddressRedactor('http://rpc:8899/v1/abcrpcdefgh12345');
    expect(redact('no such key abcrpcdefgh12345 on rpc')).toBe('no such key [removed] on [host]');
    const withPassword = createAddressRedactor('http://admin:nodepassword99@node/');
    expect(withPassword('admin:nodepassword99 at node')).toBe('admin:[removed] at [host]');
  });

  test('of two parts where one starts with the other, the longer is taken whole', () => {
    const redact = createAddressRedactor('https://node.test/SECRETKEY1/SECRETKEY1-AND-MORE');
    expect(redact('saw SECRETKEY1-AND-MORE then SECRETKEY1')).toBe('saw [removed] then [removed]');
  });

  test('what has been put in is never itself taken for part of the address', () => {
    expect(createAddressRedactor('http://host:8899/')('cannot reach host:8899')).toBe(
      'cannot reach [host]',
    );
    expect(createAddressRedactor('http://the/')('request to http://the/ failed at the')).toBe(
      'request to [address] failed at [host]',
    );
    expect(createAddressRedactor('http://address/removed-part')('address removed-part')).toBe(
      '[host] [removed]',
    );
  });
});

describe('an address that is not one', () => {
  test('is looked for whole', () => {
    const redact = createAddressRedactor('not an address?api-key=SECRET-KEY');
    expect(redact('Failed to parse URL from not an address?api-key=SECRET-KEY')).toBe(
      'Failed to parse URL from [address]',
    );
    expect(redact('plain text stays')).toBe('plain text stays');
  });

  test('a scheme with nothing after it that names a host still gives a working function', () => {
    // This parses, with 'localhost:' as its scheme and no host at all.
    const redact = createAddressRedactor('localhost:8899/long-path-part');
    expect(redact('cannot reach localhost:8899/long-path-part')).toBe('cannot reach [address]');
    expect(redact('plain text stays')).toBe('plain text stays');
    expect(redact('saw long-path-part')).toBe('saw [removed]');
  });

  test('nothing at all leaves the text alone', () => {
    expect(createAddressRedactor('')('nothing to call')).toBe('nothing to call');
    expect(createAddressRedactor(undefined as unknown as string)('unset')).toBe('unset');
  });

  test('a broken percent sequence does not stop it being made', () => {
    const redact = createAddressRedactor('https://node.test/?token=BROKEN%ZZ-SECRET');
    expect(redact('bad BROKEN%ZZ-SECRET')).toBe('bad [removed]');
  });
});

describe('a key with other things around it in its part', () => {
  test.each([
    [
      'dots in it, after a name in the path',
      'https://node.test/v1/key=abcdefg.hijklmn.opqrstu',
      'bad abcdefg.hijklmn.opqrstu',
      'bad [removed]',
    ],
    [
      'dashes in it, behind a word and a dash',
      'https://node.test/token-0a1b2c3d-1111-2222-3333-444455556666',
      'bad 0a1b2c3d-1111-2222-3333-444455556666',
      'bad [removed]',
    ],
    [
      'dashes in it, behind a word and an underscore',
      'https://node.test/key_0a1b-2c3d-4e5f',
      'bad 0a1b-2c3d-4e5f',
      'bad [removed]',
    ],
    [
      'dashes in it, right behind a percent sequence that does not decode',
      'https://node.test/v1/word%FF0a1b-2c3d-4e5f',
      'bad 0a1b-2c3d-4e5f',
      'bad [removed]',
    ],
    [
      'letters and digits, between two words',
      'https://node.test/eu-ALNUMSECRET99-mainnet',
      'bad ALNUMSECRET99',
      'bad [removed]',
    ],
    [
      'equals signs in it, after another pair in the query',
      'https://node.test/?a=1&token=abcd=efgh==',
      'bad abcd=efgh==',
      'bad [removed]',
    ],
    [
      'dots in it, behind an encoded space in an address that does not parse',
      'not an address?token=Bearer%20abcdefg.hijklmn',
      'bad abcdefg.hijklmn',
      'bad [removed]',
    ],
    [
      'dividing signs in it, as a parameter of the path',
      'https://node.test/rpc;=Jgo:4NTS6Zp=vbRDc',
      'bad =Jgo:4NTS6Zp=vbRDc',
      'bad [removed]',
    ],
    [
      'dividing signs in it, in front of a parameter of the path',
      'https://node.test/ab=cd:ef12345;v=1',
      'bad ab=cd:ef12345',
      'bad [removed]',
    ],
    [
      'letters and digits, between two words and underscores',
      'https://node.test/eu_ALNUMSECRET99_mainnet',
      'bad ALNUMSECRET99',
      'bad [removed]',
    ],
    [
      'dots in it, behind a semicolon in the query',
      'https://node.test/?a=1;abcdefg.hijklmn',
      'bad abcdefg.hijklmn',
      'bad [removed]',
    ],
    [
      'dashes in it, behind two words',
      'https://node.test/my_key-0a1b-2c3d-4e5f',
      'bad 0a1b-2c3d-4e5f',
      'bad [removed]',
    ],
    [
      'dashes in it, before a file ending',
      'https://node.test/v1/0a1b-2c3d-4e5f.json',
      'bad 0a1b-2c3d-4e5f',
      'bad [removed]',
    ],
    [
      'dashes in it, before a dash and a word',
      'https://node.test/v1/0a1b-2c3d-4e5f-mainnet',
      'bad 0a1b-2c3d-4e5f',
      'bad [removed]',
    ],
    [
      'a space in it as written, and a sign left encoded',
      'https://node.test/v1/SEC%23RET KEY99',
      'bad SEC%23RET KEY99',
      'bad [removed]',
    ],
    [
      'dots in it, behind a word and a space',
      'https://node.test/?token=Bearer%20abcdefg.hijklmn',
      'bad abcdefg.hijklmn',
      'bad [removed]',
    ],
    [
      'underscores in it, before a file ending',
      'https://node.test/v1/under_score_key1.json',
      'bad under_score_key1',
      'bad [removed]',
    ],
    [
      'letters and digits, before a dash and a word',
      'https://node.test/v1/ALNUMSECRET99-mainnet',
      'bad ALNUMSECRET99',
      'bad [removed]',
    ],
    [
      'letters and digits, before an underscore and a word',
      'https://node.test/v1/ALNUMSECRET99_mainnet',
      'bad ALNUMSECRET99',
      'bad [removed]',
    ],
    [
      'base64, as written and decoded',
      'https://node.test/v1/key=aGVsbG8%2Bd29ybGQ%3D',
      'bad aGVsbG8%2Bd29ybGQ%3D or aGVsbG8+d29ybGQ=',
      'bad [removed] or [removed]',
    ],
    [
      'letters outside ASCII, after a name in the path',
      'https://node.test/v1/key=секретныйключ',
      'bad секретныйключ',
      'bad [removed]',
    ],
    [
      'a percent sequence that does not decode right in front of it',
      'https://node.test/v1/word%FFKq7mZx2pLw9d',
      'bad Kq7mZx2pLw9d',
      'bad [removed]',
    ],
    [
      'a percent sign that does not decode elsewhere in the query',
      'https://node.test/?pct=100%&token=Bearer%20SPACESECRET99',
      'bad SPACESECRET99',
      'bad [removed]',
    ],
    [
      'a percent sign that does not decode elsewhere, and an encoded colon in front',
      'https://node.test/?auth=user%3ACOLONSECRET99&r=5%',
      'bad COLONSECRET99',
      'bad [removed]',
    ],
    [
      'a password written with a sign Node encodes',
      'https://user:p%40ss|word9@node.test/',
      'as written p%40ss|word9, as Node writes p%40ss%7Cword9, decoded p@ss|word9',
      'as written [removed], as Node writes [removed], decoded [removed]',
    ],
  ])('%s', (_name, address, text, cleaned) => {
    expect(createAddressRedactor(address)(text)).toBe(cleaned);
  });

  test('the words at an end are dropped from a run of up to 128 characters, and not from a longer one', () => {
    const key = `${'0a1b2c3d-'.repeat(13)}0a1b2`;
    expect(`token-${key}`).toHaveLength(128);
    const short = createAddressRedactor(`https://node.test/token-${key}`);
    expect(short(`bad ${key}`)).toBe('bad [removed]');
    const long = createAddressRedactor(`https://node.test/token-${key}c`);
    expect(long(`bad ${key}c`)).not.toBe('bad [removed]');
  });
});

describe('a rule that reads a name in front of a value', () => {
  const hideToken = (text: string): string => text.replace(/(token=)[^&\s]+/g, '$1HIDDEN');

  test('runs once the address whole is out, so the address is still found whole', () => {
    const address = 'https://node.test/?token=SECRET-TOKEN';
    const redact = createAddressRedactor(address, hideToken);
    expect(redact(`request to ${address} failed`)).toBe('request to [address] failed');
  });

  test('runs before the pieces go, so a piece that is the name does not hide the name from it', () => {
    const redact = createAddressRedactor('https://node.test/?my-token=0a1b2c3d4e', hideToken);
    expect(redact('see https://other.test/?my-token=ANOTHER-ONE')).toBe(
      'see https://other.test/?[removed]=HIDDEN',
    );
  });

  test('and a host that occurs inside the value does not cut the value in two', () => {
    const redact = createAddressRedactor('http://rpc:8899/', hideToken);
    expect(redact('see https://other.test/?token=abc-rpc-OTHERSECRETTAIL')).toBe(
      'see https://other.test/?token=HIDDEN',
    );
  });
});

describe('a host and its labels', () => {
  test('a label is found as Node writes it when the address has it in letters outside ASCII', () => {
    const address = 'https://bücher-geheim.example/';
    const label = new URL(address).hostname.split('.')[0];
    expect(label).toMatch(/^xn--/);
    expect(createAddressRedactor(address)(`no endpoint ${label}`)).toBe('no endpoint [removed]');
  });

  test('a host long enough to be a key is still called the host', () => {
    const redact = createAddressRedactor('http://localhost:8899/');
    expect(redact('ECONNREFUSED localhost')).toBe('ECONNREFUSED [host]');
  });
});

describe('a part that Node writes another way than the address does', () => {
  test.each([
    [
      'the user name',
      'https://user|name99@node.test/',
      'no user user%7Cname99',
      'no user [removed]',
    ],
    [
      'a piece of the path',
      'https://node.test/v1/SECRET KEY99',
      'bad SECRET%20KEY99',
      'bad [removed]',
    ],
    [
      'a value in the query',
      'https://node.test/?token=SECRET KEY99',
      'bad SECRET%20KEY99',
      'bad [removed]',
    ],
    [
      'a name in the query',
      'https://node.test/?SECRET NAME9=1',
      'bad SECRET%20NAME9',
      'bad [removed]',
    ],
    [
      'a query with no name',
      'https://node.test/?NONAME SECRET',
      'bad NONAME%20SECRET',
      'bad [removed]',
    ],
    ['the fragment', 'https://node.test/#FRAG MENT99', 'saw FRAG%20MENT99', 'saw [removed]'],
  ])('%s', (_name, address, text, cleaned) => {
    expect(createAddressRedactor(address)(text)).toBe(cleaned);
  });

  test('the address whole is found decoded as well', () => {
    const redact = createAddressRedactor('https://node.test/?token=SECRET%2FKEY');
    expect(redact('request to https://node.test/?token=SECRET/KEY failed')).toBe(
      'request to [address] failed',
    );
  });

  test('a label of the host is found in its own letters when the address has it as Node writes it', () => {
    const { hostname } = new URL('https://bücher-geheim.example/');
    const redact = createAddressRedactor(`https://${hostname}/`);
    expect(redact('no endpoint bücher-geheim')).toBe('no endpoint [removed]');
  });

  test('a part is decoded on its own when another part of the address does not decode', () => {
    const redact = createAddressRedactor('https://node.test/?r=5%&token=Bearer%20abcdefg.hijklmn');
    expect(redact('bad abcdefg.hijklmn')).toBe('bad [removed]');
  });
});
