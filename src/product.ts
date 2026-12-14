import type { MobileProductAdapter } from "@takosjp/mobile-kit";

export const productAdapter: MobileProductAdapter = {
  product: "yurucommu",
  strictDiscoveryProduct: true,
  appName: "Yurucommu",
  // Reads inside Japanese status sentences, so the noun is Japanese too.
  hostNoun: "Yurucommu サーバー",
  hostCenterLabel: "Takosumi",
  hostCenterUrl: "https://app.takosumi.com/install",
  hostCenterProduct: "yurucommu",
  hostCenterSource: {
    git: "https://github.com/takos-inc/yurucommu.git",
    path: "deploy/takoform-edge-v1",
  },
  directDeployLabel: "Cloudflare",
  directDeployUrl:
    "https://deploy.workers.cloudflare.com/?url=https://github.com/takos-inc/yurucommu",
  directDeployDescription: "Cloudflareへ直接デプロイして接続する",
  urlPlaceholder: "https://your-yurucommu.example",
  primaryActionLabel: "つなぐ",
  // Single Yurucommu brand accent (blue-600) achieving >= 4.5:1 WCAG AA
  // contrast with white text on primary buttons and active segmented controls.
  accentColor: "#2563eb",
  mobileScheme: "yurucommu",
  // A link for another saved server shows it and waits for the user to
  // switch; it never changes the account in use by itself.
  confirmRouteAccountSwitch: true,
  // The provider token is exchanged immediately for a host-local bearer.
  // Email and offline access are not required by the native client.
  oidcScopes: ["openid", "profile"],
  requiredHostCapabilities: [
    "api.social.v1",
    "client.yurucommu.feed.v1",
  ],
};
