/// <reference lib="webworker" />
import { cleanupOutdatedCaches, precacheAndRoute, createHandlerBoundToURL } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { clientsClaim } from 'workbox-core';
import { get, sync, type Config } from './core';
import { QUEUE_SYNC_TAG, QUEUE_UPDATED } from './background-sync';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<{url: string; revision: string | null}> };
interface QueueSyncEvent extends ExtendableEvent { tag: string }

self.skipWaiting();
clientsClaim();
cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);
registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html')));

self.addEventListener('sync', (event: Event) => {
 const syncEvent = event as QueueSyncEvent;
 if (syncEvent.tag !== QUEUE_SYNC_TAG) return;
 syncEvent.waitUntil((async()=>{
  try {
   const config = await get<Config>('config');
   if (config?.token) await sync(config, true);
  } finally {
   const clients = await self.clients.matchAll({type:'window', includeUncontrolled:true});
   for (const client of clients) client.postMessage({type:QUEUE_UPDATED});
  }
 })());
});
