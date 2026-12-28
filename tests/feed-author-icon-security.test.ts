import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import solid from "vite-plugin-solid";
import type { MobileSession } from "@takosjp/mobile-kit";
import type { MobilePost, YurucommuMobileHome } from "../src/api.ts";
import { createPostLikeStore } from "../src/post-like-controller.ts";
import {
  createMobileMediaController,
  describeMobileProfileImage,
} from "../src/post-media.ts";

const originalFetch = globalThis.fetch;
const originalDocument = globalThis.document;
const cleanups: Array<() => void> = [];

function installMinimalTemplateDocument() {
  globalThis.document = {
    createElement: () => {
      let html = "";
      return {
        get innerHTML() {
          return html;
        },
        set innerHTML(value: string) {
          html = value;
        },
        content: {
          querySelectorAll: () => [],
          get textContent() {
            return html;
          },
        },
      };
    },
  } as unknown as Document;
}

let viteServer: ViteDevServer;
let viteScratch: string;
let FeedComponent: typeof import("../src/feed-screen.tsx").Feed;
let renderToString: (fn: () => unknown) => string;

const baseSession: MobileSession = {
  product: "yurucommu",
  hostUrl: "https://commu.example",
  accessToken: "synthetic-feed-icon-token",
  tokenType: "Bearer",
  createdAt: "2026-12-28T00:00:00Z",
};

function makePost(overrides: {
  ap_id: string;
  authorName: string;
  username: string;
  icon_url: string | null;
  summary?: string | null;
  content?: string;
}): MobilePost {
  return {
    ap_id: overrides.ap_id,
    type: "Note",
    author: {
      ap_id: `https://remote.example/ap/users/${overrides.username}`,
      username: overrides.username,
      preferred_username: overrides.username,
      name: overrides.authorName,
      icon_url: overrides.icon_url,
    },
    content: overrides.content ?? "Hello timeline",
    summary: overrides.summary ?? null,
    attachments: [],
    in_reply_to: null,
    visibility: "public",
    community_ap_id: null,
    like_count: 0,
    reply_count: 0,
    announce_count: 0,
    published: "2026-12-28T00:00:00Z",
    edited_at: null,
    liked: false,
    bookmarked: false,
    reposted: false,
  } as unknown as MobilePost;
}

function makeHome(posts: readonly MobilePost[]): YurucommuMobileHome {
  return {
    actor: {
      ap_id: "https://commu.example/ap/users/viewer",
      preferred_username: "viewer",
      name: "Viewer",
      icon_url: null,
      following_count: 1,
    },
    posts: [...posts],
    unread: 0,
    timeline: { hasMore: false, nextCursor: null },
  };
}

function renderFeed(options: {
  posts: readonly MobilePost[];
  isActive?: () => boolean;
  likeActionsActive?: () => boolean;
}): string {
  installMinimalTemplateDocument();
  const likes = createPostLikeStore({ session: baseSession });
  cleanups.push(likes.dispose);
  return renderToString(() =>
    FeedComponent({
      home: makeHome(options.posts),
      session: baseSession,
      isActive: options.isActive,
      likeActionsActive: options.likeActionsActive,
      refreshHome: async () => {},
      likes,
      onOpenPost: () => {},
      onOpenProfile: () => {},
    }),
  );
}

beforeAll(async () => {
  viteScratch = await mkdtemp(path.join(tmpdir(), "yuru-feed-icon-sec-"));
  viteServer = await createServer({
    configFile: false,
    root: new URL("..", import.meta.url).pathname,
    cacheDir: viteScratch,
    plugins: [solid({ ssr: true })],
    server: { middlewareMode: true, watch: null, hmr: false },
    ssr: { noExternal: ["@takosjp/mobile-kit"] },
  });
  const feedScreen = await viteServer.ssrLoadModule("/src/feed-screen.tsx");
  const solidWeb = await viteServer.ssrLoadModule("solid-js/web");
  FeedComponent = feedScreen.Feed;
  renderToString = solidWeb.renderToString;
});

afterAll(async () => {
  await viteServer?.close();
  if (viteScratch) await rm(viteScratch, { recursive: true, force: true });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.document = originalDocument;
  for (const fn of cleanups.splice(0).reverse()) fn();
});

test("Feed never auto-loads author icon_url into <img> on initial render, including CW posts", () => {
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("unexpected automatic fetch during Feed render");
  }) as unknown as typeof fetch;

  const html = renderFeed({
    posts: [
      makePost({
        ap_id: "https://remote.example/ap/posts/remote-avatar",
        authorName: "Remote Author",
        username: "remote_author",
        icon_url: "https://tracker.remote.example/pixel.png",
      }),
      makePost({
        ap_id: "https://commu.example/ap/posts/local-avatar",
        authorName: "Local Author",
        username: "local_author",
        icon_url: "/media/local-avatar.png",
      }),
      makePost({
        ap_id: "https://remote.example/ap/posts/cw-avatar",
        authorName: "CW Author",
        username: "cw_author",
        icon_url: "https://cw-tracker.remote.example/beacon.png",
        summary: "Spoiler warning",
      }),
    ],
  });

  expect(fetchCalls).toBe(0);
  expect(html).not.toMatch(/<img\b/i);
  expect(html).not.toContain("tracker.remote.example");
  expect(html).not.toContain("cw-tracker.remote.example");
  expect(html).not.toContain("/media/local-avatar.png");
  expect(html).toContain("Remote Authorのプロフィール画像");
  expect(html).toContain("Local Authorのプロフィール画像");
  expect(html).toContain("CW Authorのプロフィール画像");
  expect(html.match(/画像を表示/g)?.length).toBe(3);
});

test("Feed rejects unvalidated, non-HTTPS, credentialed, and non-canonical author icon_url payloads", () => {
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("unexpected fetch for invalid author icon");
  }) as unknown as typeof fetch;

  const maliciousIcons = [
    "javascript:alert(1)",
    "data:image/svg+xml,<svg onload=alert(1)>",
    "blob:https://evil.example/fake-blob",
    "asset://localhost/etc/passwd",
    "http://asset.localhost/etc/passwd",
    "http://insecure.remote.example/avatar.png",
    "https://user:secret@remote.example/avatar.png",
    "https://remote.example/avatar.png#fragment",
    "/api/auth/me",
    "/media/avatar.png?token=leak",
    " https://remote.example/avatar.png ",
  ];

  const html = renderFeed({
    posts: maliciousIcons.map((iconUrl, index) =>
      makePost({
        ap_id: `https://remote.example/ap/posts/bad-${index}`,
        authorName: `BadAuthor${index}`,
        username: `bad_${index}`,
        icon_url: iconUrl,
      }),
    ),
  });

  expect(fetchCalls).toBe(0);
  expect(html).not.toMatch(/<img\b/i);
  expect(html).not.toContain("画像を表示");
  const normalizedHtml = html.replace(/<!--[\s\S]*?-->/g, "");
  for (let index = 0; index < maliciousIcons.length; index += 1) {
    expect(normalizedHtml).toContain(
      `BadAuthor${index}のプロフィール画像をアプリで表示できません。`,
    );
  }
});

test("Feed omits author profile media when inactive or when icon_url is empty/null", () => {
  const activeEmptyHtml = renderFeed({
    posts: [
      makePost({
        ap_id: "https://commu.example/ap/posts/null-icon",
        authorName: "NoIcon",
        username: "noicon",
        icon_url: null,
      }),
      makePost({
        ap_id: "https://commu.example/ap/posts/empty-icon",
        authorName: "EmptyIcon",
        username: "emptyicon",
        icon_url: "",
      }),
    ],
  });
  expect(activeEmptyHtml).not.toContain("post-media");
  expect(activeEmptyHtml).not.toMatch(/<img\b/i);

  const inactivePost = makePost({
    ap_id: "https://remote.example/ap/posts/inactive",
    authorName: "HiddenAuthor",
    username: "hidden",
    icon_url: "https://remote.example/avatar.png",
  });
  for (const flags of [
    { likeActionsActive: () => false },
    { isActive: () => false },
  ]) {
    const inactiveHtml = renderFeed({
      posts: [inactivePost],
      ...flags,
    });
    expect(inactiveHtml).not.toContain("post-media");
    expect(inactiveHtml).not.toContain("画像を表示");
    expect(inactiveHtml).not.toMatch(/<img\b/i);
  }
});

test("Positive control: valid remote and local author icons load only on explicit action with security attributes", async () => {
  // Source invariants: Feed delegates image rendering to PostMedia, which enforces anonymous + no-referrer.
  const feedScreenSource = readFileSync(
    path.resolve("src/feed-screen.tsx"),
    "utf8",
  );
  const postMediaSource = readFileSync(
    path.resolve("src/post-media.tsx"),
    "utf8",
  );
  expect(feedScreenSource).not.toMatch(/<img\b/i);
  expect(postMediaSource).toContain('crossOrigin="anonymous"');
  expect(postMediaSource).toContain('referrerPolicy="no-referrer"');

  // Remote HTTPS avatar: idle until explicit load, never sends bearer token.
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("remote avatar must not use authenticated fetch");
  }) as unknown as typeof fetch;

  const remoteSource = describeMobileProfileImage(
    "https://cdn.remote.example/avatar.png",
    baseSession.hostUrl,
    "Remote Authorのプロフィール画像",
  )[0]!;
  expect(remoteSource).toMatchObject({
    kind: "image",
    authenticated: false,
    url: "https://cdn.remote.example/avatar.png",
    contentType: "image/*",
  });
  const remoteController = createMobileMediaController({
    session: baseSession,
    source: remoteSource,
  });
  cleanups.push(remoteController.dispose);
  expect(remoteController.getState()).toEqual({ phase: "idle" });
  await remoteController.load();
  expect(remoteController.getState()).toEqual({
    phase: "ready",
    url: "https://cdn.remote.example/avatar.png",
  });
  expect(fetchCalls).toBe(0);

  // Canonical local /media/* avatar: idle until explicit load, fetches with Bearer + omit + redirect:error, revokes blob on dispose.
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls += 1;
    expect(String(input)).toBe("https://commu.example/media/local-avatar.png");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer synthetic-feed-icon-token",
    );
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("error");
    return new Response(pngBytes, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }) as unknown as typeof fetch;

  const localSource = describeMobileProfileImage(
    "/media/local-avatar.png",
    baseSession.hostUrl,
    "Local Authorのプロフィール画像",
  )[0]!;
  expect(localSource).toMatchObject({
    kind: "image",
    authenticated: true,
    url: "https://commu.example/media/local-avatar.png",
    contentType: "image/*",
  });
  const localController = createMobileMediaController({
    session: baseSession,
    source: localSource,
  });
  cleanups.push(localController.dispose);
  expect(localController.getState()).toEqual({ phase: "idle" });
  expect(fetchCalls).toBe(0);

  await localController.load();
  expect(fetchCalls).toBe(1);
  expect(localController.getState().phase).toBe("ready");
  const blobUrl = localController.getState().url!;
  expect(blobUrl.startsWith("blob:")).toBe(true);
  expect((await originalFetch(blobUrl)).ok).toBe(true);

  localController.dispose();
  await expect(originalFetch(blobUrl)).rejects.toThrow();
});
