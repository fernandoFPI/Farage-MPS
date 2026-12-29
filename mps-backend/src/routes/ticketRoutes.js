import { Router } from 'express';
import { verifyToken, requirePermission } from '../middleware/auth.js';
import { blockOdoo } from '../middleware/odooGuard.js';
import * as ctrl from '../controllers/ticketController.js';

const router = Router();
const guard = [verifyToken, blockOdoo, requirePermission('can_submit_readings')];

// Admin only: review other engineers' drafts (list, pass, refuse). Independent of can_submit_readings.
const adminOnly = [verifyToken, blockOdoo, (req, res, next) =>
  req.user?.role?.name === 'admin' ? next() : res.status(403).json({ error: 'Admin only' })];
router.get('/admin/drafts',                              ...adminOnly, ctrl.listDraftsForReview);
router.post('/drafts/:billingCycleId/:printerId/pass',   ...adminOnly, ctrl.passDraft);
router.post('/drafts/:billingCycleId/:printerId/refuse', ...adminOnly, ctrl.refuseDraft);

router.get('/context',                             ...guard, ctrl.context);
router.post('/submit',                              ...guard, ctrl.submit);
router.put('/drafts',                               ...guard, ctrl.saveDraft);
router.get('/drafts/:billingCycleId/:printerId',    ...guard, ctrl.getDraft);
router.delete('/drafts/:billingCycleId/:printerId', ...guard, ctrl.deleteDraft);

export default router;
