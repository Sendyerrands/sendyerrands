import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

import { devicesApi } from '@/lib/api/endpoints';

/**
 * Asking for push, and telling the server where to send it.
 *
 * Android only today. There is no iOS build and no APNs key, so an iOS device
 * would get a token the server can hold but nothing can deliver to — harmless,
 * and left alone rather than special-cased, because the day an iOS build exists
 * this file should not need editing.
 */

/**
 * The token this device last registered.
 *
 * Kept in the module rather than storage because its only use is sign-out,
 * which happens in the same process as the registration that set it. If the app
 * was killed in between there is nothing to unregister — the server already has
 * the token and the next sign-in rewrites its owner, which is the case the
 * server-side upsert exists for.
 */
let registered: string | null = null;

/**
 * How a notification behaves when it lands while the app is open.
 *
 * Shown, not swallowed. An order moving to AT_DOORSTEP while someone is staring
 * at the tracking screen is still worth a banner — they may be in a different
 * part of the app entirely, and the alternative is a notification that silently
 * does nothing depending on where they happen to be.
 */
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

/**
 * Android requires a channel before anything can be delivered to it.
 *
 * Created eagerly and idempotently — calling this twice is fine, and a channel
 * that does not exist when the first notification arrives means the
 * notification is dropped by the OS with no error anywhere.
 *
 * The importance is HIGH rather than MAX: these are order updates, and MAX is
 * a full-screen heads-up intent meant for alarms and calls.
 */
export async function ensureAndroidChannel() {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync('orders', {
    name: 'Order updates',
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: '#E6297A',
  });
}

/**
 * Ask for permission and hand the token to the API.
 *
 * Returns why it did not happen rather than throwing, because every caller's
 * correct response to a failure is the same: carry on without push. Nothing in
 * the app depends on this succeeding — the bell is still the record.
 */
export async function registerForPush(): Promise<
  { ok: true; token: string } | { ok: false; reason: string }
> {
  /**
   * A simulator cannot receive push, and asking produces a confusing denial
   * rather than an error. Checked first so the dev-build case reads clearly in
   * logs instead of looking like a permissions bug.
   */
  if (!Device.isDevice) return { ok: false, reason: 'not a physical device' };
  if (Platform.OS === 'web') return { ok: false, reason: 'web has no Expo push' };

  /**
   * Before asking for permission and before asking for a token, both of which
   * the SDK 57 docs require: the Android 13 permission prompt does not appear
   * until a channel exists, and getExpoPushTokenAsync will not return one
   * either. Getting this order wrong fails silently.
   */
  await ensureAndroidChannel();

  /**
   * Only ask if we have not already been answered.
   *
   * `requestPermissionsAsync` on Android returns granted without a prompt below
   * API 33, and shows the system dialog above it. Either way, re-asking after a
   * denial is how an app ends up permanently blocked on some OEM builds.
   */
  let settings = await Notifications.getPermissionsAsync();
  if (!settings.granted) settings = await Notifications.requestPermissionsAsync();
  if (!settings.granted) return { ok: false, reason: 'permission not granted' };

  /**
   * `projectId` is required and is not inferred in a production build.
   *
   * Without it this throws at runtime on a store build while working perfectly
   * in development, which is the worst possible failure shape — so it is read
   * explicitly and the absence is reported rather than thrown.
   */
  const projectId =
    Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
  if (!projectId) return { ok: false, reason: 'no EAS projectId in config' };

  let token: string;
  try {
    const result = await Notifications.getExpoPushTokenAsync({ projectId });
    token = result.data;
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : 'token request failed' };
  }

  return { ok: true, token };
}

/**
 * Register, then remember what was registered so sign-out can undo it.
 *
 * Sends on every launch, not only when the token changes: the OS can rotate a
 * push token at any time without telling the app, and the server upsert makes a
 * repeat call free.
 */
export async function syncPushToken(authToken: string) {
  const result = await registerForPush();
  if (!result.ok) {
    if (__DEV__) console.log(`[push] not registered: ${result.reason}`);
    return result;
  }

  try {
    await devicesApi.registerPush(result.token, Platform.OS, authToken);
    registered = result.token;
  } catch (cause) {
    // A device that could not register is not a broken app. Try again next launch.
    if (__DEV__)
      console.log(`[push] register failed: ${cause instanceof Error ? cause.message : cause}`);
    return { ok: false as const, reason: 'server rejected the token' };
  }

  return result;
}

/**
 * Stop push to this device.
 *
 * Called before the session is cleared, because it needs the token to
 * authenticate. Deliberately swallows failures: a sign-out must not be blocked
 * or slowed by the server being unreachable, and the worst case is that this
 * handset keeps receiving updates until the next person signs in on it, which
 * the owner-rewriting upsert then fixes.
 */
export async function unregisterPush(authToken: string) {
  if (!registered) return;
  const token = registered;
  registered = null;
  try {
    await devicesApi.unregisterPush(token, authToken);
  } catch {
    // Intentionally ignored — see above.
  }
}
