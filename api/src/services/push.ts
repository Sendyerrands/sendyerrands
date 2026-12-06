import { Expo, type ExpoPushMessage, type ExpoPushTicket } from 'expo-server-sdk';

import { env, features } from '@/config/env';
import { prisma } from '@/lib/prisma';

/**
 * Push delivery for the notifications already being written to the database.
 *
 * `notifications` is the outbox and `pushedAt` is the mark. This is not a
 * convenience — `notify()` is called inside the order transaction, and sending
 * from there would be wrong twice over: a transition that later rolled back
 * would already have buzzed someone's phone about it, and an HTTP call to Expo
 * would hold database locks open for its duration. A worker reading committed
 * rows cannot send for a transition that did not happen, because a rolled-back
 * transaction leaves no row behind.
 *
 * **Delivery is at-most-once, deliberately.** A row is marked `pushedAt` when
 * it has been attempted, not when it is confirmed, so a transient failure
 * reaching Expo loses that push rather than retrying it. The alternative is
 * duplicate buzzes for the same order update, which is worse: the in-app bell
 * still holds every notification, so a push that never arrives costs a person
 * the interruption, not the information.
 */

const expo = new Expo(
  env.EXPO_ACCESS_TOKEN ? { accessToken: env.EXPO_ACCESS_TOKEN } : undefined
);

/** How far back the worker will look. See drainOutbox. */
const MAX_AGE_MINUTES = 60;

/** Rows per pass. Expo takes 100 messages per request; this is the row budget. */
const BATCH_ROWS = 200;

type Owner = { userId: string | null; riderId: string | null };

/**
 * Record a device against the signed-in account.
 *
 * Upsert on the token, rewriting the owner, because the same handset can be
 * signed in as a different person later and Expo will hand back the same token
 * for it. Leaving the old owner attached would send that person's order updates
 * to a phone someone else is now holding.
 *
 * Re-registering also clears `disabledAt`: a token Expo once called dead can
 * come back when the app is reinstalled, and the app only calls this when it
 * genuinely has permission.
 */
export async function registerPushToken(input: {
  token: string;
  platform: string;
  owner: Owner;
}) {
  if (!Expo.isExpoPushToken(input.token)) {
    return { ok: false as const, reason: 'not an Expo push token' };
  }

  await prisma.pushToken.upsert({
    where: { token: input.token },
    create: {
      token: input.token,
      platform: input.platform,
      userId: input.owner.userId,
      riderId: input.owner.riderId,
    },
    update: {
      platform: input.platform,
      userId: input.owner.userId,
      riderId: input.owner.riderId,
      disabledAt: null,
      lastUsedAt: new Date(),
    },
  });

  return { ok: true as const };
}

/**
 * Forget a device.
 *
 * Called on sign-out. Deleted rather than disabled: the person asked, and a
 * disabled row would be revived by the next registration from that handset
 * even if they never signed back in.
 */
export async function forgetPushToken(token: string) {
  await prisma.pushToken.deleteMany({ where: { token } });
}

/** Expo says this token is gone. Keep the row so the pattern stays visible. */
async function disableToken(token: string, reason: string) {
  await prisma.pushToken.updateMany({
    where: { token, disabledAt: null },
    data: { disabledAt: new Date() },
  });
  console.warn(`[push] token disabled (${reason})`);
}

/**
 * Send one pass of the outbox.
 *
 * Returns how many rows were claimed, so a caller can tell a quiet pass from a
 * busy one. Exported for the test script and for a manual drain.
 */
export async function drainOutbox(): Promise<{ claimed: number; sent: number }> {
  const since = new Date(Date.now() - MAX_AGE_MINUTES * 60_000);

  /**
   * Anything older than MAX_AGE_MINUTES is marked without being sent.
   *
   * This is the guard against the service being down for a day and then
   * delivering every missed update at once the moment it comes back. An order
   * update from an hour ago is not worth a lock-screen interruption, and the
   * bell already has it.
   */
  const stale = await prisma.notification.updateMany({
    where: { pushedAt: null, createdAt: { lt: since } },
    data: { pushedAt: new Date() },
  });
  if (stale.count > 0) {
    console.warn(`[push] ${stale.count} notification(s) too old to push — marked, not sent`);
  }

  const rows = await prisma.notification.findMany({
    where: { pushedAt: null, createdAt: { gte: since } },
    orderBy: { createdAt: 'asc' },
    take: BATCH_ROWS,
    select: { id: true, userId: true, riderId: true, title: true, body: true, orderId: true },
  });
  if (rows.length === 0) return { claimed: 0, sent: 0 };

  /**
   * Claim the batch before sending, not after.
   *
   * Render can run more than one instance, and two workers reading the same
   * rows would push each update twice. Marking first means a crash between the
   * mark and the send drops those pushes — which is the at-most-once trade this
   * module is built on, chosen in that direction on purpose.
   */
  await prisma.notification.updateMany({
    where: { id: { in: rows.map((r) => r.id) } },
    data: { pushedAt: new Date() },
  });

  const userIds = [...new Set(rows.map((r) => r.userId).filter((v): v is string => Boolean(v)))];
  const riderIds = [...new Set(rows.map((r) => r.riderId).filter((v): v is string => Boolean(v)))];

  const tokens = await prisma.pushToken.findMany({
    where: {
      disabledAt: null,
      OR: [
        userIds.length ? { userId: { in: userIds } } : undefined,
        riderIds.length ? { riderId: { in: riderIds } } : undefined,
      ].filter(Boolean) as object[],
    },
    select: { token: true, userId: true, riderId: true },
  });
  if (tokens.length === 0) return { claimed: rows.length, sent: 0 };

  const byUser = new Map<string, string[]>();
  const byRider = new Map<string, string[]>();
  for (const t of tokens) {
    const map = t.userId ? byUser : byRider;
    const key = t.userId ?? t.riderId!;
    map.set(key, [...(map.get(key) ?? []), t.token]);
  }

  const messages: ExpoPushMessage[] = [];
  for (const row of rows) {
    const recipients = row.userId ? byUser.get(row.userId) : byRider.get(row.riderId!);
    if (!recipients?.length) continue;
    messages.push({
      to: recipients,
      title: row.title,
      body: row.body,
      sound: 'default',
      /**
       * What the app needs to open the right screen on tap. `orderId` may be
       * absent — not every notification is about an order.
       */
      data: { notificationId: row.id, orderId: row.orderId ?? null },
      /**
       * Collapse repeated updates about one order into a single entry in the
       * tray, so a sequence of status changes does not stack up seven deep.
       */
      channelId: 'orders',
      ...(row.orderId ? { categoryId: row.orderId } : {}),
    });
  }
  if (messages.length === 0) return { claimed: rows.length, sent: 0 };

  let sent = 0;
  for (const chunk of expo.chunkPushNotifications(messages)) {
    let tickets: ExpoPushTicket[];
    try {
      tickets = await expo.sendPushNotificationsAsync(chunk);
    } catch (cause) {
      // Already claimed, so these are lost rather than retried — by design.
      console.error(
        '[push] chunk failed:',
        cause instanceof Error ? cause.message : cause
      );
      continue;
    }

    /**
     * Tickets come back positionally against the flattened recipient list, not
     * against `chunk`, because one message with three `to` entries produces
     * three tickets. Rebuilding that order is the only way to know which token
     * an error belongs to.
     */
    const flattened = chunk.flatMap((m) => (Array.isArray(m.to) ? m.to : [m.to]));
    tickets.forEach((ticket, i) => {
      if (ticket.status === 'ok') {
        sent += 1;
        return;
      }
      const token = flattened[i];
      const code = ticket.details?.error;
      if (code === 'DeviceNotRegistered' && token) {
        void disableToken(token, 'DeviceNotRegistered');
      } else {
        console.error(`[push] ticket error ${code ?? 'unknown'}: ${ticket.message}`);
      }
    });
  }

  return { claimed: rows.length, sent };
}

let timer: NodeJS.Timeout | null = null;

/**
 * Start draining the outbox on an interval.
 *
 * A timer rather than a queue because there is no Redis here and one process
 * polling a single indexed column every few seconds costs less than running
 * one. `unref` so it never holds the process open during shutdown.
 *
 * Passes do not overlap: the next one is scheduled after the current finishes,
 * which matters because a slow Expo call must not let two drains run at once
 * even though the claim already makes that safe.
 */
export function startPushWorker() {
  if (!features.push) {
    console.log('  Push:     disabled (PUSH_ENABLED=false)');
    return;
  }
  if (timer) return;

  const every = env.PUSH_POLL_SECONDS * 1000;
  const tick = async () => {
    try {
      const { sent } = await drainOutbox();
      if (sent > 0) console.log(`[push] sent ${sent}`);
    } catch (cause) {
      console.error('[push] drain failed:', cause instanceof Error ? cause.message : cause);
    } finally {
      timer = setTimeout(() => void tick(), every);
      timer.unref();
    }
  };

  timer = setTimeout(() => void tick(), every);
  timer.unref();
  console.log(`  Push:     Expo, draining every ${env.PUSH_POLL_SECONDS}s`);
}

export function stopPushWorker() {
  if (timer) clearTimeout(timer);
  timer = null;
}
