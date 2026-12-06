import type { Actor } from '@/lib/api/endpoints';

/**
 * Where a notification about an order should open.
 *
 * Same row, different destination: a rider's order lives on the active-delivery
 * screen, a customer's on tracking.
 *
 * Shared rather than written out twice, because there are now two ways into it
 * - the bell list and a tapped push notification - and the two drifting apart
 * would send a rider to a customer screen that 403s every request on it.
 */
export function orderNotificationRoute(actor: Actor, orderId: string) {
  return actor === 'rider'
    ? ({ pathname: '/rider-active/[id]', params: { id: orderId } } as const)
    : ({ pathname: '/track/[id]', params: { id: orderId } } as const);
}
