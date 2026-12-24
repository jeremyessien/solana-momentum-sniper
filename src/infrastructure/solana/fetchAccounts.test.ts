import { describe, expect, test } from 'vitest';
import { createFetchAccounts, MAX_ACCOUNTS_PER_CALL } from './fetchAccounts.js';

const ADDRESS = '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf';

describe('createFetchAccounts', () => {
  test(`refuses more than ${MAX_ACCOUNTS_PER_CALL} accounts in one call`, async () => {
    const fetchAccounts = createFetchAccounts('http://127.0.0.1:9/');

    await expect(
      fetchAccounts(Array.from({ length: MAX_ACCOUNTS_PER_CALL + 1 }, () => ADDRESS)),
    ).rejects.toThrow(`at most ${MAX_ACCOUNTS_PER_CALL} accounts per call, got 101`);
  });
});
