/**
 * Send a real push to a real device, and say exactly why if it does not arrive.
 *
 *   npx tsx scripts/test-push.ts              # list registered devices
 *   npx tsx scripts/test-push.ts --send       # push to every live device
 *   npx tsx scripts/test-push.ts --send <tok> # push to one token
 *
 * Deliberately does NOT write a notification row. The outbox worker would pick
 * one up and send it for real, and a test that leaves rows in a production
 * table is a test that has to be cleaned up afterwards — so this talks to Expo
 * directly instead, and there is nothing to undo.
 *
 * Expo answers in two stages and only the second one is the truth: a ticket
 * says Expo accepted the message, a receipt says FCM delivered it. A wrong FCM
 * credential produces an accepted ticket and a failed receipt, so checking only
 * tickets is how push appears to work while nobody's phone ever buzzes.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { Expo } from 'expo-server-sdk';

const url = process.env.DIRECT_URL || process.env.DATABASE_URL;
const prisma = new PrismaClient({ datasources: { db: { url } } });
const expo = new Expo(
  process.env.EXPO_ACCESS_TOKEN ? { accessToken: process.env.EXPO_ACCESS_TOKEN } : undefined
);

const mask = (t: string) => (t.length > 24 ? `${t.slice(0, 18)}…${t.slice(-6)}` : t);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const send = process.argv.includes('--send');
  const only = process.argv[process.argv.indexOf('--send') + 1];
  const oneToken = only && only.startsWith('ExponentPushToken') ? only : null;

  const tokens = await prisma.pushToken.findMany({
    where: oneToken ? { token: oneToken } : {},
    orderBy: { createdAt: 'desc' },
    select: {
      token: true,
      platform: true,
      userId: true,
      riderId: true,
      disabledAt: true,
      lastUsedAt: true,
    },
  });

  if (tokens.length === 0) {
    console.log('No devices registered.\n');
    console.log('Expected until someone signs in on a build that has push:');
    console.log('  - the APK/AAB from the build that added expo-notifications, not an older one');
    console.log('  - a customer or rider account (vendors and providers have no inbox)');
    console.log('  - notification permission granted when asked');
    return;
  }

  console.log(`${tokens.length} device(s):\n`);
  for (const t of tokens) {
    const who = t.userId ? `customer ${t.userId}` : `rider ${t.riderId}`;
    const state = t.disabledAt ? `DISABLED ${t.disabledAt.toISOString()}` : 'live';
    console.log(`  ${mask(t.token)}  ${t.platform.padEnd(8)} ${who.padEnd(42)} ${state}`);
  }

  if (!send) {
    console.log('\nNothing sent. Re-run with --send to push to the live devices.');
    return;
  }

  const live = tokens.filter((t) => !t.disabledAt && Expo.isExpoPushToken(t.token));
  if (live.length === 0) {
    console.log('\nNo live, valid tokens to send to.');
    return;
  }

  console.log(`\nSending to ${live.length} device(s)…`);
  const tickets = await expo.sendPushNotificationsAsync([
    {
      to: live.map((t) => t.token),
      title: 'Sendy test',
      body: 'If you can read this, push notifications work.',
      sound: 'default',
      channelId: 'orders',
      data: { test: true },
    },
  ]);

  const receiptIds: string[] = [];
  tickets.forEach((ticket, i) => {
    const who = mask(live[i]?.token ?? '?');
    if (ticket.status === 'ok') {
      console.log(`  ticket  OK      ${who}  id=${ticket.id}`);
      receiptIds.push(ticket.id);
    } else {
      console.log(
        `  ticket  FAILED  ${who}  ${ticket.details?.error ?? 'unknown'}: ${ticket.message}`
      );
    }
  });

  if (receiptIds.length === 0) return;

  /**
   * Receipts are not ready immediately. Expo's own guidance is to wait rather
   * than poll hard; 15 seconds is enough in practice, and a receipt that is
   * still missing is reported as such rather than treated as success.
   */
  console.log('\nWaiting 15s for delivery receipts…');
  await sleep(15_000);

  const receipts = await expo.getPushNotificationReceiptsAsync(receiptIds);
  for (const id of receiptIds) {
    const r = receipts[id];
    if (!r) {
      console.log(`  receipt PENDING ${id} — not ready yet, re-check on the Expo dashboard`);
    } else if (r.status === 'ok') {
      console.log(`  receipt OK      ${id} — FCM accepted it`);
    } else {
      const code = r.details?.error;
      console.log(`  receipt FAILED  ${id} — ${code ?? 'unknown'}: ${r.message}`);
      if (code === 'DeviceNotRegistered') {
        console.log('          the app was uninstalled or the token rotated');
      }
      if (code === 'MessageRateExceeded') console.log('          back off and retry');
      if (code === 'MismatchSenderId') {
        console.log(
          '          the FCM credential on EAS does not match the google-services.json'
        );
        console.log('          the app was built with — rebuild, or re-upload the key');
      }
    }
  }
}

main()
  .catch((e) => {
    console.error('failed:', e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
