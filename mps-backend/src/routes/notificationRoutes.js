import { Router } from 'express';
import { verifyToken } from '../middleware/auth.js';
import { blockOdoo } from '../middleware/odooGuard.js';
import * as ctrl from '../controllers/notificationController.js';

// Admin only, independent of the per-role permission flags
const adminOnly = [verifyToken, blockOdoo, (req, res, next) =>
  req.user?.role?.name === 'admin' ? next() : res.status(403).json({ error: 'Forbidden' })];

const router = Router();

router.get('/status',               ...adminOnly, ctrl.status);
router.get('/recipients',           ...adminOnly, ctrl.listRecipients);
router.post('/recipients',          ...adminOnly, ctrl.addRecipient);
router.patch('/recipients/:id',     ...adminOnly, ctrl.updateRecipient);
router.delete('/recipients/:id',    ...adminOnly, ctrl.removeRecipient);
router.post('/test',                ...adminOnly, ctrl.sendTest);
router.get('/mail-settings',        ...adminOnly, ctrl.getMailSettings);
router.put('/mail-settings',        ...adminOnly, ctrl.saveMailSettings);
router.delete('/mail-settings',     ...adminOnly, ctrl.resetMailSettings);

export default router;
