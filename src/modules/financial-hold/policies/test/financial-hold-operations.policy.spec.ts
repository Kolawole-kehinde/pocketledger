import { describe, expect, it } from 'vitest';
import {
  calculateHoldRemainingAmount,
  calculateHoldStatusAfterCapture,
  calculateHoldStatusAfterExpire,
  calculateHoldStatusAfterRelease,
  calculateHoldTerminalReason,
  validateCaptureHoldPolicy,
  validateExpireHoldPolicy,
  validateReleaseHoldPolicy,
} from '../financial-hold.policy.js';
import type {
  CaptureHoldPolicyInput,
  ExpireHoldPolicyInput,
  FinancialHoldSnapshot,
  HoldActor,
  HoldEligibleAccount,
  ReleaseHoldPolicyInput,
} from '../../types/financial-hold.types.js';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-06-01T12:00:00.000Z');
const PAST = new Date('2026-06-01T11:00:00.000Z');
const FUTURE = new Date('2026-06-01T13:00:00.000Z');

const account = (
  overrides: Partial<HoldEligibleAccount> = {},
): HoldEligibleAccount => ({
  id: USER_ID,
  ownerType: 'CUSTOMER',
  accountPurpose: 'SPENDABLE_WALLET',
  status: 'ACTIVE',
  currency: 'NGN',
  ...overrides,
});

const hold = (
  overrides: Partial<FinancialHoldSnapshot> = {},
): FinancialHoldSnapshot => ({
  id: 'hold-1',
  ledgerAccountId: USER_ID,
  currency: 'NGN',
  amount: 1_000n,
  capturedAmount: 0n,
  releasedAmount: 0n,
  status: 'ACTIVE',
  expiresAt: null,
  ...overrides,
});

const projection = (
  overrides: Partial<CaptureHoldPolicyInput['projection']> = {},
) => ({
  ledgerAccountId: USER_ID,
  postedBalance: 1_000n,
  heldAmount: 1_000n,
  ...overrides,
});

const actor: HoldActor = { type: 'SYSTEM', id: null };

const captureInput = (
  overrides: Partial<CaptureHoldPolicyInput> = {},
): CaptureHoldPolicyInput => ({
  hold: hold(),
  account: account(),
  projection: projection(),
  destinationAccount: account({
    id: 'destination-1',
    ownerType: 'SYSTEM',
    accountPurpose: 'SYSTEM_REVENUE',
    normalBalance: 'CREDIT',
    allowNegativeBalance: true,
  }),
  captureAmount: 400n,
  actor,
  now: NOW,
  ...overrides,
});

const releaseInput = (
  overrides: Partial<ReleaseHoldPolicyInput> = {},
): ReleaseHoldPolicyInput => ({
  hold: hold(),
  account: account(),
  projection: projection(),
  releaseAmount: 400n,
  actor,
  now: NOW,
  ...overrides,
});

const expireInput = (
  overrides: Partial<ExpireHoldPolicyInput> = {},
): ExpireHoldPolicyInput => ({
  hold: hold({ expiresAt: PAST }),
  account: account(),
  projection: projection(),
  actor,
  now: NOW,
  ...overrides,
});

describe('capture hold policy', () => {
  it('accepts a full capture of an active hold', () => {
    expect(() =>
      validateCaptureHoldPolicy(captureInput({ captureAmount: 1_000n })),
    ).not.toThrow();
  });

  it('accepts a partial capture of an active hold', () => {
    expect(() =>
      validateCaptureHoldPolicy(captureInput({ captureAmount: 250n })),
    ).not.toThrow();
  });

  it('rejects zero and negative capture amounts', () => {
    expect(() =>
      validateCaptureHoldPolicy(captureInput({ captureAmount: 0n })),
    ).toThrow('Capture amount must be greater than zero.');
    expect(() =>
      validateCaptureHoldPolicy(captureInput({ captureAmount: -1n })),
    ).toThrow('Capture amount must be greater than zero.');
  });

  it('rejects a capture that exceeds the remaining reservation', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({
          hold: hold({ capturedAmount: 750n }),
          projection: projection({ heldAmount: 250n }),
          captureAmount: 300n,
        }),
      ),
    ).toThrow('Capture amount exceeds the remaining hold amount.');
  });

  it('rejects capture of an expired hold', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({ hold: hold({ expiresAt: PAST }) }),
      ),
    ).toThrow('Expired holds cannot be captured.');
  });

  it('rejects capture at the exact expiry instant', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({ hold: hold({ expiresAt: NOW }) }),
      ),
    ).toThrow('Expired holds cannot be captured.');
  });

  it('rejects capture of a released hold', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({
          hold: hold({
            status: 'RELEASED',
            releasedAmount: 1_000n,
          }),
        }),
      ),
    ).toThrow('Only active holds can be captured.');
  });

  it('rejects capture of a fully captured hold', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({
          hold: hold({
            status: 'SETTLED',
            capturedAmount: 1_000n,
          }),
        }),
      ),
    ).toThrow('Only active holds can be captured.');
  });

  it('rejects capture when the hold account is frozen or malformed', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({ account: account({ status: 'FROZEN' }) }),
      ),
    ).toThrow('Account must be active to place or capture a financial hold.');

    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({
          account: account({ accountPurpose: 'LOCKED_SAVINGS' }),
        }),
      ),
    ).toThrow(
      'Financial holds are only permitted on customer spendable wallet accounts.',
    );
  });

  it('rejects a destination in a different currency or inactive destination', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({
          destinationAccount: account({
            id: 'destination-1',
            ownerType: 'SYSTEM',
            accountPurpose: 'SYSTEM_REVENUE',
            currency: 'USD',
            normalBalance: 'CREDIT',
            allowNegativeBalance: true,
          }),
        }),
      ),
    ).toThrow('Destination account currency must match the hold currency.');

    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({
          destinationAccount: account({
            id: 'destination-1',
            ownerType: 'SYSTEM',
            accountPurpose: 'SYSTEM_REVENUE',
            status: 'CLOSED',
            normalBalance: 'CREDIT',
            allowNegativeBalance: true,
          }),
        }),
      ),
    ).toThrow('Destination account must be active.');
  });

  it('rejects a destination equal to the held account', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({ destinationAccount: account() }),
      ),
    ).toThrow('Capture destination must differ from the held ledger account.');
  });

  it('rejects a capture destination that is not a system clearing, revenue or cash account', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({
          destinationAccount: account({
            id: 'destination-1',
            ownerType: 'CUSTOMER',
            accountPurpose: 'SPENDABLE_WALLET',
          }),
        }),
      ),
    ).toThrow(
      'Capture destination must be a system clearing, revenue or cash account.',
    );

    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({
          destinationAccount: account({
            id: 'destination-1',
            ownerType: 'SYSTEM',
            accountPurpose: 'SPENDABLE_WALLET',
          }),
        }),
      ),
    ).toThrow(
      'Capture destination must be a system clearing, revenue or cash account.',
    );
  });

  it('accepts a system clearing destination', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({
          destinationAccount: account({
            id: 'destination-1',
            ownerType: 'SYSTEM',
            accountPurpose: 'SYSTEM_CLEARING',
            normalBalance: 'CREDIT',
            allowNegativeBalance: true,
          }),
        }),
      ),
    ).not.toThrow();
  });

  it('rejects a projection that does not contain the captured reservation', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({ projection: projection({ heldAmount: 100n }) }),
      ),
    ).toThrow(
      'Balance projection does not contain sufficient held funds for capture.',
    );
  });

  it('rejects an invalid actor', () => {
    expect(() =>
      validateCaptureHoldPolicy(
        captureInput({ actor: { type: 'USER', id: null } }),
      ),
    ).toThrow('USER actors must have a user ID.');
  });

  it('derives ACTIVE after a partial capture and SETTLED after a full capture', () => {
    expect(calculateHoldStatusAfterCapture(hold(), 400n)).toBe('ACTIVE');
    expect(calculateHoldStatusAfterCapture(hold(), 1_000n)).toBe('SETTLED');
  });

  it('derives SETTLED when the final capture follows a partial release', () => {
    const partiallyReleased = hold({ releasedAmount: 300n, capturedAmount: 0n, amount: 1_000n });
    // Remaining is 700; capturing 700 completes hold => SETTLED (mixed history)
    expect(calculateHoldStatusAfterCapture(partiallyReleased, 700n)).toBe(
      'SETTLED',
    );
  });

  it('derives SETTLED on the final capture after earlier partial captures', () => {
    const partiallyCaptured = hold({ capturedAmount: 400n });
    expect(calculateHoldStatusAfterCapture(partiallyCaptured, 600n)).toBe(
      'SETTLED',
    );
  });
});

describe('release hold policy', () => {
  it('accepts a full release of an active hold', () => {
    expect(() =>
      validateReleaseHoldPolicy(releaseInput({ releaseAmount: 1_000n })),
    ).not.toThrow();
  });

  it('accepts a partial release of an active hold', () => {
    expect(() =>
      validateReleaseHoldPolicy(releaseInput({ releaseAmount: 250n })),
    ).not.toThrow();
  });

  it('rejects zero and negative release amounts', () => {
    expect(() =>
      validateReleaseHoldPolicy(releaseInput({ releaseAmount: 0n })),
    ).toThrow('Release amount must be greater than zero.');
    expect(() =>
      validateReleaseHoldPolicy(releaseInput({ releaseAmount: -100n })),
    ).toThrow('Release amount must be greater than zero.');
  });

  it('rejects a release that exceeds the remaining reservation', () => {
    expect(() =>
      validateReleaseHoldPolicy(
        releaseInput({
          hold: hold({ capturedAmount: 800n }),
          projection: projection({ heldAmount: 200n }),
          releaseAmount: 300n,
        }),
      ),
    ).toThrow('Release amount exceeds the remaining hold amount.');
  });

  it('rejects a release when the projection lacks reserved funds', () => {
    expect(() =>
      validateReleaseHoldPolicy(
        releaseInput({ projection: projection({ heldAmount: 50n }) }),
      ),
    ).toThrow(
      'Balance projection does not contain sufficient held funds for release.',
    );
  });

  it('rejects release of a fully captured hold', () => {
    expect(() =>
      validateReleaseHoldPolicy(
        releaseInput({
          hold: hold({ status: 'SETTLED', capturedAmount: 1_000n }),
        }),
      ),
    ).toThrow('Only active holds can be released.');
  });

  it('rejects release of an already released hold', () => {
    expect(() =>
      validateReleaseHoldPolicy(
        releaseInput({
          hold: hold({ status: 'RELEASED', releasedAmount: 1_000n }),
        }),
      ),
    ).toThrow('Only active holds can be released.');
  });

  it('rejects release of an expired but still ACTIVE hold', () => {
    expect(() =>
      validateReleaseHoldPolicy(
        releaseInput({ hold: hold({ expiresAt: PAST }) }),
      ),
    ).toThrow('Expired holds cannot be released; they must be expired.');
  });

  it('allows release while the account is frozen', () => {
    expect(() =>
      validateReleaseHoldPolicy(
        releaseInput({ account: account({ status: 'FROZEN' }) }),
      ),
    ).not.toThrow();
  });

  it('derives ACTIVE for a partial release and RELEASED for a full release', () => {
    expect(calculateHoldStatusAfterRelease(hold(), 400n)).toBe('ACTIVE');
    expect(calculateHoldStatusAfterRelease(hold(), 1_000n)).toBe('RELEASED');
  });

  it('derives SETTLED when releasing the remaining amount after a capture', () => {
    const partiallyCaptured = hold({ capturedAmount: 400n });
    expect(calculateHoldStatusAfterRelease(partiallyCaptured, 600n)).toBe(
      'SETTLED',
    );
  });
});

describe('expire hold policy', () => {
  it('accepts an eligible expired hold', () => {
    expect(() => validateExpireHoldPolicy(expireInput())).not.toThrow();
  });

  it('rejects a hold without a configured expiry', () => {
    expect(() =>
      validateExpireHoldPolicy(expireInput({ hold: hold() })),
    ).toThrow('Hold has no expiry time.');
  });

  it('rejects a hold that has not reached its expiry time', () => {
    expect(() =>
      validateExpireHoldPolicy(
        expireInput({ hold: hold({ expiresAt: FUTURE }) }),
      ),
    ).toThrow('Hold has not reached its expiry time.');
  });

  it('accepts a hold at the exact expiry instant', () => {
    expect(() =>
      validateExpireHoldPolicy(expireInput({ hold: hold({ expiresAt: NOW }) })),
    ).not.toThrow();
  });

  it('rejects an already expired hold', () => {
    expect(() =>
      validateExpireHoldPolicy(
        expireInput({
          hold: hold({
            status: 'EXPIRED',
            expiresAt: PAST,
            releasedAmount: 1_000n,
          }),
        }),
      ),
    ).toThrow('Only active holds can expire.');
  });

  it('rejects a fully captured hold', () => {
    expect(() =>
      validateExpireHoldPolicy(
        expireInput({
          hold: hold({
            status: 'SETTLED',
            capturedAmount: 1_000n,
            expiresAt: PAST,
          }),
        }),
      ),
    ).toThrow('Only active holds can expire.');
  });

  it('rejects a fully released hold', () => {
    expect(() =>
      validateExpireHoldPolicy(
        expireInput({
          hold: hold({
            status: 'RELEASED',
            releasedAmount: 1_000n,
            expiresAt: PAST,
          }),
        }),
      ),
    ).toThrow('Only active holds can expire.');
  });

  it('rejects an ACTIVE hold with no remaining reservation', () => {
    expect(() =>
      validateExpireHoldPolicy(
        expireInput({
          hold: hold({
            capturedAmount: 600n,
            releasedAmount: 400n,
            expiresAt: PAST,
          }),
        }),
      ),
    ).toThrow('Expired hold has no remaining amount to release.');
  });

  it('rejects expiry when the projection lacks the remaining reservation', () => {
    expect(() =>
      validateExpireHoldPolicy(
        expireInput({ projection: projection({ heldAmount: 100n }) }),
      ),
    ).toThrow(
      'Balance projection does not contain sufficient held funds for expiry.',
    );
  });

  it('allows expiry while the account is frozen', () => {
    expect(() =>
      validateExpireHoldPolicy(
        expireInput({ account: account({ status: 'FROZEN' }) }),
      ),
    ).not.toThrow();
  });

  it('rejects an invalid actor', () => {
    expect(() =>
      validateExpireHoldPolicy(
        expireInput({ actor: { type: 'ADMIN', id: null } }),
      ),
    ).toThrow('ADMIN actors must have a user ID.');
  });

  it('derives EXPIRED when the hold never captured', () => {
    expect(calculateHoldStatusAfterExpire(hold())).toBe('EXPIRED');
    expect(calculateHoldTerminalReason('EXPIRED')).toBe('EXPIRED');
  });

  it('derives SETTLED when the hold previously captured (Design B)', () => {
    const partiallyCaptured = hold({ capturedAmount: 300n });
    expect(calculateHoldStatusAfterExpire(partiallyCaptured)).toBe('SETTLED');
    expect(calculateHoldTerminalReason('SETTLED')).toBe('SETTLED');
  });

  it('derives SETTLED when expiry follows both captures and releases', () => {
    const mixed = hold({ capturedAmount: 300n, releasedAmount: 200n });
    expect(calculateHoldStatusAfterExpire(mixed)).toBe('SETTLED');
  });
});

describe('hold remaining amount', () => {
  it('subtracts captured and released amounts', () => {
    expect(
      calculateHoldRemainingAmount(
        hold({ capturedAmount: 250n, releasedAmount: 150n }),
      ),
    ).toBe(600n);
  });

  it('rejects an inconsistent amount state', () => {
    expect(() =>
      calculateHoldRemainingAmount(
        hold({ capturedAmount: 800n, releasedAmount: 300n }),
      ),
    ).toThrow('Hold amount state is invalid.');
  });
});
