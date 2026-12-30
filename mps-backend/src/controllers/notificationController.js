import * as service from '../services/cycleNotificationService.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function status(req, res, next) {
  try { res.json(await service.getStatus()); } catch (err) { next(err); }
}

export async function listRecipients(req, res, next) {
  try { res.json(await service.listRecipients()); } catch (err) { next(err); }
}

export async function addRecipient(req, res, next) {
  try {
    const { userId, email, name } = req.body ?? {};
    if (userId && !UUID_RE.test(String(userId))) return res.status(404).json({ error: 'User not found' });
    res.status(201).json(await service.addRecipient({ userId, email, name }, req.user.id));
  } catch (err) { next(err); }
}

export async function updateRecipient(req, res, next) {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Recipient not found' });
    if (typeof req.body?.isActive !== 'boolean') return res.status(400).json({ error: 'isActive (true/false) is required' });
    res.json(await service.setRecipientActive(req.params.id, req.body.isActive));
  } catch (err) { next(err); }
}

export async function removeRecipient(req, res, next) {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Recipient not found' });
    await service.removeRecipient(req.params.id);
    res.status(204).end();
  } catch (err) { next(err); }
}

export async function sendTest(req, res, next) {
  try { res.json(await service.sendTestEmail(req.user, req.body?.to)); } catch (err) { next(err); }
}

export async function getMailSettings(req, res, next) {
  try { res.json(await service.getMailSettings()); } catch (err) { next(err); }
}

export async function saveMailSettings(req, res, next) {
  try { res.json(await service.saveMailSettings(req.body, req.user.id)); } catch (err) { next(err); }
}

export async function resetMailSettings(req, res, next) {
  try { res.json(await service.resetMailSettings()); } catch (err) { next(err); }
}
