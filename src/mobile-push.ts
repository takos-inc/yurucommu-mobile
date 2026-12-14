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
      const result = await adapters.invoke<unknown>(
        `${COMMAND_PREFIX}request_permission`,
      );
      return { granted: readGranted(result) };
    },
    async getToken() {
      const result = await adapters.invoke<unknown>(
        `${COMMAND_PREFIX}get_token`,
      );
      return readToken(result);
    },
    async unregister() {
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
): Promise<{ readonly unregister: () => Promise<void> }> {
  await drainPendingUnlisteners();
  let active = true;
  const listener = await adapters.addPluginListener<Payload>(
    PLUGIN_NAME,
    event,
    (payload) => {
      if (active) handler(payload);
    },
  );
  const entry: PendingUnlistenEntry = { handle: listener, done: false };
  try {
    await setEventActive(adapters, event, true);
  } catch (error) {
    active = false;
    try {
      await runEntryUnlisten(entry, 2);
    } catch {
      // Retained in pendingUnlisteners by runEntryUnlisten.
      pendingUnlisteners.add(entry);
    }
    await deactivateEventWithRetry(adapters, event).catch(() => undefined);
    throw error;
  }

  let eventDeactivated = false;
  return {
    async unregister() {
      active = false;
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
        try {
          await deactivateEventWithRetry(adapters, event);
          eventDeactivated = true;
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
    },
  };
}

async function deactivateEventWithRetry(
  adapters: ProductMobilePushTauriAdapters,
  event: PushEventName,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await setEventActive(adapters, event, false);
      return;
    } catch (error) {
      lastError = error;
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
