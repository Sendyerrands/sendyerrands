import * as Notifications from 'expo-notifications';
import { useRouter } from 'expo-router';
import { useEffect, useRef } from 'react';

import { orderNotificationRoute } from '@/lib/order-route';
import { useApp } from '@/store/app';

/**
 * Opens the right screen when someone taps a push notification.
 *
 * Renders nothing. It lives in the root layout rather than on a screen because
 * a tap can arrive when the app is cold, backgrounded, or open on anything at
 * all - there is no screen guaranteed to be mounted to receive it.
 *
 * Without this, a notification is a banner that does nothing when pressed,
 * which is the dead-control problem one layer out from the app.
 */
export function PushTapHandler() {
  const router = useRouter();
  const { actor, signedIn } = useApp();

  /**
   * The actor and session, read at tap time rather than captured.
   *
   * The listener is deliberately registered once. Re-subscribing whenever the
   * actor changes would drop a tap that arrived mid-swap, and a stale actor
   * would route a rider to the customer screen.
   *
   * Written in an effect, not during render: this project builds with the React
   * Compiler, which treats a ref mutated while rendering as an error because a
   * render can be thrown away and re-run.
   */
  const actorRef = useRef(actor);
  const signedInRef = useRef(signedIn);
  useEffect(() => {
    actorRef.current = actor;
    signedInRef.current = signedIn;
  }, [actor, signedIn]);

  useEffect(() => {
    /**
     * A tap on a notification delivered while the app was killed is waiting
     * here, not in the listener below, because it happened before any listener
     * existed.
     *
     * Cleared after it is handled. It does not expire on its own — it is the
     * LAST response, and it keeps being returned — so without the clear, any
     * later remount of this component would silently navigate to whatever
     * order was tapped hours ago.
     */
    let cancelled = false;
    void Notifications.getLastNotificationResponseAsync().then(async (response) => {
      if (cancelled || !response) return;
      open(response);
      await Notifications.clearLastNotificationResponseAsync();
    });

    const subscription = Notifications.addNotificationResponseReceivedListener(open);

    function open(response: Notifications.NotificationResponse) {
      /**
       * Going nowhere is the right answer for a signed-out tap.
       *
       * Every destination is behind a gate that would render "sign in" over the
       * top, so routing there puts someone on an empty screen for an order they
       * cannot see. Leaving them on whatever the app opens to is honest.
       */
      if (!signedInRef.current) return;

      const data = response.notification.request.content.data as
        | { orderId?: string | null }
        | undefined;
      const orderId = typeof data?.orderId === 'string' ? data.orderId : null;

      // Not every notification is about an order. Opening the app is enough.
      if (!orderId) return;

      router.push(orderNotificationRoute(actorRef.current, orderId));
    }

    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [router]);

  return null;
}
