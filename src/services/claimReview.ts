import Claim, { type ClaimStatus, type IClaim } from '../models/Claim';

const REVIEWABLE_STATUSES: ClaimStatus[] = ['Submitted', 'Under Review'];

export interface ReviewDecision {
  claimId: string;
  reviewerId: string;
  status: Extract<ClaimStatus, 'Approved' | 'Partially Approved' | 'Rejected'>;
  reviewerNotes?: string;
  rejectionReason?: string;
}

/**
 * Applies a review decision only while the claim is still reviewable.
 *
 * Keeping the status precondition and the update in one MongoDB operation is
 * important: two reviewers may submit a decision at the same time, but only
 * the first update can match the pending status.
 */
export async function applyReviewDecision(decision: ReviewDecision): Promise<IClaim | null> {
  const { claimId, reviewerId, status, reviewerNotes, rejectionReason } = decision;

  return Claim.findOneAndUpdate(
    {
      _id: claimId,
      status: { $in: REVIEWABLE_STATUSES },
    },
    {
      $set: {
        status,
        reviewerNotes,
        rejectionReason,
      },
      $push: {
        auditTrail: {
          changedBy: reviewerId,
          action: `Status changed to ${status}`,
          timestamp: new Date(),
          reason: reviewerNotes || rejectionReason,
        },
      },
    },
    {
      new: true,
      runValidators: true,
    },
  ).exec();
}

