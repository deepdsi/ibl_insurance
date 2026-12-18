import { Request, Router } from 'express';
import Claim from '../models/Claim';
import { calculateCoverage } from '../utils/policy';
import { requireAuth, type AuthRequest } from '../middleware/auth';
import { upload } from '../utils/upload';
import { parseLineItemsInput } from '../utils/claimPayload';
import { formatCurrency } from '../utils/currency';
import { applyReviewDecision } from '../services/claimReview';
import {
  claimPayloadSchema,
  objectIdSchema,
  reviewClaimSchema,
  sendValidationError,
} from '../utils/validation';

const router = Router();

router.post('/', requireAuth(['provider']), upload.array('documents', 5), async (req: Request, res) => {
  try {
    const authReq = req as AuthRequest;
    const providerId = authReq.user?.id;
    const parsedLineItems = parseLineItemsInput(req.body.lineItems);
    const parsedBody = claimPayloadSchema.safeParse({ ...req.body, lineItems: parsedLineItems });

    if (!parsedBody.success) {
      return sendValidationError(res, parsedBody.error);
    }

    const { patientName, policyNumber, dateOfBirth, procedureName, procedureCode, dateOfService, lineItems } = parsedBody.data;
    const totalAmount = lineItems.reduce((sum, item) => sum + item.quantity * item.unitCost, 0);
    const coverage = calculateCoverage(totalAmount);

    const claim = await Claim.create({
      providerId,
      patientName,
      policyNumber,
      dateOfBirth,
      procedureName,
      procedureCode,
      dateOfService,
      lineItems,
      totalAmount,
      supportingDocuments: req.files ? (req.files as Express.Multer.File[]).map((file) => file.filename) : [],
      coveredAmount: coverage.coveredAmount,
      patientResponsibility: coverage.patientResponsibility,
      auditTrail: [{ changedBy: providerId, action: 'Submitted claim', reason: 'Initial submission' }],
    });

    res.status(201).json({
      ...claim.toObject(),
      currency: 'INR',
      currencySymbol: '₹',
      formattedTotalAmount: formatCurrency(totalAmount),
      formattedCoveredAmount: formatCurrency(coverage.coveredAmount),
      formattedPatientResponsibility: formatCurrency(coverage.patientResponsibility),
    });
  } catch (error) {
    console.error('Create claim failed:', error);
    res.status(500).json({ message: 'Failed to create claim', error: error instanceof Error ? error.message : 'Unknown error' });
  }
});

router.get('/', requireAuth(['provider', 'reviewer', 'admin']), async (req: Request, res) => {
  const authReq = req as AuthRequest;
  const claims = authReq.user?.role === 'provider'
    ? await Claim.find({ providerId: authReq.user.id }).sort({ createdAt: -1 })
    : await Claim.find().sort({ createdAt: -1 });
  res.json(claims.map((claim) => ({
    ...claim.toObject(),
    currency: 'INR',
    currencySymbol: '₹',
    formattedTotalAmount: formatCurrency(claim.totalAmount),
    formattedCoveredAmount: formatCurrency(claim.coveredAmount),
    formattedPatientResponsibility: formatCurrency(claim.patientResponsibility),
  })));
});

router.get('/:id', requireAuth(['provider', 'reviewer', 'admin']), async (req: Request, res) => {
  try {
    const parsedParams = objectIdSchema.safeParse(req.params.id);
    if (!parsedParams.success) {
      return sendValidationError(res, parsedParams.error);
    }

    const claim = await Claim.findById(req.params.id);
    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    // If provider requests, ensure they own the claim
    const authReq = req as AuthRequest;
    if (authReq.user?.role === 'provider' && claim.providerId.toString() !== authReq.user.id) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    res.json({
      ...claim.toObject(),
      currency: 'INR',
      currencySymbol: '₹',
      formattedTotalAmount: formatCurrency(claim.totalAmount),
      formattedCoveredAmount: formatCurrency(claim.coveredAmount),
      formattedPatientResponsibility: formatCurrency(claim.patientResponsibility),
    });
  } catch (error) {
    console.error('Get claim failed:', error);
    res.status(500).json({ message: 'Failed to get claim', error: error instanceof Error ? error.message : 'Unknown error' });
  }
});

router.put('/:id', requireAuth(['provider']), upload.array('documents', 5), async (req: Request, res) => {
  try {
    const authReq = req as AuthRequest;
    const parsedParams = objectIdSchema.safeParse(req.params.id);
    if (!parsedParams.success) {
      return sendValidationError(res, parsedParams.error);
    }

    const claim = await Claim.findById(req.params.id);

    if (!claim) {
      return res.status(404).json({ message: 'Claim not found' });
    }

    if (claim.providerId.toString() !== authReq.user?.id) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    if (!['Rejected', 'Partially Approved'].includes(claim.status)) {
      return res.status(400).json({ message: 'Claim is not eligible for resubmission' });
    }

    const parsedLineItems = parseLineItemsInput(req.body.lineItems);
    const parsedBody = claimPayloadSchema.safeParse({ ...req.body, lineItems: parsedLineItems });

    if (!parsedBody.success) {
      return sendValidationError(res, parsedBody.error);
    }

    const { patientName, policyNumber, dateOfBirth, procedureName, procedureCode, dateOfService, lineItems } = parsedBody.data;
    const totalAmount = lineItems.reduce((sum, item) => sum + item.quantity * item.unitCost, 0);
    const coverage = calculateCoverage(totalAmount);

    if (patientName) claim.patientName = patientName;
    if (policyNumber) claim.policyNumber = policyNumber;
    if (dateOfBirth) claim.dateOfBirth = dateOfBirth;
    if (procedureName) claim.procedureName = procedureName;
    if (procedureCode) claim.procedureCode = procedureCode;
    if (dateOfService) claim.dateOfService = dateOfService;
    claim.lineItems = lineItems;

    if (req.files && (req.files as Express.Multer.File[]).length) {
      claim.supportingDocuments = [
        ...claim.supportingDocuments,
        ...(req.files as Express.Multer.File[]).map((file) => file.filename),
      ];
    }

    claim.totalAmount = totalAmount;
    claim.coveredAmount = coverage.coveredAmount;
    claim.patientResponsibility = coverage.patientResponsibility;
    claim.status = 'Submitted';
    claim.reviewerNotes = undefined;
    claim.rejectionReason = undefined;
    claim.auditTrail.push({
      changedBy: authReq.user.id,
      action: 'Resubmitted claim',
      timestamp: new Date(),
      reason: 'Provider updated and resubmitted claim',
    });

    await claim.save();

    res.json({
      ...claim.toObject(),
      currency: 'INR',
      currencySymbol: '₹',
      formattedTotalAmount: formatCurrency(claim.totalAmount),
      formattedCoveredAmount: formatCurrency(claim.coveredAmount),
      formattedPatientResponsibility: formatCurrency(claim.patientResponsibility),
    });
  } catch (error) {
    console.error('Resubmit claim failed:', error);
    res.status(500).json({ message: 'Failed to resubmit claim', error: error instanceof Error ? error.message : 'Unknown error' });
  }
});

router.post('/:id/review', requireAuth(['reviewer', 'admin']), async (req: Request, res) => {
  try {
    const authReq = req as AuthRequest;
    const parsedParams = objectIdSchema.safeParse(req.params.id);
    if (!parsedParams.success) {
      return sendValidationError(res, parsedParams.error);
    }

    const parsedBody = reviewClaimSchema.safeParse(req.body);
    if (!parsedBody.success) {
      return sendValidationError(res, parsedBody.error);
    }

    const { status, reviewerNotes, rejectionReason } = parsedBody.data;
    const claim = await applyReviewDecision({
      claimId: parsedParams.data,
      reviewerId: authReq.user?.id || 'system',
      status,
      reviewerNotes,
      rejectionReason,
    });

    if (!claim) {
      const claimExists = await Claim.exists({ _id: parsedParams.data });
      if (!claimExists) {
        return res.status(404).json({ message: 'Claim not found' });
      }

      return res.status(409).json({
        message: 'Claim was already reviewed. Refresh to see the latest decision.',
      });
    }

    res.json({
      ...claim.toObject(),
      currency: 'INR',
      currencySymbol: '₹',
      formattedTotalAmount: formatCurrency(claim.totalAmount),
      formattedCoveredAmount: formatCurrency(claim.coveredAmount),
      formattedPatientResponsibility: formatCurrency(claim.patientResponsibility),
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to update claim' });
  }
});

export default router;
