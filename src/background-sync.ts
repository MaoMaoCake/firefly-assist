export const QUEUE_SYNC_TAG = 'firefly-assist-queue';
export const QUEUE_UPDATED = 'firefly-assist-queue-updated';

type SyncRegistration = ServiceWorkerRegistration & {
 sync?: { register(tag: string): Promise<void> };
};

/** Feature detection is essential: Brave settings may disable background sync. */
export async function scheduleQueueSync(): Promise<boolean> {
 if (!('serviceWorker' in navigator)) return false;
 try {
  const registration = await navigator.serviceWorker.ready as SyncRegistration;
  if (!registration.sync) return false;
  await registration.sync.register(QUEUE_SYNC_TAG);
  return true;
 } catch {
  // The persisted queue remains available to foreground retry.
  return false;
 }
}
