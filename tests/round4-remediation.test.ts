import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import solid from "vite-plugin-solid";
import {
  createTauriMobilePushPluginAdapter,
  installTauriSafeGlobalFetch,
  type MobileSecureStore,
  type MobileSession,
} from "@takosjp/mobile-kit";
import type { YurucommuMobileHome } from "../src/api.ts";
import { createFeedHomeLoader } from "../src/feed-home-loader.ts";
import { createProductMobilePushPluginModule } from "../src/mobile-push.ts";
import { createNotificationController } from "../src/notification-controller.ts";
import { createPostEditController } from "../src/post-edit-controller.ts";
import { createPostEditRecoveryStore } from "../src/post-edit-recovery.ts";
import {
  createMobileMediaController,
  describeMobilePostMedia,
} from "../src/post-media.ts";
import { createProfileController } from "../src/profile-controller.ts";

const originalFetch = globalThis.fetch;
const cleanups: Array<() => void> = [];

let viteServer: ViteDevServer;
let viteScratch: string;
let createFeedRecoveryOutcomeReader: typeof import("../src/feed-screen.tsx").createFeedRecoveryOutcomeReader;

beforeAll(async () => {
  viteScratch = await mkdtemp(path.join(tmpdir(), "yuru-r4-feed-screen-"));
  viteServer = await createServer({
    configFile: false,
    root: new URL("..", import.meta.url).pathname,
    cacheDir: viteScratch,
    plugins: [solid({ ssr: true })],
    server: { middlewareMode: true, watch: null, hmr: false },
    ssr: { noExternal: ["@takosjp/mobile-kit"] },
  });
  const feedScreen = await viteServer.ssrLoadModule("/src/feed-screen.tsx");
  createFeedRecoveryOutcomeReader = feedScreen.createFeedRecoveryOutcomeReader;
});

afterAll(async () => {
  await viteServer?.close();
  if (viteScratch) await rm(viteScratch, { recursive: true, force: true });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const fn of cleanups.splice(0).reverse()) fn();
});

const baseSession: MobileSession = {
  product: "yurucommu",
  hostUrl: "https://commu.example",
  accessToken: "secret-r4-token",
  tokenType: "Bearer",
  createdAt: "2026-12-15T00:00:00Z",
};

const ownerApId = "https://commu.example/ap/users/alice";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function memorySecureStore(): MobileSecureStore & {
  entries: Map<string, string>;
} {
  const entries = new Map<string, string>();
  return {
    kind: "secure",
    entries,
    async get(key) {
      return entries.get(key);
    },
    async set(key, value) {
      entries.set(key, value);
    },
    async delete(key) {
      entries.delete(key);
    },
  };
}

function samplePost(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    ap_id: "https://commu.example/ap/posts/1",
    type: "Note",
    author: {
      ap_id: ownerApId,
      username: "alice@commu.example",
      preferred_username: "alice",
      name: "Alice",
      icon_url: null,
    },
    content: "A",
    summary: null,
    attachments: [],
    visibility: "public",
    community_ap_id: null,
    in_reply_to: null,
    like_count: 0,
    reply_count: 0,
    repost_count: 0,
    liked: false,
    reposted: false,
    bookmarked: false,
    edited_at: null,
    published: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

function sampleNotification(id: string) {
  return {
    id,
    type: "like",
    read: false,
    created_at: "2026-12-15T00:00:00Z",
    actor: {
      ap_id: "https://commu.example/ap/users/bob",
      preferred_username: "bob",
      name: "Bob",
      icon_url: null,
    },
    target_kind: "post",
    target_id: "https://commu.example/ap/posts/1",
  };
}

test("R4 #1 [P0]: native.ts installs routed Tauri global fetch and avoids iOS IPC recursion", async () => {
  const nativeSource = readFileSync(path.resolve("src/native.ts"), "utf8");
  expect(nativeSource).toContain("installTauriSafeGlobalFetch(tauriFetch)");
  expect(nativeSource).not.toContain("createTauriSafeFetch");
  expect(nativeSource).not.toMatch(/globalThis\.fetch\s*=/);

  const nativeCalls: string[] = [];
  const tauriCalls: Array<{ url: string; init?: Record<string, unknown> }> = [];
  const syntheticGlobal = {
    fetch: (async (input: RequestInfo | URL) => {
      nativeCalls.push(String(input));
      return new Response("native-ok", { status: 200 });
    }) as typeof fetch,
  };

  const installed = installTauriSafeGlobalFetch(
    async (input, init) => {
      tauriCalls.push({
        url: String(input),
        init: init as Record<string, unknown> | undefined,
      });
      return new Response("tauri-ok", { status: 200 });
    },
    { target: syntheticGlobal, baseHref: "tauri://localhost/" },
  );
  try {
    for (const internalUrl of [
      "ipc://localhost/plugin%3Amobile-push%7Cget_token",
      "http://ipc.localhost/plugin%3Astronghold%7Cinitialize",
      "https://ipc.localhost/plugin%3Astore%7Cload",
      "tauri://localhost/assets/index.js",
      "asset://localhost/brand/yurucommu.svg",
    ]) {
      const res = await syntheticGlobal.fetch(internalUrl);
      expect(await res.text()).toBe("native-ok");
    }
    expect(tauriCalls).toHaveLength(0);
    expect(nativeCalls).toHaveLength(5);

    const ext = await syntheticGlobal.fetch("https://commu.example/api/timeline", {
      redirect: "error",
    });
    expect(await ext.text()).toBe("tauri-ok");
    expect(tauriCalls).toHaveLength(1);
    expect(tauriCalls[0]?.url).toBe("https://commu.example/api/timeline");
    expect(tauriCalls[0]?.init?.maxRedirections).toBe(0);
  } finally {
    installed.restore();
  }
});

test("R4 #2 [P1+P2]: Android and iOS native push plugins enforce lifecycle, suppression, permission, and main-thread invariants", () => {
  const runtimeKt = readFileSync(
    path.resolve(
      "src-tauri/plugins/mobile-push/android/src/main/java/MobilePushRuntime.kt",
    ),
    "utf8",
  );
  const pluginKt = readFileSync(
    path.resolve(
      "src-tauri/plugins/mobile-push/android/src/main/java/MobilePushPlugin.kt",
    ),
    "utf8",
  );
  const pluginSwift = readFileSync(
    path.resolve(
      "src-tauri/plugins/mobile-push/ios/Sources/MobilePushPlugin.swift",
    ),
    "utf8",
  );

  // Android MobilePushRuntime.kt:
  // 1) activate() never resurrects a detached/superseded plugin
  const activateMatch = runtimeKt.match(
    /fun activate\([\s\S]*?\n    \}/,
  );
  expect(activateMatch).not.toBeNull();
  expect(activateMatch![0]).toContain("if (plugin !== current)");
  expect(activateMatch![0]).not.toContain("plugin = current");
  expect(activateMatch![0]).toContain("runOnMainThread");

  // 2) detach() preserves pendingEvents across Activity recreation
  const detachMatch = runtimeKt.match(/fun detach\([\s\S]*?\n    \}/);
  expect(detachMatch).not.toBeNull();
  const detachCode = detachMatch![0].replace(/\/\/.*$/gm, "");
  expect(detachCode).not.toContain("pendingEvents");

  // 3) disableRegistration() atomically clears pending/activated events and suppresses all 3 events
  const disableMatch = runtimeKt.match(
    /fun disableRegistration\([\s\S]*?\n    \}/,
  );
  expect(disableMatch).not.toBeNull();
  expect(disableMatch![0]).toContain("pendingEvents.clear()");
  expect(disableMatch![0]).toContain("pluginActivatedEvents.values.forEach");
  expect(disableMatch![0]).toContain("suppressedEvents.addAll(ALL_PUSH_EVENTS)");

  // 4) publish() marshals target selection + emit/enqueue onto Handler(Looper.getMainLooper())
  expect(runtimeKt).toContain("Handler(Looper.getMainLooper())");
  const publishMatch = runtimeKt.match(/fun publish\([\s\S]*?\n    \}/);
  expect(publishMatch).not.toBeNull();
  expect(publishMatch![0]).toContain("runOnMainThread");
  expect(publishMatch![0]).toContain("event in suppressedEvents");
  expect(publishMatch![0]).toContain("event in activatedEvents");

  // Android MobilePushPlugin.kt:
  // 5) < API 33 checks NotificationManagerCompat.areNotificationsEnabled(), >= API 33 binds activityResultRegistry on live Activity
  //    and retires abandoned pending permission requests on launcher replacement & releases destroyed Activities cleanly
  expect(pluginKt).toContain(
    "NotificationManagerCompat.from(liveActivity).areNotificationsEnabled()",
  );
  expect(pluginKt).toContain("componentActivity.activityResultRegistry.register(");
  expect(pluginKt).toContain("ActivityResultContracts.RequestPermission()");
  expect(pluginKt).toContain("Application.ActivityLifecycleCallbacks");
  expect(pluginKt).toContain("retirePermissionLauncher");
  expect(pluginKt).toContain("WeakReference<Activity>");
  expect(pluginKt).toContain("unregisterLifecycleCallbacks()");
  expect(pluginKt).not.toContain("requestPermissionForAlias");
  expect(pluginKt).toContain("MobilePushRuntime.activate(event, this)");
  expect(pluginKt).toContain('invoke.reject("Mobile push plugin is not attached.")');
  const bindMatch = pluginKt.match(
    /private fun bindPermissionLauncher\([\s\S]*?\n    \}/,
  );
  expect(bindMatch).not.toBeNull();
  expect(bindMatch![0]).toContain("permissionRequestInFlight = false");
  expect(bindMatch![0]).toContain("pendingPermissionInvokes.clear()");
  const destroyedMatch = pluginKt.match(
    /private fun handleDestroyedActivity\([\s\S]*?\n    \}/,
  );
  expect(destroyedMatch).not.toBeNull();
  expect(destroyedMatch![0]).toContain("val isCurrent = currentActivityRef.get() === destroyed");
  expect(destroyedMatch![0]).toContain("if (!isCurrent) return");
  expect(runtimeKt).toContain("WeakReference<MobilePushPlugin>");
  expect(runtimeKt).toContain("finalTeardown: Boolean = false");

  // iOS MobilePushPlugin.swift:
  // 6) unregister() clears ALL pending/activated events and suppresses allowedEvents
  const swiftUnregister = pluginSwift.match(
    /@objc public func unregister\([\s\S]*?\n    \}/,
  );
  expect(swiftUnregister).not.toBeNull();
  expect(swiftUnregister![0]).toContain("self.pendingEvents.removeAll()");
  expect(swiftUnregister![0]).toContain("self.activatedEvents.removeAll()");
  expect(swiftUnregister![0]).toContain(
    "self.suppressedEvents.formUnion(allowedEvents)",
  );

  // 7) willPresent suppresses foreground remote banners while signed out
  const willPresent = pluginSwift.match(
    /func userNotificationCenter\([\s\S]*?willPresent notification: UNNotification[\s\S]*?\n    \}/,
  );
  expect(willPresent).not.toBeNull();
  expect(willPresent![0]).toContain("isSessionPushSuppressed()");
  expect(willPresent![0]).toContain("completionHandler([])");
  expect(willPresent![0].indexOf("completionHandler([])")).toBeLessThan(
    willPresent![0].indexOf("publishNotification("),
  );

  // 8) Listener registration, removal, and event delivery are synchronized & serialized onto DispatchQueue.main
  expect(pluginSwift).toContain("DispatchQueue.main.async(execute: work)");
  expect(pluginSwift).toContain("@objc(registerListener:completionHandler:)");
  expect(pluginSwift).toContain("@objc(removeListener:completionHandler:)");
  expect(pluginSwift).toContain("private var listenersByEvent: [String: [Channel]] = [:]");
  expect(pluginSwift).not.toContain("self.trigger(");
  const swiftPublish = pluginSwift.match(
    /private func publish\([\s\S]*?\n    \}/,
  );
  expect(swiftPublish).not.toBeNull();
  expect(swiftPublish![0]).toContain("runOnMain");
  expect(swiftPublish![0]).toContain("self.emitEvent(event, data: payload)");

  const swiftActivate = pluginSwift.match(
    /@objc public func activateEvent\([\s\S]*?\n    \}/,
  );
  expect(swiftActivate).not.toBeNull();
  expect(swiftActivate![0]).toContain("runOnMain");
  expect(swiftActivate![0]).toContain("self.suppressedEvents.remove(request.event)");
  expect(swiftActivate![0]).toContain("self.emitEvent(request.event, data: payload)");
});

test("R4 #3 [P1]: mobile-push sessionEpoch prevents late requestPermission/getToken/listener races after sign-out", async () => {
  // 1) Late requestPermission() after unregister() resolves { granted: false }, so adapter never calls getToken()
  const permGate = deferred<{ granted: boolean }>();
  const invokes: Array<{ command: string; payload?: unknown }> = [];
  const plugin1 = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName) => ({
      plugin: pluginName,
      event: eventName,
      channelId: 1,
      unregister: async () => {},
    }),
    invoke: async <T,>(command: string, args?: unknown) => {
      invokes.push({ command, payload: args });
      if (command === "plugin:mobile-push|request_permission") {
        return (await permGate.promise) as T;
      }
      if (command === "plugin:mobile-push|get_token") {
        return {
          token: "should-never-be-fetched",
          provider: "apns",
          environment: "production",
        } as T;
      }
      return undefined as T;
    },
  });
  const adapter = createTauriMobilePushPluginAdapter({ mobilePush: plugin1 });
  const requesting = adapter.register({
    product: "yurucommu",
    hostUrl: baseSession.hostUrl,
  });
  await plugin1.unregister!();
  permGate.resolve({ granted: true });
  const reg = await requesting;
  expect(reg).toBeUndefined();
  expect(invokes.map((c) => c.command)).not.toContain(
    "plugin:mobile-push|get_token",
  );

  // 1b) Sign-out in the gap AFTER requestPermission() already returned { granted: true } BEFORE getToken() runs never invokes native get_token
  const gapInvokes: string[] = [];
  const gapPlugin = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName) => ({
      plugin: pluginName,
      event: eventName,
      channelId: 1,
      unregister: async () => {},
    }),
    invoke: async <T,>(command: string) => {
      gapInvokes.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        return { granted: true } as T;
      }
      if (command === "plugin:mobile-push|get_token") {
        return {
          token: "must-never-be-acquired",
          provider: "apns",
          environment: "production",
        } as T;
      }
      return undefined as T;
    },
  });
  const gapAdapter = createTauriMobilePushPluginAdapter({
    mobilePush: {
      ...gapPlugin,
      async requestPermission() {
        const result = await gapPlugin.requestPermission();
        expect(result).toEqual({ granted: true });
        await gapPlugin.unregister!();
        return result;
      },
    },
  });
  await expect(
    gapAdapter.register({
      product: "yurucommu",
      hostUrl: baseSession.hostUrl,
    }),
  ).rejects.toThrow("sign-out");
  expect(gapInvokes).toEqual([
    "plugin:mobile-push|request_permission",
    "plugin:mobile-push|unregister",
  ]);

  // 2) Late getToken() after sign-out rejects AND triggers corrective native unregister when still signed out
  const tokenGate1 = deferred<unknown>();
  const invokes2: string[] = [];
  const plugin2 = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName) => ({
      plugin: pluginName,
      event: eventName,
      channelId: 1,
      unregister: async () => {},
    }),
    invoke: async <T,>(command: string) => {
      invokes2.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        return { granted: true } as T;
      }
      if (command === "plugin:mobile-push|get_token") {
        return (await tokenGate1.promise) as T;
      }
      return undefined as T;
    },
  });
  await plugin2.requestPermission();
  const pendingToken1 = plugin2.getToken();
  await plugin2.unregister!();
  tokenGate1.resolve({
    token: "stale-token",
    provider: "fcm",
    environment: "production",
  });
  await expect(pendingToken1).rejects.toThrow("sign-out");
  expect(
    invokes2.filter((cmd) => cmd === "plugin:mobile-push|unregister"),
  ).toHaveLength(2);

  // 3) Late getToken() after sign-out + NEW session activity rejects WITHOUT clobbering the new session
  const tokenGate2 = deferred<unknown>();
  const invokes3: string[] = [];
  let tokenCall = 0;
  const plugin3 = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName) => ({
      plugin: pluginName,
      event: eventName,
      channelId: 1,
      unregister: async () => {},
    }),
    invoke: async <T,>(command: string) => {
      invokes3.push(command);
      if (command === "plugin:mobile-push|request_permission") {
        return { granted: true } as T;
      }
      if (command === "plugin:mobile-push|get_token") {
        tokenCall += 1;
        if (tokenCall === 1) return (await tokenGate2.promise) as T;
        return {
          token: "new-session-token",
          provider: "fcm",
          environment: "production",
        } as T;
      }
      return undefined as T;
    },
  });
  await plugin3.requestPermission();
  const staleGet = plugin3.getToken();
  await plugin3.unregister!();
  // New session starts and acquires a token cleanly
  await plugin3.requestPermission();
  const freshToken = await plugin3.getToken();
  expect(freshToken).toEqual({
    token: "new-session-token",
    provider: "fcm",
    environment: "production",
  });
  tokenGate2.resolve({
    token: "old-session-token",
    provider: "fcm",
    environment: "production",
  });
  await expect(staleGet).rejects.toThrow("sign-out");
  expect(
    invokes3.filter((cmd) => cmd === "plugin:mobile-push|unregister"),
  ).toHaveLength(1);

  // 4) Intervening sign-out while addPluginListener is in flight unregisters late listener and skips activate_event
  const addEntered = deferred<void>();
  const addGate = deferred<void>();
  let lateUnlistenCount = 0;
  const invokes4: Array<{ command: string; payload?: unknown }> = [];
  const plugin4 = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName) => {
      addEntered.resolve();
      await addGate.promise;
      return {
        plugin: pluginName,
        event: eventName,
        channelId: 9,
        unregister: async () => {
          lateUnlistenCount += 1;
        },
      };
    },
    invoke: async <T,>(command: string, args?: unknown) => {
      invokes4.push({ command, payload: args });
      return undefined as T;
    },
  });
  const sub = plugin4.onNotificationReceived!(() => {});
  await addEntered.promise;
  await plugin4.unregister!();
  addGate.resolve();
  await sub;
  expect(lateUnlistenCount).toBe(1);
  expect(invokes4.map((c) => c.command)).not.toContain(
    "plugin:mobile-push|activate_event",
  );

  // 4b) Intervening sign-out while activate_event is in flight unregisters listener and restores suppression
  const actEntered = deferred<void>();
  const actGate = deferred<void>();
  let actUnlistenCount = 0;
  const invokes4b: string[] = [];
  const plugin4b = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName) => ({
      plugin: pluginName,
      event: eventName,
      channelId: 11,
      unregister: async () => {
        actUnlistenCount += 1;
      },
    }),
    invoke: async <T,>(command: string) => {
      invokes4b.push(command);
      if (command === "plugin:mobile-push|activate_event") {
        actEntered.resolve();
        await actGate.promise;
      }
      return undefined as T;
    },
  });
  const sub4b = plugin4b.onNotificationReceived!(() => {});
  await actEntered.promise;
  await plugin4b.unregister!();
  actGate.resolve();
  await sub4b;
  expect(actUnlistenCount).toBe(1);
  expect(invokes4b).toContain("plugin:mobile-push|deactivate_event");

  // 5) Stale listener.unregister() from session 1 cannot call deactivate_event after session 2 registers a listener
  const invokes5: string[] = [];
  const plugin5 = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName) => ({
      plugin: pluginName,
      event: eventName,
      channelId: 10,
      unregister: async () => {},
    }),
    invoke: async <T,>(command: string) => {
      invokes5.push(command);
      return undefined as T;
    },
  });
  const s1Listener = await plugin5.onNotificationTapped!(() => {});
  await plugin5.unregister!();
  const s2Listener = await plugin5.onNotificationTapped!(() => {});
  invokes5.length = 0;
  await s1Listener.unregister();
  expect(invokes5).not.toContain("plugin:mobile-push|deactivate_event");
  await s2Listener.unregister();
  expect(invokes5).toContain("plugin:mobile-push|deactivate_event");

  // 6) Overlapping listener teardown and replacement activation serialize so older deactivate_event completes BEFORE newer activate_event starts
  const deactStarted = deferred<void>();
  const deactRelease = deferred<void>();
  const order: string[] = [];
  const plugin6 = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName) => ({
      plugin: pluginName,
      event: eventName,
      channelId: 12,
      unregister: async () => {},
    }),
    invoke: async <T,>(command: string) => {
      if (command === "plugin:mobile-push|deactivate_event") {
        order.push("deactivate:start");
        deactStarted.resolve();
        await deactRelease.promise;
        order.push("deactivate:end");
      } else if (command === "plugin:mobile-push|activate_event") {
        order.push("activate");
      }
      return undefined as T;
    },
  });
  const firstListener = await plugin6.onNotificationReceived!(() => {});
  order.length = 0;
  const tearingDown = firstListener.unregister();
  await deactStarted.promise;
  // Replacement listener registers while older deactivate_event is still in flight
  const replacing = plugin6.onNotificationReceived!(() => {});
  await Promise.resolve();
  await Promise.resolve();
  // activate_event MUST NOT start until older deactivate_event finishes
  expect(order).toEqual(["deactivate:start"]);
  deactRelease.resolve();
  await Promise.all([tearingDown, replacing]);
  expect(order).toEqual(["deactivate:start", "deactivate:end", "activate"]);

  // 7) Failed replacement addPluginListener during concurrent teardown cannot prevent previous listener from deactivating native event
  const unlistenHold = deferred<void>();
  const unlistenStarted = deferred<void>();
  let addCalls7 = 0;
  const invokes7: string[] = [];
  const plugin7 = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName) => {
      addCalls7 += 1;
      if (addCalls7 === 2) {
        throw new Error("addPluginListener failed");
      }
      return {
        plugin: pluginName,
        event: eventName,
        channelId: 13,
        unregister: async () => {
          unlistenStarted.resolve();
          await unlistenHold.promise;
        },
      };
    },
    invoke: async <T,>(command: string) => {
      invokes7.push(command);
      return undefined as T;
    },
  });
  const l7 = await plugin7.onNotificationReceived!(() => {});
  invokes7.length = 0;
  const tearing7 = l7.unregister();
  await unlistenStarted.promise;
  await expect(plugin7.onNotificationReceived!(() => {})).rejects.toThrow(
    "addPluginListener failed",
  );
  unlistenHold.resolve();
  await tearing7;
  expect(invokes7).toContain("plugin:mobile-push|deactivate_event");
});

test("R4 #4 [P1]: post-edit-controller preserves reverted newer draft A after uncertain B PATCH across warm reload, cold restore, and delayed PATCH", async () => {
  const postId = "https://commu.example/ap/posts/r4-edit";
  const store = memorySecureStore();
  const recovery = () =>
    createPostEditRecoveryStore({
      store,
      scope: {
        product: "yurucommu",
        hostUrl: baseSession.hostUrl,
        actorApId: ownerApId,
        postApId: postId,
        view: "post",
      },
    });

  let serverContent = "A";
  let patchStarted = false;
  const patchGate = deferred<Response>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/auth/me")) {
      return Response.json({ actor: { ap_id: ownerApId } });
    }
    if (init?.method === "PATCH") {
      patchStarted = true;
      serverContent = "B";
      return patchGate.promise;
    }
    return Response.json({
      post: samplePost({ ap_id: postId, content: serverContent }),
    });
  }) as unknown as typeof fetch;

  const c1 = createPostEditController({
    session: baseSession,
    postId,
    authorId: ownerApId,
    recovery,
  });
  cleanups.push(c1.dispose);
  await c1.show();
  expect(c1.getState().draft.content).toBe("A");

  // Edit A -> B and submit
  c1.setField("content", "B");
  const saving = c1.save();
  for (let i = 0; i < 40 && !patchStarted; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(patchStarted).toBe(true);

  // While PATCH B is in flight, user edits back B -> A
  c1.setField("content", "A");

  // PATCH ACK fails (uncertain response even though server applied B)
  patchGate.reject(new Error("network drop"));
  await saving;
  expect(c1.getState().uncertain).toBe(true);
  expect(c1.getState().draft.content).toBe("A");

  // Warm reload MUST preserve newer draft A (must NOT revert to B!)
  await c1.reload();
  expect(c1.getState().draft.content).toBe("A");
  expect(c1.getState().base?.content).toBe("B");
  expect(c1.getState().dirty).toBe(true);
  await c1.flushRecovery();

  // Cold restore when server already has B MUST preserve newer draft A
  const c2 = createPostEditController({
    session: baseSession,
    postId,
    authorId: ownerApId,
    recovery,
  });
  cleanups.push(c2.dispose);
  await c2.show();
  expect(c2.getState().draft.content).toBe("A");
  expect(c2.getState().base?.content).toBe("B");
  expect(c2.getState().dirty).toBe(true);

  // Cold restore BEFORE delayed PATCH lands (server still has A), then PATCH lands (server -> B), then warm reload MUST STILL preserve A
  serverContent = "A";
  const c3 = createPostEditController({
    session: baseSession,
    postId,
    authorId: ownerApId,
    recovery,
  });
  cleanups.push(c3.dispose);
  await c3.show();
  expect(c3.getState().draft.content).toBe("A");
  serverContent = "B";
  await c3.reload();
  expect(c3.getState().draft.content).toBe("A");
  expect(c3.getState().base?.content).toBe("B");
  expect(c3.getState().dirty).toBe(true);
});

test("R4 #5a [P2]: pausing post-edit save during pre-dispatch flush or preflight GET never sets uncertain=true or keeps attempted", async () => {
  const postId = "https://commu.example/ap/posts/r4-predispatch";
  const store = memorySecureStore();
  const basePort = createPostEditRecoveryStore({
    store,
    scope: {
      product: "yurucommu",
      hostUrl: baseSession.hostUrl,
      actorApId: ownerApId,
      postApId: postId,
      view: "post",
    },
  });

  // 1) pause() interrupts pre-dispatch recovery flush BEFORE onDispatch
  const flushEntered = deferred<void>();
  const flushRelease = deferred<void>();
  let holdFirstSave = true;
  let patchCount = 0;
  const wrappedPort = {
    ...basePort,
    async save(data: Parameters<typeof basePort.save>[0]) {
      if (holdFirstSave) {
        holdFirstSave = false;
        flushEntered.resolve();
        await flushRelease.promise;
      }
      return basePort.save(data);
    },
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PATCH") {
      patchCount += 1;
      throw new Error("PATCH must not fire");
    }
    if (url.endsWith("/api/auth/me")) {
      return Response.json({ actor: { ap_id: ownerApId } });
    }
    return Response.json({ post: samplePost({ ap_id: postId, content: "Initial" }) });
  }) as unknown as typeof fetch;

  const c1 = createPostEditController({
    session: baseSession,
    postId,
    authorId: ownerApId,
    recovery: () => wrappedPort,
  });
  cleanups.push(c1.dispose);
  await c1.show();
  c1.setField("content", "Draft before pre-dispatch pause");
  const saving1 = c1.save();
  await flushEntered.promise;
  c1.pause();
  expect(c1.getState().uncertain).toBe(false);
  expect(c1.getState().recovery?.attempted).toBeUndefined();
  flushRelease.resolve();
  await saving1;
  await c1.flushRecovery();
  expect(patchCount).toBe(0);
  const storedAfterFlushPause = await basePort.load();
  expect(storedAfterFlushPause?.draft.content).toBe(
    "Draft before pre-dispatch pause",
  );
  expect(storedAfterFlushPause?.attempted).toBeUndefined();

  // 2) pause() interrupts preflight GET /api/auth/me BEFORE onDispatch
  const authGate = deferred<Response>();
  let blockAuth = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PATCH") {
      patchCount += 1;
      throw new Error("PATCH must not fire");
    }
    if (url.endsWith("/api/auth/me")) {
      if (blockAuth) return authGate.promise;
      return Response.json({ actor: { ap_id: ownerApId } });
    }
    return Response.json({ post: samplePost({ ap_id: postId, content: "Initial" }) });
  }) as unknown as typeof fetch;

  const c2 = createPostEditController({
    session: baseSession,
    postId,
    authorId: ownerApId,
    recovery: () => basePort,
  });
  cleanups.push(c2.dispose);
  await c2.show();
  blockAuth = true;
  const saving2 = c2.save();
  await new Promise((r) => setTimeout(r, 15));
  c2.pause();
  expect(c2.getState().uncertain).toBe(false);
  expect(c2.getState().recovery?.attempted).toBeUndefined();
  authGate.resolve(new Response("aborted", { status: 503 }));
  await saving2;
  await new Promise((r) => setTimeout(r, 15));
  expect(patchCount).toBe(0);
  expect((await basePort.load())?.attempted).toBeUndefined();
});

test("R4 #5b [P2]: feed recovery read routes through home loader and requires published matching-actor home", async () => {
  const feedScreenSource = readFileSync(
    path.resolve("src/feed-screen.tsx"),
    "utf8",
  );
  expect(feedScreenSource).not.toContain("await loadHome(");

  const makeHome = (actorId: string, body: string): YurucommuMobileHome => ({
    actor: {
      ap_id: actorId,
      preferred_username: "alice",
      name: "Alice",
      icon_url: null,
      following_count: 1,
    },
    posts: [samplePost({ content: body }) as unknown as YurucommuMobileHome["posts"][number]],
    unread: 0,
    timeline: { hasMore: false, nextCursor: null },
  });

  // 1) Starting from undefined published home (after prior refresh failure), loader publishes matching-actor home
  let publishedHome: YurucommuMobileHome | undefined;
  let pagerHome: YurucommuMobileHome | undefined;
  let serverActor = ownerApId;
  const loader = createFeedHomeLoader({
    loadHome: async () => makeHome(serverActor, "Recovered post"),
  });
  const release = loader.mount(
    { session: baseSession, home: undefined },
    (snapshot) => {
      publishedHome = snapshot.home;
    },
  );
  cleanups.push(release);

  const reader = createFeedRecoveryOutcomeReader({
    getSession: () => baseSession,
    getHome: () => publishedHome,
    getExpectedActor: () => ownerApId,
    readRecoveryHome: async (selected) => await loader.load(selected),
    refreshHome: async () => {},
    onPublishedHome: (_selected, home) => {
      pagerHome = home;
    },
  });

  expect(publishedHome).toBeUndefined();
  await reader();
  expect(publishedHome?.actor.ap_id).toBe(ownerApId);
  expect(pagerHome?.actor.ap_id).toBe(ownerApId);

  // 2) If readRecoveryHome returns a home WITHOUT publishing props.home (stays undefined), reader rejects
  let unpublishedHome: YurucommuMobileHome | undefined;
  let unpublishedPagerCalls = 0;
  const unpublishedReader = createFeedRecoveryOutcomeReader({
    getSession: () => baseSession,
    getHome: () => unpublishedHome,
    getExpectedActor: () => ownerApId,
    readRecoveryHome: async () => makeHome(ownerApId, "Bypassed loader"),
    refreshHome: async () => {},
    onPublishedHome: () => {
      unpublishedPagerCalls += 1;
    },
  });
  await expect(unpublishedReader()).rejects.toThrow("本人を確認できませんでした");
  expect(unpublishedPagerCalls).toBe(0);

  // 2b) If props.home already held an older matching-actor home and the read returns undefined or fails to publish a fresh object, reader rejects
  const staleHome = makeHome(ownerApId, "Stale previous home");
  let stalePagerCalls = 0;
  const staleReader = createFeedRecoveryOutcomeReader({
    getSession: () => baseSession,
    getHome: () => staleHome,
    getExpectedActor: () => ownerApId,
    readRecoveryHome: async () => undefined,
    refreshHome: async () => {},
    onPublishedHome: () => {
      stalePagerCalls += 1;
    },
  });
  await expect(staleReader()).rejects.toThrow("本人を確認できませんでした");
  expect(stalePagerCalls).toBe(0);

  const unchangedHomeReader = createFeedRecoveryOutcomeReader({
    getSession: () => baseSession,
    getHome: () => staleHome,
    getExpectedActor: () => ownerApId,
    readRecoveryHome: async () => makeHome(ownerApId, "Loaded but not published"),
    refreshHome: async () => {},
    onPublishedHome: () => {
      stalePagerCalls += 1;
    },
  });
  await expect(unchangedHomeReader()).rejects.toThrow("本人を確認できませんでした");
  expect(stalePagerCalls).toBe(0);

  // Even a shallow copy of the stale previous home (not the freshly loaded home) must be rejected
  let currentCopyHome: YurucommuMobileHome = staleHome;
  const shallowCopyReader = createFeedRecoveryOutcomeReader({
    getSession: () => baseSession,
    getHome: () => currentCopyHome,
    getExpectedActor: () => ownerApId,
    readRecoveryHome: async () => {
      currentCopyHome = { ...staleHome };
      return makeHome(ownerApId, "Fresh posts never published");
    },
    refreshHome: async () => {},
    onPublishedHome: () => {
      stalePagerCalls += 1;
    },
  });
  await expect(shallowCopyReader()).rejects.toThrow("本人を確認できませんでした");
  expect(stalePagerCalls).toBe(0);

  // 3) If loader publishes a mismatched actor home, reader rejects and does not update pager
  serverActor = "https://commu.example/ap/users/bob";
  let mismatchPagerCalls = 0;
  const mismatchReader = createFeedRecoveryOutcomeReader({
    getSession: () => baseSession,
    getHome: () => publishedHome,
    getExpectedActor: () => ownerApId,
    readRecoveryHome: async (selected) => await loader.load(selected),
    refreshHome: async () => {},
    onPublishedHome: () => {
      mismatchPagerCalls += 1;
    },
  });
  await expect(mismatchReader()).rejects.toThrow("本人を確認できませんでした");
  expect(mismatchPagerCalls).toBe(0);
});

test("R4 #5c [P2]: notification-controller stops A -> B -> A pagination cursor cycles and resets on fresh open", async () => {
  let step = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const cursor = url.searchParams.get("before");
    step += 1;
    if (!cursor) {
      return Response.json({
        notifications: [sampleNotification(`n-first-${step}`)],
        has_more: true,
        next_cursor: "cursor-A",
      });
    }
    if (cursor === "cursor-A") {
      return Response.json({
        notifications: [sampleNotification(`n-a-${step}`)],
        has_more: true,
        next_cursor: "cursor-B",
      });
    }
    if (cursor === "cursor-B") {
      // Cycle back to cursor-A!
      return Response.json({
        notifications: [sampleNotification(`n-b-${step}`)],
        has_more: true,
        next_cursor: "cursor-A",
      });
    }
    throw new Error(`Unexpected cursor ${cursor}`);
  }) as unknown as typeof fetch;

  const nav = createNotificationController({ session: baseSession });
  cleanups.push(nav.dispose);

  await nav.openNotifications();
  expect(nav.getState().nextCursor).toBe("cursor-A");
  expect(nav.getState().error).toBe("");

  await nav.loadMore();
  expect(nav.getState().nextCursor).toBe("cursor-B");
  expect(nav.getState().error).toBe("");

  // A -> B -> A cycle must be rejected!
  await nav.loadMore();
  expect(nav.getState().error).toContain("通知の続きの位置が更新されませんでした");
  expect(nav.getState().nextCursor).toBe("cursor-B");

  // Fresh openNotifications() resets the consumed cursor Set so cursor-A works cleanly again
  await nav.openNotifications();
  expect(nav.getState().error).toBe("");
  expect(nav.getState().nextCursor).toBe("cursor-A");
  await nav.loadMore();
  expect(nav.getState().error).toBe("");
  expect(nav.getState().nextCursor).toBe("cursor-B");
});

test("R4 #5d [P2]: confirmed post-edit discard deletes persisted draft before navigation across post and profile controllers", async () => {
  const postA = "https://commu.example/ap/posts/discard-a";
  const postB = "https://commu.example/ap/posts/discard-b";
  const otherActor = "https://commu.example/ap/users/bob";
  const store = memorySecureStore();
  const recoveryFor = (postId: string, view: "post" | "profile" = "post") =>
    createPostEditRecoveryStore({
      store,
      scope: {
        product: "yurucommu",
        hostUrl: baseSession.hostUrl,
        actorApId: ownerApId,
        postApId: postId,
        view,
      },
    });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/auth/me")) {
      return Response.json({ actor: { ap_id: ownerApId } });
    }
    if (url.includes("/replies")) {
      return Response.json({ replies: [], has_more: false, next_cursor: null });
    }
    if (url.includes("/posts/discard-b") || url.includes(encodeURIComponent(postB))) {
      return Response.json({ post: samplePost({ ap_id: postB, content: "Post B" }) });
    }
    if (url.includes(encodeURIComponent(otherActor)) && url.endsWith("/posts")) {
      return Response.json({ posts: [], has_more: false, next_cursor: null });
    }
    if (url.includes(encodeURIComponent(otherActor))) {
      return Response.json({
        actor: {
          ap_id: otherActor,
          username: "bob@commu.example",
          preferred_username: "bob",
          name: "Bob",
          summary: null,
          icon_url: null,
          header_url: null,
          is_private: false,
          fields: [],
          follower_count: 0,
          following_count: 0,
          post_count: 0,
        },
      });
    }
    if (url.includes(encodeURIComponent(ownerApId)) && url.endsWith("/posts")) {
      return Response.json({ posts: [], has_more: false, next_cursor: null });
    }
    if (url.includes(encodeURIComponent(ownerApId))) {
      return Response.json({
        actor: {
          ap_id: ownerApId,
          username: "alice@commu.example",
          preferred_username: "alice",
          name: "Alice",
          summary: null,
          icon_url: null,
          header_url: null,
          is_private: false,
          fields: [],
          follower_count: 0,
          following_count: 0,
          post_count: 1,
        },
      });
    }
    return Response.json({ post: samplePost({ ap_id: postA, content: "Original A" }) });
  }) as unknown as typeof fetch;

  // 1) NotificationController navigating from Post A to Post B with confirmed discard (pending debounced draft)
  const nav = createNotificationController({
    session: baseSession,
    getActorId: () => ownerApId,
    postEditRecovery: (id) => recoveryFor(id, "post"),
    confirmDiscardPostEdit: async () => true,
  });
  cleanups.push(nav.dispose);

  await nav.openPost(postA);
  await nav.editOwnPost();
  nav.getPostEditor()!.setField("content", "Unsaved debounced edit to discard");
  // Navigate immediately before 150ms debounce fires; dispose() must NOT flush this discarded draft!
  await nav.openPost(postB);
  expect(nav.getState().post?.ap_id).toBe(postB);
  await new Promise((r) => setTimeout(r, 20));
  expect(await recoveryFor(postA, "post").load()).toBeNull();

  // Reopen Post A -> must load clean canonical content, not resurrected discarded draft
  await nav.openPost(postA);
  await nav.editOwnPost();
  expect(nav.getPostEditor()!.getState().draft.content).toBe("Original A");

  // Also test when draft WAS already flushed to storage before confirmed discard
  nav.getPostEditor()!.setField("content", "Persisted edit to discard");
  await nav.getPostEditor()!.flushRecovery();
  expect((await recoveryFor(postA, "post").load())?.draft.content).toBe(
    "Persisted edit to discard",
  );
  await nav.openPost(postB);
  expect(nav.getState().post?.ap_id).toBe(postB);
  expect(await recoveryFor(postA, "post").load()).toBeNull();

  // 2) ProfileController switching from Alice to Bob with confirmed post-edit discard
  const profiles = createProfileController({
    session: baseSession,
    getActorId: () => ownerApId,
    postEditRecovery: (id) => recoveryFor(id, "profile"),
    confirmDiscardPostEdit: async () => true,
  });
  cleanups.push(profiles.dispose);

  await profiles.open(ownerApId);
  await profiles.getPostController().openPost(postA);
  await profiles.getPostController().editOwnPost();
  profiles
    .getPostController()
    .getPostEditor()!
    .setField("content", "Profile post edit to discard");
  await profiles.getPostController().getPostEditor()!.flushRecovery();
  expect((await recoveryFor(postA, "profile").load())?.draft.content).toBe(
    "Profile post edit to discard",
  );
  expect(await profiles.open(otherActor)).toBe(true);
  expect(profiles.getState().actor?.ap_id).toBe(otherActor);
  expect(await recoveryFor(postA, "profile").load()).toBeNull();

  // 3) When an uncertain attempted PATCH B exists alongside newer draft C, discardDraft keeps attempted B without manufacturing a rollback draft A
  const uncertainPort = recoveryFor(postA, "post");
  await uncertainPort.save({
    base: { content: "Original A", summary: "" },
    draft: { content: "Newer draft to discard", summary: "" },
    attempted: {
      draft: { content: "Uncertain PATCH", summary: "" },
      patch: { content: "Uncertain PATCH" },
    },
  });
  const uncertainEditor = createPostEditController({
    session: baseSession,
    postId: postA,
    authorId: ownerApId,
    recovery: () => uncertainPort,
  });
  cleanups.push(uncertainEditor.dispose);
  await uncertainEditor.show();
  expect(uncertainEditor.getState().draft.content).toBe("Newer draft to discard");
  expect(await uncertainEditor.discardDraft()).toBe(true);
  const storedUncertain = await uncertainPort.load();
  expect(storedUncertain?.draft.content).toBe("Uncertain PATCH");
  expect(storedUncertain?.attempted?.patch).toEqual({
    content: "Uncertain PATCH",
  });
  uncertainEditor.dispose();

  // Reopen when server applied "Uncertain PATCH" -> confirming recovery MUST leave dirty=false, canSave=false (no rollback to A!)
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/auth/me")) {
      return Response.json({ actor: { ap_id: ownerApId } });
    }
    return Response.json({
      post: samplePost({ ap_id: postA, content: "Uncertain PATCH" }),
    });
  }) as unknown as typeof fetch;
  try {
    const reopened = createPostEditController({
      session: baseSession,
      postId: postA,
      authorId: ownerApId,
      recovery: () => uncertainPort,
    });
    cleanups.push(reopened.dispose);
    await reopened.show();
    await reopened.reload();
    await reopened.confirmRecoveryReview();
    expect(reopened.getState().base?.content).toBe("Uncertain PATCH");
    expect(reopened.getState().draft.content).toBe("Uncertain PATCH");
    expect(reopened.getState().dirty).toBe(false);
    expect(reopened.getState().canSave).toBe(false);
  } finally {
    globalThis.fetch = prevFetch;
  }

  // 3b) Summary-only uncertain PATCH with excluded whitespace content edit must NOT manufacture a rollback for independently updated server content
  const partialPort = recoveryFor(postB, "post");
  await partialPort.save({
    base: { content: "Original B", summary: "" },
    draft: { content: " Original B ", summary: "Newer CW draft" },
    attempted: {
      draft: { content: " Original B ", summary: "CW" },
      patch: { summary: "CW" },
    },
  });
  const partialPrevFetch = globalThis.fetch;
  let partialServerContent = "Original B";
  let partialServerSummary: string | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/auth/me")) {
      return Response.json({ actor: { ap_id: ownerApId } });
    }
    return Response.json({
      post: samplePost({
        ap_id: postB,
        content: partialServerContent,
        summary: partialServerSummary,
      }),
    });
  }) as unknown as typeof fetch;
  try {
    const partialEditor = createPostEditController({
      session: baseSession,
      postId: postB,
      authorId: ownerApId,
      recovery: () => partialPort,
    });
    cleanups.push(partialEditor.dispose);
    await partialEditor.show();
    expect(await partialEditor.discardDraft()).toBe(true);
    partialEditor.dispose();

    // Server applies summary="CW" AND an independent writer updates content="Server Remote Edit"
    partialServerContent = "Server Remote Edit";
    partialServerSummary = "CW";
    const reopenedPartial = createPostEditController({
      session: baseSession,
      postId: postB,
      authorId: ownerApId,
      recovery: () => partialPort,
    });
    cleanups.push(reopenedPartial.dispose);
    await reopenedPartial.show();
    await reopenedPartial.reload();
    await reopenedPartial.confirmRecoveryReview();
    expect(reopenedPartial.getState().base?.content).toBe("Server Remote Edit");
    expect(reopenedPartial.getState().draft.content).toBe("Server Remote Edit");
    expect(reopenedPartial.getState().draft.summary).toBe("CW");
    expect(reopenedPartial.getState().dirty).toBe(false);
    expect(reopenedPartial.getState().canSave).toBe(false);
  } finally {
    globalThis.fetch = partialPrevFetch;
  }

  // 4) If an in-flight flush fails with invalid-data during discardDraft(), discardDraft() MUST return false and preserve local input
  const corruptStore = memorySecureStore();
  const corruptPort = createPostEditRecoveryStore({
    store: corruptStore,
    scope: {
      product: "yurucommu",
      hostUrl: baseSession.hostUrl,
      actorApId: ownerApId,
      postApId: postA,
      view: "post",
    },
  });
  const holdFlush = deferred<void>();
  const flushHit = deferred<void>();
  let corruptNextSave = false;
  const racingPort = {
    ...corruptPort,
    async save(data: Parameters<typeof corruptPort.save>[0]) {
      if (corruptNextSave) {
        corruptNextSave = false;
        flushHit.resolve();
        await holdFlush.promise;
        // Corrupt stored bytes before save validates existing record -> triggers invalid-data!
        for (const key of corruptStore.entries.keys()) {
          corruptStore.entries.set(key, "corrupt-json");
        }
      }
      return corruptPort.save(data);
    },
  };
  const invalidEditor = createPostEditController({
    session: baseSession,
    postId: postA,
    authorId: ownerApId,
    recovery: () => racingPort,
  });
  cleanups.push(invalidEditor.dispose);
  await invalidEditor.show();
  invalidEditor.setField("content", "First persisted draft");
  await invalidEditor.flushRecovery();
  invalidEditor.setField("content", "Second edit while flush corrupts");
  corruptNextSave = true;
  const inflightFlush = invalidEditor.flushRecovery();
  await flushHit.promise;
  const discarding = invalidEditor.discardDraft();
  holdFlush.resolve();
  await inflightFlush;
  expect(await discarding).toBe(false);
  expect(invalidEditor.getState().draft.content).toBe(
    "Second edit while flush corrupts",
  );
});

test("R4 #5e [P2]: post-media pause() revokes ready blob URLs and resets state to idle", async () => {
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  let fetchCount = 0;
  globalThis.fetch = (async () => {
    fetchCount += 1;
    return new Response(pngBytes, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }) as unknown as typeof fetch;

  const source = describeMobilePostMedia(
    [{ r2_key: "uploads/r4-ready.png", content_type: "image/png" }],
    baseSession.hostUrl,
  )[0]!;
  expect(source.kind).toBe("image");

  let active = true;
  const states: string[] = [];
  const media = createMobileMediaController({
    session: baseSession,
    source,
    isActive: () => active,
    onChange: (next) => states.push(next.phase),
  });
  cleanups.push(media.dispose);

  await media.load();
  const ready = media.getState();
  expect(ready.phase).toBe("ready");
  const blobUrl = ready.url!;
  expect(blobUrl.startsWith("blob:")).toBe(true);
  expect((await originalFetch(blobUrl)).ok).toBe(true);

  // Navigate away -> pause() must revoke the ready blob URL and reset state to idle
  active = false;
  media.pause();
  expect(media.getState()).toEqual({ phase: "idle" });
  expect(states.at(-1)).toBe("idle");
  await expect(originalFetch(blobUrl)).rejects.toThrow();

  // Returning to view and reloading fetches a fresh blob URL
  active = true;
  await media.load();
  expect(media.getState().phase).toBe("ready");
  expect(media.getState().url).not.toBe(blobUrl);
  expect(fetchCount).toBe(2);
});
