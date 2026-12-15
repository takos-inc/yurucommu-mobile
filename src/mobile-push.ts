import { addPluginListener, invoke } from "@tauri-apps/api/core";
import type {
  TauriMobilePushNotification,
  TauriMobilePushPluginModule,
  TauriMobilePushTokenRefresh,
  TauriPushToken,
} from "@takosjp/mobile-kit";

const PLUGIN_NAME = "mobile-push";
const COMMAND_PREFIX = `plugin:${PLUGIN_NAME}|`;

type PushEventName =
  "notification-received" | "notification-tapped" | "token-refresh";

export interface ProductMobilePushTauriAdapters {
  readonly invoke: typeof invoke;
  readonly addPluginListener: typeof addPluginListener;
}

const defaultAdapters: ProductMobilePushTauriAdapters = {
  invoke,
  addPluginListener,
};

type PushListenerHandle = { readonly unregister: () => Promise<void> };
type PendingUnlistenEntry = {
  readonly handle: PushListenerHandle;
  done: boolean;
  inFlight?: Promise<void>;
};

const DRAIN_TIMEOUT_MS = 250;

export function createProductMobilePushPluginModule(
  adapters: ProductMobilePushTauriAdapters = defaultAdapters,
): TauriMobilePushPluginModule {
  const pendingUnlisteners = new Set<PendingUnlistenEntry>();
  let sessionEpoch = 0;
  let sessionActivitySeq = 0;
  let grantedPermissionEpoch: number | undefined;
  const latestListenerSeq = new Map<PushEventName, number>();
  const eventTransitionQueue = new Map<PushEventName, Promise<void>>();
  const getSessionEpoch = () => sessionEpoch;
  const markSessionActivity = () => {
    sessionActivitySeq += 1;
  };
  const claimListenerSeq = (event: PushEventName) => {
    sessionActivitySeq += 1;
    const next = (latestListenerSeq.get(event) ?? 0) + 1;
    latestListenerSeq.set(event, next);
    return next;
  };
  const isLatestListenerSeq = (event: PushEventName, seq: number) =>
    latestListenerSeq.get(event) === seq;
  const enqueueEventTransition = <T>(
    event: PushEventName,
    work: () => Promise<T>,
  ): Promise<T> => {
    const previous = eventTransitionQueue.get(event) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    eventTransitionQueue.set(event, settled);
    void settled.finally(() => {
      if (eventTransitionQueue.get(event) === settled) {
        eventTransitionQueue.delete(event);
      }
    });
    return next;
  };
  const lifecycle = {
    getSessionEpoch,
    markSessionActivity,
    claimListenerSeq,
    isLatestListenerSeq,
    enqueueEventTransition,
  };

  async function runEntryUnlisten(
    entry: PendingUnlistenEntry,
    maxAttempts: number,
  ): Promise<void> {
    if (entry.done) {
      pendingUnlisteners.delete(entry);
      return;
    }
    if (entry.inFlight) {
      await entry.inFlight;
      if (entry.done) {
        pendingUnlisteners.delete(entry);
        return;
      }
    }
    const task = (async () => {
      let lastError: unknown;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (entry.done) {
          pendingUnlisteners.delete(entry);
          return;
        }
        try {
          await entry.handle.unregister();
          entry.done = true;
          pendingUnlisteners.delete(entry);
          return;
        } catch (error) {
          lastError = error;
        }
      }
      pendingUnlisteners.add(entry);
      throw lastError;
    })();
    entry.inFlight = task;
    try {
      await task;
    } finally {
      if (entry.inFlight === task) entry.inFlight = undefined;
    }
  }

  async function drainPendingUnlisteners(
    skip?: PendingUnlistenEntry,
  ): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    for (const entry of Array.from(pendingUnlisteners)) {
      if (entry === skip) continue;
      if (entry.done) {
        pendingUnlisteners.delete(entry);
        continue;
      }
      if (entry.inFlight) continue;
      tasks.push(
        runEntryUnlisten(entry, 1).catch(() => {
          // Retain failed unlisten handle for a later retry rather than discarding it.
        }),
      );
    }
    if (tasks.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(tasks),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    async requestPermission() {
      const startedEpoch = sessionEpoch;
      sessionActivitySeq += 1;
      const result = await adapters.invoke<unknown>(
        `${COMMAND_PREFIX}request_permission`,
      );
      if (sessionEpoch !== startedEpoch) {
        // Sign-out occurred while the permission prompt was pending; do not
        // return granted so the stale caller cannot proceed to getToken().
        return { granted: false };
      }
      const granted = readGranted(result);
      if (granted) {
        grantedPermissionEpoch = startedEpoch;
      }
      return { granted };
    },
    async getToken() {
      // Bind getToken() to a permission grant from the same sessionEpoch so
      // sign-out between requestPermission() resolving and getToken() starting
      // can never acquire a token while signed out, without allowing a shared
      // ticket counter to starve a replacement session's caller.
      if (grantedPermissionEpoch !== sessionEpoch) {
        throw new Error("Mobile push registration was cancelled by sign-out.");
      }
      const startedEpoch = sessionEpoch;
      const tokenActivitySeq = ++sessionActivitySeq;
      const result = await adapters.invoke<unknown>(
        `${COMMAND_PREFIX}get_token`,
      );
      if (sessionEpoch !== startedEpoch) {
        // Only run corrective native unregister if no newer session activity
        // (permission, listener activation, or token request) started since.
        if (sessionActivitySeq === tokenActivitySeq) {
          await adapters
            .invoke(`${COMMAND_PREFIX}unregister`)
            .catch(() => undefined);
        }
        throw new Error("Mobile push registration was cancelled by sign-out.");
      }
      return readToken(result);
    },
    async unregister() {
      sessionEpoch += 1;
      grantedPermissionEpoch = undefined;
      // Start native unregistration independently so a stalled JS unlisten
      // handle can never block revoking the native push registration.
      const drain = drainPendingUnlisteners();
      await adapters.invoke(`${COMMAND_PREFIX}unregister`);
      await drain;
    },
    async onNotificationReceived(handler) {
      return await addActivatedListener<TauriMobilePushNotification>(
        adapters,
        pendingUnlisteners,
        runEntryUnlisten,
        drainPendingUnlisteners,
        "notification-received",
        handler,
        lifecycle,
      );
    },
    async onNotificationTapped(handler) {
      return await addActivatedListener<TauriMobilePushNotification>(
        adapters,
        pendingUnlisteners,
        runEntryUnlisten,
        drainPendingUnlisteners,
        "notification-tapped",
        handler,
        lifecycle,
      );
    },
    async onTokenRefresh(handler) {
      return await addActivatedListener(
        adapters,
        pendingUnlisteners,
        runEntryUnlisten,
        drainPendingUnlisteners,
        "token-refresh",
        handler,
        lifecycle,
      );
    },
  };
}

export const mobilePushPlugin = createProductMobilePushPluginModule();

async function addActivatedListener<
  Payload extends TauriMobilePushNotification | TauriMobilePushTokenRefresh,
>(
  adapters: ProductMobilePushTauriAdapters,
  pendingUnlisteners: Set<PendingUnlistenEntry>,
  runEntryUnlisten: (
    entry: PendingUnlistenEntry,
    maxAttempts: number,
  ) => Promise<void>,
  drainPendingUnlisteners: (skip?: PendingUnlistenEntry) => Promise<void>,
  event: PushEventName,
  handler: (payload: Payload) => void,
  lifecycle: {
    readonly getSessionEpoch: () => number;
    readonly markSessionActivity: () => void;
    readonly claimListenerSeq: (event: PushEventName) => number;
    readonly isLatestListenerSeq: (event: PushEventName, seq: number) => boolean;
    readonly enqueueEventTransition: <T>(
      event: PushEventName,
      work: () => Promise<T>,
    ) => Promise<T>;
  },
): Promise<{ readonly unregister: () => Promise<void> }> {
  const startedEpoch = lifecycle.getSessionEpoch();
  lifecycle.markSessionActivity();
  await drainPendingUnlisteners();
  // If sign-out ran while draining prior listeners, never install a new
  // listener or call activate_event (which would clear sign-out suppression).
  if (lifecycle.getSessionEpoch() !== startedEpoch) {
    return {
      async unregister() {
        // Already superseded by intervening sign-out.
      },
    };
  }
  let active = true;
  const listener = await adapters.addPluginListener<Payload>(
    PLUGIN_NAME,
    event,
    (payload) => {
      if (!active || lifecycle.getSessionEpoch() !== startedEpoch) return;
      handler(payload);
    },
  );
  const entry: PendingUnlistenEntry = { handle: listener, done: false };
  if (lifecycle.getSessionEpoch() !== startedEpoch) {
    active = false;
    try {
      await runEntryUnlisten(entry, 2);
    } catch {
      pendingUnlisteners.add(entry);
    }
    return {
      async unregister() {
        // Already torn down due to intervening sign-out.
      },
    };
  }
  // Claim per-event ownership only after addPluginListener succeeds so a
  // failed registration can never suppress a concurrently unregistering
  // listener from deactivating the native event.
  const listenerSeq = lifecycle.claimListenerSeq(event);
  let activatedNative = false;
  try {
    activatedNative = await lifecycle.enqueueEventTransition(
      event,
      async () => {
        if (lifecycle.getSessionEpoch() !== startedEpoch) {
          return false;
        }
        await setEventActive(adapters, event, true);
        return true;
      },
    );
  } catch (error) {
    active = false;
    try {
      await runEntryUnlisten(entry, 2);
    } catch {
      // Retained in pendingUnlisteners by runEntryUnlisten.
      pendingUnlisteners.add(entry);
    }
    if (lifecycle.isLatestListenerSeq(event, listenerSeq)) {
      await deactivateEventSerialized(
        adapters,
        event,
        lifecycle,
        listenerSeq,
      ).catch(() => undefined);
    }
    throw error;
  }
  // If sign-out ran while activate_event was queued or in flight, release the
  // listener and restore native suppression ONLY if activate_event ran and no
  // newer session claimed this event.
  if (lifecycle.getSessionEpoch() !== startedEpoch) {
    active = false;
    try {
      await runEntryUnlisten(entry, 2);
    } catch {
      pendingUnlisteners.add(entry);
    }
    if (activatedNative && lifecycle.isLatestListenerSeq(event, listenerSeq)) {
      await deactivateEventSerialized(
        adapters,
        event,
        lifecycle,
        listenerSeq,
      ).catch(() => undefined);
    }
    return {
      async unregister() {
        // Already torn down due to intervening sign-out.
      },
    };
  }

  let eventDeactivated = false;
  let inFlightUnregister: Promise<void> | undefined;
  return {
    async unregister() {
      active = false;
      if (entry.done && eventDeactivated) {
        return;
      }
      if (inFlightUnregister) {
        await inFlightUnregister;
        return;
      }
      const attempt = (async () => {
        await drainPendingUnlisteners(entry);
        let firstError: unknown;
        if (!entry.done) {
          try {
            await runEntryUnlisten(entry, 2);
          } catch (error) {
            firstError = error;
          }
        }
        if (!eventDeactivated) {
          if (!lifecycle.isLatestListenerSeq(event, listenerSeq)) {
            eventDeactivated = true;
          } else {
            try {
              await deactivateEventSerialized(
                adapters,
                event,
                lifecycle,
                listenerSeq,
              );
              eventDeactivated = true;
            } catch (error) {
              firstError ??= error;
            }
          }
        }
        if (firstError !== undefined) throw firstError;
      })();
      inFlightUnregister = attempt;
      try {
        await attempt;
      } finally {
        if (inFlightUnregister === attempt) inFlightUnregister = undefined;
      }
    },
  };
}

async function deactivateEventSerialized(
  adapters: ProductMobilePushTauriAdapters,
  event: PushEventName,
  lifecycle: {
    readonly isLatestListenerSeq: (event: PushEventName, seq: number) => boolean;
    readonly enqueueEventTransition: <T>(
      event: PushEventName,
      work: () => Promise<T>,
    ) => Promise<T>;
  },
  listenerSeq: number,
): Promise<void> {
  await lifecycle.enqueueEventTransition(event, async () => {
    await deactivateEventWithRetry(adapters, event, () =>
      lifecycle.isLatestListenerSeq(event, listenerSeq),
    );
  });
}

async function deactivateEventWithRetry(
  adapters: ProductMobilePushTauriAdapters,
  event: PushEventName,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!shouldContinue()) {
      return;
    }
    try {
      await setEventActive(adapters, event, false);
      return;
    } catch (error) {
      lastError = error;
      if (!shouldContinue()) {
        return;
      }
    }
  }
  throw lastError;
}

async function setEventActive(
  adapters: ProductMobilePushTauriAdapters,
  event: PushEventName,
  active: boolean,
): Promise<void> {
  await adapters.invoke(
    `${COMMAND_PREFIX}${active ? "activate_event" : "deactivate_event"}`,
    { payload: { event } },
  );
}

function readGranted(value: unknown): boolean {
  if (value === true || value === "granted") return true;
  if (!isRecord(value)) return false;
  return value.granted === true || value.permission === "granted";
}

function readToken(value: unknown): TauriPushToken {
  if (!isRecord(value))
    throw new Error("Native push token response is invalid.");
  const token = readNonEmptyString(value.token, 4096);
  if (!token) throw new Error("Native push token is missing.");
  if (value.provider !== "apns" && value.provider !== "fcm") {
    throw new Error("Native push provider is invalid.");
  }
  const environment = readNonEmptyString(value.environment, 64);
  if (!environment) throw new Error("Native push environment is missing.");
  return { token, provider: value.provider, environment };
}

function readNonEmptyString(
  value: unknown,
  maxLength: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= maxLength ? text : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
