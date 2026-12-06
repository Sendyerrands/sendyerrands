import { Router } from 'express';
import { z } from 'zod';

import { badRequest } from '@/lib/errors';
import { asyncHandler } from '@/middleware';
import { requireAuth } from '@/middleware/auth';
import { forgetPushToken, registerPushToken } from '@/services/push';

/**
 * Where a device says "you may push to me".
 *
 * Its own router rather than a branch of `me` or `rider`, because the same two
 * endpoints serve both and the account type only decides which column the row
 * is written to.
 *
 * Every actor is let through the door so that a vendor or provider app calling
 * this gets a clear refusal from the handler rather than a 401 that looks like
 * a broken session. Which actors can actually be pushed to is decided below,
 * where the column is chosen.
 */
export const devicesRouter = Router();

devicesRouter.use(requireAuth('customer', 'rider', 'vendor', 'provider', 'admin'));

const registerSchema = z.object({
  token: z.string().trim().min(1),
  /**
   * Android only today — there is no iOS build and no APNs key. Accepted as a
   * string anyway so an iOS build does not need a server change to register,
   * and so a value we do not recognise is stored rather than rejected.
   */
  platform: z.string().trim().min(1).max(16).default('android'),
});

/**
 * POST /devices/push — register, or move, this device's token.
 *
 * Idempotent: the app calls it on every launch, because a token can be rotated
 * by the OS at any time and the only way to find out is to ask for it again.
 */
devicesRouter.post(
  '/push',
  asyncHandler(async (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid token');

    const { id, actor } = req.auth!;

    /**
     * Only customers and riders have somewhere to put this.
     *
     * Vendors, providers and admins authenticate against different tables and
     * the notifications table has no column for them, so there is nothing to
     * fan out to. A 400 rather than silence, so a client that starts asking is
     * told why instead of appearing to succeed forever.
     */
    const owner =
      actor === 'customer'
        ? { userId: id, riderId: null }
        : actor === 'rider'
          ? { userId: null, riderId: id }
          : null;
    if (!owner) throw badRequest('Push is only available for customer and rider accounts.');

    const result = await registerPushToken({
      token: parsed.data.token,
      platform: parsed.data.platform,
      owner,
    });
    if (!result.ok) throw badRequest(result.reason);

    res.json({ registered: true });
  })
);

/**
 * POST /devices/push/forget — stop pushing to this device.
 *
 * Takes the token in the body rather than reading it from the session, because
 * sign-out is exactly when the server can no longer work out which handset it
 * is talking to.
 *
 * A POST and not a DELETE, for two reasons that both come from the token's
 * shape: `ExponentPushToken[...]` has square brackets in it, which survive
 * percent-encoding in a path only as long as every proxy between here and the
 * phone agrees about it — and the client's DELETE helper sends no body at all.
 */
devicesRouter.post(
  '/push/forget',
  asyncHandler(async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!token) throw badRequest('token is required');
    await forgetPushToken(token);
    res.json({ registered: false });
  })
);
