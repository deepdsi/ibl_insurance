import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findOneAndUpdate } = vi.hoisted(() => ({
  findOneAndUpdate: vi.fn(),
}));

vi.mock('../models/Claim', () => ({
  default: { findOneAndUpdate },
}));

import { applyReviewDecision } from '../services/claimReview';

describe('applyReviewDecision', () => {
  beforeEach(() => {
    findOneAndUpdate.mockReset();
  });

  it('uses the pending status as an atomic compare-and-set precondition', async () => {
    const updatedClaim = { _id: 'claim-1', status: 'Approved' };
    const exec = vi.fn().mockResolvedValue(updatedClaim);
    findOneAndUpdate.mockReturnValue({ exec });

    await expect(applyReviewDecision({
      claimId: 'claim-1',
      reviewerId: 'reviewer-1',
      status: 'Approved',
      reviewerNotes: 'Covered by policy',
    })).resolves.toBe(updatedClaim);

    expect(findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: 'claim-1',
        status: { $in: ['Submitted', 'Under Review'] },
      },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'Approved' }),
        $push: {
          auditTrail: expect.objectContaining({
            changedBy: 'reviewer-1',
            action: 'Status changed to Approved',
          }),
        },
      }),
      { new: true, runValidators: true },
    );
  });

  it('allows only one of two concurrent review decisions to win', async () => {
    let currentStatus = 'Submitted';
    const auditTrail: string[] = [];

    findOneAndUpdate.mockImplementation((_filter, update) => ({
      exec: async () => {
        // Yield so both requests are in flight before the atomic predicate is checked.
        await Promise.resolve();
        if (!['Submitted', 'Under Review'].includes(currentStatus)) return null;

        currentStatus = update.$set.status;
        auditTrail.push(update.$push.auditTrail.action);
        return { _id: 'claim-1', status: currentStatus };
      },
    }));

    const results = await Promise.all([
      applyReviewDecision({
        claimId: 'claim-1',
        reviewerId: 'reviewer-1',
        status: 'Approved',
      }),
      applyReviewDecision({
        claimId: 'claim-1',
        reviewerId: 'reviewer-2',
        status: 'Rejected',
        rejectionReason: 'Not covered',
      }),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter((result) => result === null)).toHaveLength(1);
    expect(auditTrail).toHaveLength(1);
  });
});

