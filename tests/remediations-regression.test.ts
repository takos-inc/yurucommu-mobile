import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { MobileSecureStore, MobileSession } from "@takosjp/mobile-kit";
import {
  createPost,
  createYurucommuMobileTransport,
  MobileCreatePostError,
  recordMobilePostLikeRead,
  setMobilePostBookmark,
  setMobilePostLike,
  uploadPostMedia,
} from "../src/api.ts";
import { createFeedController } from "../src/feed-controller.ts";
import { createFeedRecoveryStore } from "../src/feed-recovery.ts";
import { createProductMobilePushPluginModule } from "../src/mobile-push.ts";
import { createNotificationController } from "../src/notification-controller.ts";
import {
  buildMentionDraft,
  clampMobilePostDraft,
  MAX_MOBILE_POST_LENGTH,
} from "../src/post-composer-draft.ts";
import { deleteMobileOwnPost } from "../src/post-delete-api.ts";
import { saveMobilePostEdit } from "../src/post-edit-api.ts";
import { createPostEditController } from "../src/post-edit-controller.ts";
import {
  createPostLikeController,
  createPostLikeStore,
} from "../src/post-like-controller.ts";
import {
  createMobileMediaController,
  describeMobilePostMedia,
  loadMobileMediaBlob,
} from "../src/post-media.ts";
import { productAdapter } from "../src/product.ts";
import {
  MobileProfileEditError,
  saveMobileProfile,
} from "../src/profile-edit-api.ts";
import { createProfileEditController } from "../src/profile-edit-controller.ts";
import { setMobileProfileFollow } from "../src/profile-follow-api.ts";
import { createProfileFollowController } from "../src/profile-follow-controller.ts";
import { createProfileRecoveryStore } from "../src/profile-recovery.ts";

const originalFetch = globalThis.fetch;
const cleanups: Array<() => void> = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const fn of cleanups.splice(0).reverse()) fn();
});

const baseSession: MobileSession = {
  product: "yurucommu",
  hostUrl: "https://commu.example",
  accessToken: "secret-mobile-token",
  tokenType: "Bearer",
  createdAt: "2026-11-04T00:00:00Z",
};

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

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function samplePost(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    ap_id: "https://commu.example/ap/posts/1",
    type: "Note",
    author: {
      ap_id: "https://commu.example/ap/users/alice",
      username: "alice@commu.example",
      preferred_username: "alice",
      name: "Alice",
      icon_url: null,
    },
    content: "Hello world",
    summary: null,
    attachments: [],
    visibility: "public",
    community_ap_id: null,
    in_reply_to: null,
    like_count: 2,
    reply_count: 0,
    repost_count: 0,
    liked: false,
    reposted: false,
    bookmarked: false,
    edited_at: null,
    published: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function sampleActor(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    ap_id: "https://commu.example/ap/users/alice",
    username: "alice@commu.example",
    preferred_username: "alice",
    name: "Alice",
    summary: "Original bio",
    icon_url: null,
    header_url: null,
    is_private: 0,
    fields: [],
    follower_count: 10,
    following_count: 5,
    post_count: 3,
    ...overrides,
  };
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace(/^#/, "");
  const parts = [0, 2, 4].map(
    (i) => Number.parseInt(clean.slice(i, i + 2), 16) / 255,
  );
  const linear = parts.map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("P0-01: iOS MobilePushPlugin uses public API APNs detection and displays foreground pushes", () => {
  const swift = readFileSync(
    path.resolve(
      "src-tauri/plugins/mobile-push/ios/Sources/MobilePushPlugin.swift",
    ),
    "utf8",
  );
  expect(swift).not.toContain("SecTaskCreateFromSelf");
  expect(swift).not.toContain("SecTaskCopyValueForEntitlement");
  expect(swift).not.toContain("import Security");
  expect(swift).not.toContain("#if DEBUG");
  expect(swift).toContain(
    'forResource: "embedded", withExtension: "mobileprovision"',
  );
  expect(swift).toContain("PropertyListSerialization.propertyList");
  expect(swift).toContain('forInfoDictionaryKey: "TakosApnsEnvironment"');
  expect(swift).toContain("mapApnsEnvironment");
  const willPresentMatch = swift.match(
    /func userNotificationCenter\([\s\S]*?willPresent notification: UNNotification[\s\S]*?\n    \}/,
  );
  expect(willPresentMatch).not.toBeNull();
  const willPresentBody = willPresentMatch![0];
  expect(willPresentBody).toContain("UNPushNotificationTrigger.self");
  const triggerIndex = willPresentBody.indexOf("UNPushNotificationTrigger.self");
  const completionIndex = willPresentBody.indexOf(
    "completionHandler([.banner, .list, .sound, .badge])",
    triggerIndex,
  );
  const returnIndex = willPresentBody.indexOf("return", completionIndex);
  const forwardedIndex = willPresentBody.indexOf("forwardedDelegate");
  expect(triggerIndex).toBeGreaterThanOrEqual(0);
  expect(completionIndex).toBeGreaterThan(triggerIndex);
  expect(returnIndex).toBeGreaterThan(completionIndex);
  expect(forwardedIndex).toBeGreaterThan(returnIndex);
});

test("P0-04: all 18 iOS AppIcon PNGs are strictly opaque RGB (colorType=2) with no tRNS chunk", () => {
  const iosDir = path.resolve("src-tauri/icons/ios");
  const files = readdirSync(iosDir)
    .filter((name) => name.endsWith(".png"))
    .sort();
  expect(files.length).toBe(18);
  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  for (const file of files) {
    const buf = readFileSync(path.join(iosDir, file));
    expect(buf.subarray(0, 8).equals(pngSig)).toBe(true);
    expect(buf[25]).toBe(2);
    let offset = 8;
    let hasTrns = false;
    while (offset + 12 <= buf.length) {
      const len = buf.readUInt32BE(offset);
      const type = buf.toString("ascii", offset + 4, offset + 8);
      if (type === "tRNS") hasTrns = true;
      offset += 12 + len;
    }
    expect(hasTrns).toBe(false);
  }
});

test("P0-05: native.ts wires installTauriSafeGlobalFetch and biometric.checkStatus", () => {
  const nativeSource = readFileSync(path.resolve("src/native.ts"), "utf8");
  expect(nativeSource).toContain("installTauriSafeGlobalFetch");
  expect(nativeSource).toContain("installTauriSafeGlobalFetch(tauriFetch)");
  expect(nativeSource).not.toMatch(/globalThis\.fetch\s*=/);
  expect(nativeSource).toContain("checkStatus");
});

test("P0-05: authenticated API endpoints enforce maxRedirections=0 and reject 3xx redirects", async () => {
  const seenInits: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (
    _input: string | URL | Request,
    init?: RequestInit,
  ) => {
    seenInits.push((init ?? {}) as Record<string, unknown>);
    return new Response(null, {
      status: 302,
      headers: { location: "https://evil.example/steal" },
    });
  }) as unknown as typeof fetch;

  const signal = new AbortController().signal;
  const media = describeMobilePostMedia(
    [{ r2_key: "uploads/a.png", content_type: "image/png" }],
    baseSession.hostUrl,
  )[0]!;
  expect(media.kind).toBe("image");

  await expect(createPost(baseSession, "hi", "public")).rejects.toThrow(
    "redirect",
  );
  await expect(
    uploadPostMedia(
      baseSession,
      new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "a.png", {
        type: "image/png",
      }),
      signal,
    ),
  ).rejects.toThrow("redirect");
  await expect(
    setMobilePostLike(baseSession, "https://commu.example/ap/posts/1", true),
  ).rejects.toThrow("redirect");
  await expect(
    setMobilePostBookmark(
      baseSession,
      "https://commu.example/ap/posts/1",
      true,
    ),
  ).rejects.toThrow("redirect");
  if (media.kind !== "unavailable") {
    await expect(
      loadMobileMediaBlob(baseSession, media, signal),
    ).rejects.toThrow("redirect");
  }
  await expect(
    setMobileProfileFollow(
      baseSession,
      "https://commu.example/ap/users/bob",
      true,
    ),
  ).rejects.toThrow("redirect");
  await expect(
    saveMobileProfile(baseSession, "https://commu.example/ap/users/alice", {
      name: "New",
    }),
  ).rejects.toThrow("redirect");
  const editableBase = recordMobilePostLikeRead(
    {
      ap_id: "https://commu.example/ap/posts/1",
      authorId: "https://commu.example/ap/users/alice",
      content: "old",
      summary: null,
      edited_at: null,
      readStartedAt: 1000,
    },
    baseSession,
    1000,
  );
  await expect(
    saveMobilePostEdit(baseSession, editableBase, { content: "new" }),
  ).rejects.toThrow("redirect");
  await expect(
    deleteMobileOwnPost(
      baseSession,
      "https://commu.example/ap/posts/1",
      "https://commu.example/ap/users/alice",
    ),
  ).rejects.toThrow("redirect");

  expect(seenInits.length).toBe(9);
  for (const init of seenInits) {
    expect(init.redirect).toBe("error");
    expect(init.maxRedirections).toBe(0);
    expect(init.credentials).toBe("omit");
  }
});

test("P1-08, P1-12, P2-Firebase/BoM, P2-CSP: native Android/iOS hardening and tauri.conf.json", () => {
  const gradle = readFileSync(
    path.resolve("src-tauri/plugins/mobile-push/android/build.gradle.kts"),
    "utf8",
  );
  expect(gradle).toContain("firebase-bom:34.19.0");
  expect(gradle).toContain("androidx.appcompat:appcompat:1.7.1");

  const runtimeKt = readFileSync(
    path.resolve(
      "src-tauri/plugins/mobile-push/android/src/main/java/MobilePushRuntime.kt",
    ),
    "utf8",
  );
  expect(runtimeKt).toContain(
    "WeakHashMap<MobilePushPlugin, MutableSet<String>>",
  );
  expect(runtimeKt).toContain("if (plugin !== current) return");

  const pluginKt = readFileSync(
    path.resolve(
      "src-tauri/plugins/mobile-push/android/src/main/java/MobilePushPlugin.kt",
    ),
    "utf8",
  );
  expect(pluginKt).toContain("FirebaseApp.getApps(applicationContext).isNotEmpty()");
  expect(pluginKt).toContain("if (!isFirebaseInitialized())");
  expect(pluginKt).toContain("catch (_: IllegalStateException)");
  expect(pluginKt.indexOf("if (!isFirebaseInitialized())")).toBeLessThan(
    pluginKt.indexOf("mainHandler.postDelayed"),
  );

  const tauriConf = JSON.parse(
    readFileSync(path.resolve("src-tauri/tauri.conf.json"), "utf8"),
  ) as {
    app: { security: { csp: string } };
    bundle: { iOS?: { minimumSystemVersion?: string } };
  };
  expect(tauriConf.bundle.iOS?.minimumSystemVersion).toBe("15.4");
  expect(tauriConf.app.security.csp).not.toContain("http://localhost");
  expect(tauriConf.app.security.csp).not.toContain("http://127.0.0.1");
});

test("P1-YC1: immediate Back navigation flushes debounced draft synchronously to storage", async () => {
  const store = memorySecureStore();
  const recovery = createFeedRecoveryStore({
    store,
    scope: {
      product: "yurucommu",
      hostUrl: baseSession.hostUrl,
      actorApId: "https://commu.example/ap/users/alice",
    },
  });
  const feed = createFeedController({
    session: baseSession,
    recovery,
    refreshHome: async () => {},
  });
  cleanups.push(feed.dispose);
  await feed.restoreRecovery();
  feed.setDraft("Draft typed right before Back");
  feed.pause();
  await Promise.resolve();
  await Promise.resolve();

  const recreated = createFeedController({
    session: baseSession,
    recovery,
    refreshHome: async () => {},
  });
  cleanups.push(recreated.dispose);
  await recreated.restoreRecovery();
  expect(recreated.getState().content).toBe("Draft typed right before Back");
});

test("P1-YC2: confirmed discard deletes persisted reply draft without resurrecting it and preserves uncertain send", async () => {
  const store = memorySecureStore();
  const scopeFor = (parentId: string) =>
    createFeedRecoveryStore({
      store,
      scope: {
        product: "yurucommu",
        hostUrl: baseSession.hostUrl,
        actorApId: "https://commu.example/ap/users/alice",
        replyParentApId: parentId,
        replyView: "post",
      },
    });
  const postA = samplePost({
    ap_id: "https://commu.example/ap/posts/a",
    content: "Post A",
  });
  const postB = samplePost({
    ap_id: "https://commu.example/ap/posts/b",
    content: "Post B",
  });

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/replies")) {
      return Response.json({ replies: [], has_more: false, next_cursor: null });
    }
    if (url.includes(encodeURIComponent(postB.ap_id))) {
      return Response.json({ post: postB });
    }
    return Response.json({ post: postA });
  }) as unknown as typeof fetch;

  const nav = createNotificationController({
    session: baseSession,
    replyRecovery: (target) => scopeFor(target.apId),
    confirmDiscardReply: async () => true,
  });
  cleanups.push(nav.dispose);

  await nav.openPost(postA.ap_id);
  await nav.getReplyComposer()!.restoreRecovery();
  nav.getReplyComposer()!.setDraft("Discard me");
  await nav.getReplyComposer()!.flushRecovery();

  // Navigate to Post B with confirmed discard
  await nav.openPost(postB.ap_id);
  expect(nav.getState().post?.ap_id).toBe(postB.ap_id);

  // Returning to Post A must NOT resurrect the discarded draft
  await nav.openPost(postA.ap_id);
  await nav.getReplyComposer()!.restoreRecovery();
  expect(nav.getReplyComposer()!.getState().content).toBe("");

  // When an uncertain send exists alongside newer draft text, discardDraft keeps uncertain send
  const recoveryA = scopeFor(postA.ap_id);
  const replyTarget = {
    apId: postA.ap_id,
    communityApId: null,
    visibility: "public" as const,
  };
  await recoveryA.save({
    content: "Newer draft",
    visibility: "public",
    attachments: [],
    reply: { target: replyTarget, audienceConfirmed: true },
    intent: {
      id: "intent-1",
      phase: "uncertain",
      content: "Original uncertain reply",
      visibility: "public",
      media: [],
      replyTo: replyTarget,
    },
  });
  const composer = createFeedController({
    session: baseSession,
    recovery: recoveryA,
    replyTo: replyTarget,
    refreshHome: async () => {},
  });
  cleanups.push(composer.dispose);
  await composer.restoreRecovery();
  expect(await composer.discardDraft()).toBe(true);
  const reloaded = await recoveryA.load();
  expect(reloaded?.content).toBe("");
  expect(reloaded?.intent?.phase).toBe("uncertain");
  expect(reloaded?.intent?.content).toBe("Original uncertain reply");
});

test("P1-YC3: in-flight profile save does not overwrite newer field edits even when reverted to prior base", async () => {
  const actorId = "https://commu.example/ap/users/alice";
  const putDeferred = deferred<Response>();
  let putCount = 0;

  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (url.endsWith("/api/auth/me")) {
      return Response.json({ actor: { ap_id: actorId } });
    }
    if (url.endsWith("/api/actors/me") && init?.method === "PUT") {
      putCount += 1;
      return putDeferred.promise;
    }
    if (url.includes("/api/actors/")) {
      return Response.json({
        actor:
          putCount === 0
            ? sampleActor()
            : sampleActor({ name: "Saved Name", summary: "Original bio" }),
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  }) as unknown as typeof fetch;

  const store = memorySecureStore();
  const controller = createProfileEditController({
    session: baseSession,
    recovery: () =>
      createProfileRecoveryStore({
        store,
        scope: {
          product: "yurucommu",
          hostUrl: baseSession.hostUrl,
          actorApId: actorId,
        },
      }),
  });
  cleanups.push(controller.dispose);
  await controller.show(actorId);

  controller.setField("name", "Saved Name");
  const saving = controller.save();
  for (let i = 0; i < 40 && putCount === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(putCount).toBe(1);

  // While PUT is in flight: edit summary AND revert name back to "Alice" (prior base value)
  controller.setField("summary", "New bio typed during save");
  controller.setField("name", "Alice");

  putDeferred.resolve(
    Response.json({
      success: true,
      actor: sampleActor({ name: "Saved Name", summary: "Original bio" }),
    }),
  );
  await saving;

  expect(controller.getState().draft.name).toBe("Alice");
  expect(controller.getState().draft.summary).toBe("New bio typed during save");
  expect(controller.getState().dirty).toBe(true);
});

test("P1-YC4: preflight GET failure returns not_applied and never creates false uncertain records", async () => {
  const store = memorySecureStore();
  const replyTarget = {
    apId: "https://commu.example/ap/posts/parent",
    communityApId: null,
    visibility: "direct" as const,
  };

  // 1) Direct reply createPost preflight GET /api/actors/:mention failure
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (init?.method === "POST") {
      throw new Error("POST must never be called after preflight failure");
    }
    if (url.endsWith("/api/auth/me")) {
      return Response.json({ actor: sampleActor() });
    }
    if (url.includes("/api/actors/")) {
      return new Response("Server error", { status: 503 });
    }
    throw new Error(`Unexpected fetch ${url}`);
  }) as unknown as typeof fetch;

  let caughtPostError: unknown;
  try {
    await createPost(
      baseSession,
      "@bob direct reply",
      "direct",
      [],
      undefined,
      replyTarget,
    );
  } catch (err) {
    caughtPostError = err;
  }
  expect(caughtPostError).toBeInstanceOf(MobileCreatePostError);
  expect((caughtPostError as MobileCreatePostError).outcome).toBe("not_applied");

  const feedRecovery = createFeedRecoveryStore({
    store,
    scope: {
      product: "yurucommu",
      hostUrl: baseSession.hostUrl,
      actorApId: "https://commu.example/ap/users/alice",
      replyParentApId: replyTarget.apId,
      replyView: "post",
    },
  });
  const feed = createFeedController({
    session: baseSession,
    recovery: feedRecovery,
    replyTo: replyTarget,
    refreshHome: async () => {},
  });
  cleanups.push(feed.dispose);
  await feed.restoreRecovery();
  feed.setDraft("@bob hello");
  await feed.submit();
  expect(feed.getState().error).not.toBe("");
  expect(feed.getState().recovery?.intent).toBeUndefined();
  expect((await feedRecovery.load())?.intent).toBeUndefined();

  // 2) Profile edit preflight GET /api/auth/me failure
  const actorId = "https://commu.example/ap/users/alice";
  let authMeFail = false;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (init?.method === "PUT") {
      throw new Error("PUT must never be called after preflight failure");
    }
    if (url.endsWith("/api/auth/me")) {
      if (authMeFail) return new Response("Unavailable", { status: 503 });
      return Response.json({ actor: { ap_id: actorId } });
    }
    return Response.json({ actor: sampleActor() });
  }) as unknown as typeof fetch;

  const profileRecovery = createProfileRecoveryStore({
    store,
    scope: {
      product: "yurucommu",
      hostUrl: baseSession.hostUrl,
      actorApId: actorId,
    },
  });
  const profileEdit = createProfileEditController({
    session: baseSession,
    recovery: () => profileRecovery,
  });
  cleanups.push(profileEdit.dispose);
  await profileEdit.show(actorId);
  authMeFail = true;

  let caughtProfileErr: unknown;
  try {
    await saveMobileProfile(baseSession, actorId, { name: "Updated" });
  } catch (err) {
    caughtProfileErr = err;
  }
  expect(caughtProfileErr).toBeInstanceOf(MobileProfileEditError);
  expect((caughtProfileErr as MobileProfileEditError).outcome).toBe(
    "not_applied",
  );

  profileEdit.setField("name", "Updated");
  await profileEdit.save();
  expect(profileEdit.getState().uncertain).toBe(false);
  expect((await profileRecovery.load())?.attempted).toBeUndefined();
});

test("P1-YC5: openPost renders fetched post first even when replyRecovery throws and recovers on retry", async () => {
  const store = memorySecureStore();
  const post = samplePost({
    ap_id: "https://commu.example/ap/posts/yc5",
    content: "Canonical body",
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/replies")) {
      return Response.json({ replies: [], has_more: false, next_cursor: null });
    }
    return Response.json({ post });
  }) as unknown as typeof fetch;

  let recoveryReady = false;
  const nav = createNotificationController({
    session: baseSession,
    replyRecovery: (target) => {
      if (!recoveryReady) throw new Error("Recovery binding not ready yet");
      return createFeedRecoveryStore({
        store,
        scope: {
          product: "yurucommu",
          hostUrl: baseSession.hostUrl,
          actorApId: "https://commu.example/ap/users/alice",
          replyParentApId: target.apId,
          replyView: "post",
        },
      });
    },
  });
  cleanups.push(nav.dispose);

  await nav.openPost(post.ap_id);
  expect(nav.getState().page).toBe("post");
  expect(nav.getState().post?.content).toBe("Canonical body");
  expect(nav.getReplyComposer()).toBeUndefined();
  expect(nav.getState().replyRecoveryError).toContain(
    "Recovery binding not ready",
  );

  recoveryReady = true;
  nav.retryReplyRecovery();
  await nav.getReplyComposer()!.restoreRecovery();
  expect(nav.getState().replyRecoveryError).toBe("");
  expect(nav.getReplyComposer()?.getState().recovery?.ready).toBe(true);
});

test("P2-1, P2-2, P2-11: theme-color, Japanese typo fix, and WCAG AA dark-theme contrast", () => {
  const indexHtml = readFileSync(path.resolve("index.html"), "utf8");
  expect(indexHtml).toContain('name="theme-color" content="#0a0a0a"');
  expect(indexHtml).not.toContain("#ff7f6e");

  const mobileAppTsx = readFileSync(path.resolve("src/mobile-app.tsx"), "utf8");
  expect(mobileAppTsx).not.toContain("閉じします");
  expect(mobileAppTsx).toContain("閉じます");

  const stylesCss = readFileSync(path.resolve("src/styles.css"), "utf8");
  const subtleMatch = stylesCss.match(/--shell-subtle:\s*(#[0-9a-fA-F]{6})/);
  const accentTextMatch = stylesCss.match(/--accent-text:\s*(#[0-9a-fA-F]{6})/);
  expect(subtleMatch).not.toBeNull();
  expect(accentTextMatch).not.toBeNull();

  expect(contrastRatio(subtleMatch![1]!, "#1f1f1f")).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(subtleMatch![1]!, "#171717")).toBeGreaterThanOrEqual(4.5);
  expect(
    contrastRatio("#ffffff", productAdapter.accentColor!),
  ).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(accentTextMatch![1]!, "#1f1f1f")).toBeGreaterThanOrEqual(
    4.5,
  );
  expect(contrastRatio(accentTextMatch![1]!, "#171717")).toBeGreaterThanOrEqual(
    4.5,
  );
});

test("P2-3 & P2-4: post-mutation controllers surface mutation-specific refresh errors when refresh fails", async () => {
  // Feed post creation refresh error
  globalThis.fetch = (async () =>
    Response.json({
      post: { ap_id: "https://commu.example/ap/posts/new1" },
    })) as unknown as typeof fetch;
  const feed = createFeedController({
    session: baseSession,
    refreshHome: async () => {
      throw new Error("ホームの表示を更新できませんでした。");
    },
  });
  cleanups.push(feed.dispose);
  feed.setDraft("Created post");
  await feed.submit();
  expect(feed.getState().refreshError).toContain(
    "フィードを更新できませんでした",
  );

  // Post edit refresh error
  let postEdited = false;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (url.endsWith("/api/auth/me")) {
      return Response.json({ actor: { ap_id: "https://commu.example/ap/users/alice" } });
    }
    if (init?.method === "PATCH") {
      postEdited = true;
      return Response.json({
        success: true,
        post: { ...samplePost(), content: "Edited text", edited_at: "2026-01-01T00:01:00Z" },
      });
    }
    return Response.json({
      post: postEdited
        ? { ...samplePost(), content: "Edited text", edited_at: "2026-01-01T00:01:00Z" }
        : samplePost(),
    });
  }) as unknown as typeof fetch;
  const editController = createPostEditController({
    session: baseSession,
    postId: "https://commu.example/ap/posts/1",
    authorId: "https://commu.example/ap/users/alice",
    onSaved: async () => {
      throw new Error("refresh failed");
    },
  });
  cleanups.push(editController.dispose);
  await editController.show();
  editController.setField("content", "Edited text");
  await editController.save();
  expect(editController.getState().refreshError).toContain(
    "一覧を更新できませんでした",
  );

  // Profile follow refresh error
  let followed = false;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (url.endsWith("/api/auth/me")) {
      return Response.json({
        actor: { ap_id: "https://commu.example/ap/users/alice" },
      });
    }
    if (init?.method === "POST") {
      followed = true;
      return Response.json({ success: true, status: "accepted" });
    }
    return Response.json({
      actor: {
        ...sampleActor({
          ap_id: "https://commu.example/ap/users/bob",
          username: "bob@commu.example",
          preferred_username: "bob",
        }),
        is_following: followed,
        outgoing_follow_status: followed ? "accepted" : "none",
      },
    });
  }) as unknown as typeof fetch;
  const follow = createProfileFollowController({
    session: baseSession,
    actorId: "https://commu.example/ap/users/bob",
    onConfirmed: async () => {
      throw new Error("refresh failed");
    },
  });
  cleanups.push(follow.dispose);
  follow.setActive(true);
  for (let i = 0; i < 40 && follow.getState().busy; i += 1) {
    await new Promise((r) => setTimeout(r, 2));
  }
  await follow.change();
  expect(follow.getState().refreshError).toContain(
    "ホームの件数を更新できませんでした",
  );
});

test("P2-5: hiding post media while loading resets cleanly and reloads when reactivated", async () => {
  const firstFetch = deferred<Response>();
  let calls = 0;
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) return firstFetch.promise;
    return new Response(pngBytes, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }) as unknown as typeof fetch;

  let active = true;
  const source = describeMobilePostMedia(
    [{ r2_key: "uploads/test.png", content_type: "image/png" }],
    baseSession.hostUrl,
  )[0]!;
  expect(source.kind).toBe("image");

  const controller = createMobileMediaController({
    session: baseSession,
    source,
    isActive: () => active,
  });
  cleanups.push(controller.dispose);

  const firstLoad = controller.load();
  expect(controller.getState().phase).toBe("loading");

  active = false;
  controller.pause();
  expect(controller.getState().phase).toBe("idle");

  firstFetch.resolve(
    new Response(pngBytes, {
      status: 200,
      headers: { "content-type": "image/png" },
    }),
  );
  await firstLoad;
  expect(controller.getState().phase).toBe("idle");

  active = true;
  await controller.load();
  const readyState = controller.getState();
  expect(readyState.phase).toBe("ready");
  if (readyState.phase === "ready") {
    expect(readyState.url?.startsWith("blob:")).toBe(true);
  }
});

test("P2-6: pausing notification controller while reply recovery is loading resumes cleanly", async () => {
  const post = samplePost({ ap_id: "https://commu.example/ap/posts/p26" });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/replies")) {
      return Response.json({ replies: [], has_more: false, next_cursor: null });
    }
    return Response.json({ post });
  }) as unknown as typeof fetch;

  const firstLoad = deferred<null>();
  const secondLoad = deferred<null>();
  let loadCalls = 0;
  const nav = createNotificationController({
    session: baseSession,
    replyRecovery: () => ({
      load: async () => {
        loadCalls += 1;
        if (loadCalls === 1) return firstLoad.promise;
        return secondLoad.promise;
      },
      save: async () => {},
    }),
  });
  cleanups.push(nav.dispose);

  await nav.openPost(post.ap_id);
  const composer = nav.getReplyComposer()!;
  expect(composer.getState().recovery?.loading).toBe(true);

  nav.pause();
  firstLoad.resolve(null);
  await Promise.resolve();
  await Promise.resolve();

  // resume() alone must initiate and complete the second recovery load (no manual restoreRecovery() call)
  nav.resume();
  expect(loadCalls).toBe(2);
  secondLoad.resolve(null);
  await secondLoad.promise;
  await Promise.resolve();
  await Promise.resolve();
  expect(composer.getState().recovery?.ready).toBe(true);
  expect(composer.getState().recovery?.loading).toBe(false);
});

test("P2-7: post-like controller rejects stale out-of-order reads and evicts disposed cards", async () => {
  const olderReadAt = 1000;
  const newerReadAt = 2000;
  const newerPost = recordMobilePostLikeRead(
    {
      ap_id: "https://commu.example/ap/posts/like1",
      likeState: true,
      like_count: 5,
    },
    baseSession,
    newerReadAt,
  );
  const olderPost = recordMobilePostLikeRead(
    {
      ap_id: "https://commu.example/ap/posts/like1",
      likeState: false,
      like_count: 4,
    },
    baseSession,
    olderReadAt,
  );

  const single = createPostLikeController({
    session: baseSession,
    post: newerPost,
  });
  cleanups.push(single.dispose);
  single.updatePost(olderPost);
  expect(single.getState().liked).toBe(true);
  expect(single.getState().count).toBe(5);

  const store = createPostLikeStore({ session: baseSession });
  cleanups.push(store.dispose);

  // Unmutated cards are evicted immediately upon dispose
  const lease1 = store.acquire(newerPost, () => {});
  expect(store.size()).toBe(1);
  lease1.dispose();
  expect(store.size()).toBe(0);

  // Out-of-order read cannot overwrite newer read inside store
  const lease2 = store.acquire(newerPost, () => {});
  lease2.updatePost(olderPost);
  expect(lease2.getState().liked).toBe(true);
  expect(lease2.getState().count).toBe(5);
  lease2.dispose();

  // Mutated cards stay retained across brief close/reopen, and updateSession clears ownerless entries
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") {
      return Response.json({ success: true, liked: true, like_count: 3 });
    }
    return Response.json({
      post: samplePost({
        ap_id: "https://commu.example/ap/posts/mut1",
        liked: true,
        like_count: 3,
      }),
    });
  }) as unknown as typeof fetch;
  const mutLease = store.acquire(
    recordMobilePostLikeRead(
      {
        ap_id: "https://commu.example/ap/posts/mut1",
        likeState: false,
        like_count: 2,
      },
      baseSession,
      3000,
    ),
    () => {},
  );
  mutLease.setActive(true);
  await mutLease.toggle();
  expect(mutLease.getState().liked).toBe(true);
  mutLease.dispose();
  expect(store.size()).toBe(1);

  store.updateSession({ ...baseSession, accessToken: "next-token" });
  expect(store.size()).toBe(0);
});

test("P2-8: createYurucommuMobileTransport respects session.apiBaseUrl subpath prefix and blocks traversal", () => {
  const subpathTransport = createYurucommuMobileTransport({
    ...baseSession,
    apiBaseUrl: "https://commu.example/subpath",
  });
  expect(subpathTransport.resolveUrl("/api/posts")).toBe(
    "https://commu.example/subpath/api/posts",
  );
  expect(() => subpathTransport.resolveUrl("/../../admin")).toThrow();

  const subpathWithApiTransport = createYurucommuMobileTransport({
    ...baseSession,
    apiBaseUrl: "https://commu.example/subpath/api/",
  });
  expect(subpathWithApiTransport.resolveUrl("/api/posts?limit=10")).toBe(
    "https://commu.example/subpath/api/posts?limit=10",
  );
  expect(() => subpathWithApiTransport.resolveUrl("/api/../admin")).toThrow();

  const crossOriginApi = createYurucommuMobileTransport({
    ...baseSession,
    apiBaseUrl: "https://evil.example/api",
  });
  expect(crossOriginApi.resolveUrl("/api/posts")).toBe(
    "https://commu.example/api/posts",
  );
  expect(() =>
    crossOriginApi.resolveUrl("https://evil.example/api/posts"),
  ).toThrow();
});

test("P2-9: post composer clamps draft and enforces 500-char limit on Mention insertion", () => {
  expect(MAX_MOBILE_POST_LENGTH).toBe(500);
  expect(clampMobilePostDraft("a".repeat(520)).length).toBe(500);

  const nearLimit = "a".repeat(496);
  expect(buildMentionDraft("@bob", nearLimit)).toBeNull();

  const exactFit = "a".repeat(495);
  const built = buildMentionDraft("@bob", exactFit);
  expect(built).toBe(`@bob ${exactFit}`);
  expect(built!.length).toBe(500);

  expect(buildMentionDraft("@alice", "")).toBe("@alice ");
});

test("P2-10: mobile push plugin retains failed unlisten handles after 2 failures and drains on retry", async () => {
  let unlistenCalls = 0;
  const unlistenFailCount = 2;
  const invokeCalls: string[] = [];
  let listenerHandler: ((payload: unknown) => void) | undefined;

  const plugin = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName, handler) => {
      listenerHandler = (payload) => handler(payload as never);
      return {
        plugin: pluginName,
        event: eventName,
        channelId: 1,
        unregister: async () => {
          unlistenCalls += 1;
          if (unlistenCalls <= unlistenFailCount) {
            throw new Error(`unlisten failure #${unlistenCalls}`);
          }
        },
      };
    },
    invoke: async <T,>(command: string) => {
      invokeCalls.push(command);
      return undefined as T;
    },
  });

  const received: unknown[] = [];
  const listener = await plugin.onNotificationReceived!((payload) => {
    received.push(payload);
  });

  // First unregister call attempts unlisten twice (both fail): handle must be retained AND handler fenced
  await expect(listener.unregister()).rejects.toThrow("unlisten failure #2");
  expect(unlistenCalls).toBe(2);
  listenerHandler?.({ title: "fenced-after-unregister" });
  expect(received.length).toBe(0);

  // plugin.unregister() drains the retained handle (3rd attempt) and invokes native unregister
  await plugin.unregister!();
  expect(unlistenCalls).toBe(3);
  expect(invokeCalls).toContain("plugin:mobile-push|unregister");

  // Retrying the original listener must NOT perform a duplicate 4th unlisten call
  await listener.unregister();
  expect(unlistenCalls).toBe(3);
  expect(invokeCalls).toContain("plugin:mobile-push|deactivate_event");

  // A hung unlisten handle must never stall native plugin.unregister()
  const hung = deferred<void>();
  const hungInvokes: string[] = [];
  const hungPlugin = createProductMobilePushPluginModule({
    addPluginListener: async (pluginName, eventName, _handler) => ({
      plugin: pluginName,
      event: eventName,
      channelId: 2,
      unregister: async () => {
        if (hungInvokes.length === 0) throw new Error("transient fail");
        return hung.promise;
      },
    }),
    invoke: async <T,>(command: string) => {
      hungInvokes.push(command);
      return undefined as T;
    },
  });
  const l2 = await hungPlugin.onNotificationReceived!(() => {});
  hungInvokes.length = 0;
  await expect(l2.unregister()).rejects.toThrow("transient fail");
  // Next drain will hang on `hung.promise`, yet native unregister MUST still fire promptly
  hungInvokes.push("armed");
  await hungPlugin.unregister!();
  expect(hungInvokes).toContain("plugin:mobile-push|unregister");
});

test("Adversarial #2, #4, #5: discardDraft blocks concurrent edits, repeated dispose keeps draft, interrupted preflight clears pending intent", async () => {
  const store = memorySecureStore();
  const recovery = createFeedRecoveryStore({
    store,
    scope: {
      product: "yurucommu",
      hostUrl: baseSession.hostUrl,
      actorApId: "https://commu.example/ap/users/alice",
    },
  });

  // Finding #5: repeated dispose() after debounced edit does not delete saved draft
  const feed1 = createFeedController({
    session: baseSession,
    recovery,
    refreshHome: async () => {},
  });
  await feed1.restoreRecovery();
  feed1.setDraft("Keep across double dispose");
  feed1.dispose();
  feed1.dispose();
  await Promise.resolve();
  await Promise.resolve();
  expect((await recovery.load())?.content).toBe("Keep across double dispose");

  // Finding #2: edits made while discardDraft() save is pending are blocked (never silently lost)
  const saveGate = deferred<void>();
  let saveCalls = 0;
  const delayedRecovery = {
    load: () => recovery.load(),
    save: async (snap: Parameters<typeof recovery.save>[0]) => {
      saveCalls += 1;
      if (saveCalls === 1) await saveGate.promise;
      await recovery.save(snap);
    },
  };
  const feed2 = createFeedController({
    session: baseSession,
    recovery: delayedRecovery,
    refreshHome: async () => {},
  });
  cleanups.push(feed2.dispose);
  await feed2.restoreRecovery();
  expect(feed2.getState().content).toBe("Keep across double dispose");
  const discarding = feed2.discardDraft();
  feed2.setDraft("Edit during discard");
  expect(feed2.getState().content).toBe("Keep across double dispose");
  saveGate.resolve();
  expect(await discarding).toBe(true);
  expect(feed2.getState().content).toBe("");
  expect(await recovery.load()).toBeNull();

  // Finding #4: disposing during direct-reply preflight GET clears undispatched intent in storage
  const replyTarget = {
    apId: "https://commu.example/ap/posts/p4",
    communityApId: null,
    visibility: "direct" as const,
  };
  const actorLookup = deferred<Response>();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") throw new Error("POST should not fire");
    if (url.endsWith("/api/auth/me")) return Response.json({ actor: sampleActor() });
    return actorLookup.promise;
  }) as unknown as typeof fetch;
  const replyRecovery = createFeedRecoveryStore({
    store,
    scope: {
      product: "yurucommu",
      hostUrl: baseSession.hostUrl,
      actorApId: "https://commu.example/ap/users/alice",
      replyParentApId: replyTarget.apId,
      replyView: "post",
    },
  });
  const replyFeed = createFeedController({
    session: baseSession,
    recovery: replyRecovery,
    replyTo: replyTarget,
    refreshHome: async () => {},
  });
  await replyFeed.restoreRecovery();
  replyFeed.setDraft("@bob preflight interrupted");
  const submitting = replyFeed.submit();
  await new Promise((r) => setTimeout(r, 15));
  replyFeed.dispose();
  actorLookup.resolve(new Response("aborted", { status: 503 }));
  await submitting;
  await Promise.resolve();
  await Promise.resolve();
  expect((await replyRecovery.load())?.intent).toBeUndefined();
});

test("Adversarial #3 & #4: uncertain profile PUT preserves reverted newer draft on warm reload and cold restore; interrupted preflight leaves no uncertain record", async () => {
  const actorId = "https://commu.example/ap/users/alice";
  const store = memorySecureStore();
  const profileRecovery = createProfileRecoveryStore({
    store,
    scope: { product: "yurucommu", hostUrl: baseSession.hostUrl, actorApId: actorId },
  });

  // 1) Interrupted preflight GET /api/auth/me during profile save leaves no uncertain record on pause or dispose
  const authMeGate = deferred<Response>();
  let blockAuthMe = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PUT") throw new Error("PUT must not fire");
    if (url.endsWith("/api/auth/me")) {
      if (blockAuthMe) return authMeGate.promise;
      return Response.json({ actor: { ap_id: actorId } });
    }
    return Response.json({ actor: sampleActor() });
  }) as unknown as typeof fetch;
  const c0 = createProfileEditController({
    session: baseSession,
    recovery: () => profileRecovery,
  });
  cleanups.push(c0.dispose);
  await c0.show(actorId);
  blockAuthMe = true;
  c0.setField("name", "Draft Only");
  const p0 = c0.save();
  await new Promise((r) => setTimeout(r, 15));
  c0.pause();
  authMeGate.resolve(new Response("err", { status: 503 }));
  await p0;
  await new Promise((r) => setTimeout(r, 10));
  expect((await profileRecovery.load())?.attempted).toBeUndefined();

  // 2) Uncertain PUT with Alice -> Changed -> Alice preserves Alice on both warm reload and cold restart
  const putGate = deferred<Response>();
  let serverName = "Alice";
  let putStarted = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/auth/me")) return Response.json({ actor: { ap_id: actorId } });
    if (url.endsWith("/api/actors/me") && init?.method === "PUT") {
      putStarted = true;
      serverName = "Changed";
      return putGate.promise;
    }
    return Response.json({ actor: sampleActor({ name: serverName }) });
  }) as unknown as typeof fetch;

  const c1 = createProfileEditController({
    session: baseSession,
    recovery: () => profileRecovery,
  });
  cleanups.push(c1.dispose);
  await c1.show(actorId);
  c1.setField("name", "Changed");
  const saving = c1.save();
  for (let i = 0; i < 40 && !putStarted; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(putStarted).toBe(true);
  // Revert back to "Alice" while PUT is in flight
  c1.setField("name", "Alice");
  // PUT ACK fails (network error after server applied "Changed")
  putGate.reject(new Error("network drop"));
  await saving;
  expect(c1.getState().uncertain).toBe(true);

  // Warm reload must preserve "Alice" (not overwrite with "Changed")
  await c1.reload();
  expect(c1.getState().draft.name).toBe("Alice");
  await c1.flushRecovery();

  // Cold restart must also preserve "Alice"
  const c2 = createProfileEditController({
    session: baseSession,
    recovery: () => profileRecovery,
  });
  cleanups.push(c2.dispose);
  await c2.show(actorId);
  expect(c2.getState().draft.name).toBe("Alice");
});

test("Adversarial #6 & #8: failed reply discard surfaces navigation error; reply Home refresh failure does not misreport reply list failure", async () => {
  const postA = samplePost({ ap_id: "https://commu.example/ap/posts/r6a", content: "A" });
  const postB = samplePost({ ap_id: "https://commu.example/ap/posts/r6b", content: "B" });
  let failSave = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST" && url.endsWith("/api/posts")) {
      return Response.json({
        post: {
          ...samplePost({ ap_id: "https://commu.example/ap/posts/reply1", in_reply_to: postA.ap_id }),
        },
      });
    }
    if (url.includes("/replies")) {
      return Response.json({ replies: [], has_more: false, next_cursor: null });
    }
    if (url.includes(encodeURIComponent("https://commu.example/ap/posts/reply1"))) {
      return Response.json({
        post: samplePost({ ap_id: "https://commu.example/ap/posts/reply1", in_reply_to: postA.ap_id }),
      });
    }
    if (url.includes(encodeURIComponent(postB.ap_id))) return Response.json({ post: postB });
    return Response.json({ post: postA });
  }) as unknown as typeof fetch;

  const nav = createNotificationController({
    session: baseSession,
    replyRecovery: () => ({
      load: async () => null,
      save: async () => {
        if (failSave) throw new Error("secure storage unavailable");
      },
    }),
    confirmDiscardReply: async () => true,
    onPostReplied: async () => {
      throw new Error("home refresh failed");
    },
  });
  cleanups.push(nav.dispose);

  // Finding #8: reply succeeds, reply list refresh succeeds, Home refresh fails -> specific Home error
  await nav.openPost(postA.ap_id);
  await nav.getReplyComposer()!.restoreRecovery();
  nav.getReplyComposer()!.setDraft("My reply");
  await nav.getReplyComposer()!.submit();
  expect(nav.getReplyComposer()!.getState().refreshError).toBe(
    "返信は送信済みです。ホームの表示を更新できませんでした。",
  );

  // Finding #6: return home with a draft, then fail discard while opening Post B -> surfaces replyDiscardError
  nav.getReplyComposer()!.setDraft("Unsaved draft");
  nav.showHome();
  failSave = true;
  await nav.openPost(postB.ap_id);
  expect(nav.getState().page).toBe("home");
  expect(nav.getState().replyDiscardError).not.toBe("");
});

test("Adversarial #9: like store caps 160 failed ownerless entries at 128 while preserving needsReload on reacquisition", async () => {
  globalThis.fetch = (async () =>
    new Response("fail", { status: 500 })) as unknown as typeof fetch;

  const store = createPostLikeStore({ session: baseSession });
  cleanups.push(store.dispose);

  for (let i = 0; i < 160; i += 1) {
    const post = recordMobilePostLikeRead(
      {
        ap_id: `https://commu.example/ap/posts/fail-${i}`,
        likeState: false,
        like_count: 1,
      },
      baseSession,
      1000 + i,
    );
    const lease = store.acquire(post, () => {});
    lease.setActive(true);
    await lease.toggle();
    expect(lease.getState().needsReload).toBe(true);
    lease.dispose();
  }

  expect(store.size()).toBeLessThanOrEqual(128);

  // Re-acquiring the very first evicted failed post must still enforce needsReload
  const evictedPost = recordMobilePostLikeRead(
    {
      ap_id: "https://commu.example/ap/posts/fail-0",
      likeState: false,
      like_count: 1,
    },
    baseSession,
    1000,
  );
  const reacquired = store.acquire(evictedPost, () => {});
  reacquired.setActive(true);
  expect(reacquired.getState().needsReload).toBe(true);
  expect(reacquired.getState().canToggle).toBe(false);
  reacquired.dispose();
});
