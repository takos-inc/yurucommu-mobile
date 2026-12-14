import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectAndroidApk } from "../scripts/inspect-android-apk.mjs";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const expectedLauncherIcon = readFileSync(
  path.resolve("src-tauri/icons/android/mipmap-xxxhdpi/ic_launcher.png"),
);
const expectedForegroundIcon = readFileSync(
  path.resolve(
    "src-tauri/icons/android/mipmap-xxxhdpi/ic_launcher_foreground.png",
  ),
);
const manifest = `E: manifest
  A: package="com.yurucommu"
  E: uses-feature
    A: android:name(0x01010003)="android.hardware.camera.any"
    A: android:required(0x0101028e)=(type 0x12)0x0
  E: uses-feature
    A: android:name(0x01010003)="android.hardware.camera"
    A: android:required(0x0101028e)=(type 0x12)0x0
  E: uses-feature
    A: android:name(0x01010003)="android.hardware.camera.autofocus"
    A: android:required(0x0101028e)=(type 0x12)0x0
  E: application
    A: android:icon(0x01010002)=@0x7f0c0000
    A: android:allowBackup(0x01010280)=(type 0x12)0x0
    E: activity
      A: android:exported(0x01010010)=(type 0x12)0xffffffff
      E: intent-filter
        E: action
          A: android:name(0x01010003)="android.intent.action.VIEW"
        E: category
          A: android:name(0x01010003)="android.intent.category.BROWSABLE"
        E: category
          A: android:name(0x01010003)="android.intent.category.DEFAULT"
        E: data
          A: android:scheme(0x01010027)="yurucommu"
    E: service
      A: android:exported(0x01010010)=(type 0x12)0x0
      E: intent-filter
        E: action
          A: android:name(0x01010003)="com.google.firebase.MESSAGING_EVENT"
`;
const defaultIconEntries =
  "res/mipmap-xxxhdpi-v4/ic_launcher.png\nres/mipmap-xxxhdpi-v4/ic_launcher_foreground.png\nres/mipmap-anydpi-v26/ic_launcher.xml\n";
const defaultBadging =
  "package: name='com.yurucommu' versionCode='1' versionName='0.1.0'\n" +
  "application-icon-640:'res/mipmap-xxxhdpi-v4/ic_launcher.png'\n" +
  "application-icon-65534:'res/mipmap-anydpi-v26/ic_launcher.xml'\n" +
  "application: label='Yurucommu' icon='res/mipmap-anydpi-v26/ic_launcher.xml'\n" +
  "native-code: 'arm64-v8a'\n";
const defaultAdaptiveXml = `E: adaptive-icon
  E: foreground
    A: android:drawable(0x01010199)=@0x7f0c0001
  E: background
    A: android:drawable(0x01010199)=@0x7f05005a
`;
const defaultResourcesDump = `      config xxxhdpi-v4:
        resource 0x7f0c0000 com.yurucommu:mipmap/ic_launcher: t=0x03 d=0x00000000 (s=0x0008 r=0x00)
          (string8) "res/mipmap-xxxhdpi-v4/ic_launcher.png"
        resource 0x7f0c0001 com.yurucommu:mipmap/ic_launcher_foreground: t=0x03 d=0x00000001 (s=0x0008 r=0x00)
          (string8) "res/mipmap-xxxhdpi-v4/ic_launcher_foreground.png"
        resource 0x7f0c0002 com.yurucommu:mipmap/other_foreground: t=0x03 d=0x00000002 (s=0x0008 r=0x00)
          (string8) "res/mipmap-xxxhdpi-v4/other_foreground.png"
        resource 0x7f0c0003 com.yurucommu:mipmap/other_launcher: t=0x03 d=0x00000003 (s=0x0008 r=0x00)
          (string8) "res/mipmap-xxxhdpi-v4/other.png"
`;
const elf = "  Machine: AArch64\n  LOAD 0x000000 0x000000 0x000000 0x001000 0x001000 R E 0x4000\n";
type Reply = { status: number; stdout: string | Buffer; stderr?: string };
async function fixture(
  change: Partial<{
    manifest: string;
    library: string;
    icons: string;
    launcherIconBytes: Buffer;
    foregroundIconBytes: Buffer;
    adaptiveXml: string;
    resourcesDump: string;
    elf: string;
    signature: Reply;
    badging: string;
    align: number;
  }> = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "yuru-apk-test-")); roots.push(root);
  const apk = path.join(root, "input.apk"); await writeFile(apk, "portable process fixture; not an actual APK");
  const calls: string[][] = [], extracted: string[] = [];
  const run = (file: string, args: string[]): Reply => {
    calls.push([path.basename(file), ...args]);
    if (file.endsWith("aapt")) {
      if (args[0] === "list") {
        const libs = change.library ?? "lib/arm64-v8a/libyurucommu_mobile_lib.so\n";
        const icons = change.icons ?? (change.library?.includes("..") ? "" : defaultIconEntries);
        return { status: 0, stdout: libs + icons };
      }
      if (args[1] === "xmltree") {
        if (args[3] === "AndroidManifest.xml") return { status: 0, stdout: change.manifest ?? manifest };
        return { status: 0, stdout: change.adaptiveXml ?? defaultAdaptiveXml };
      }
      if (args[1] === "--values" && args[2] === "resources") {
        return { status: 0, stdout: change.resourcesDump ?? defaultResourcesDump };
      }
      return { status: 0, stdout: change.badging ?? defaultBadging };
    }
    if (file.endsWith("apksigner")) return change.signature ?? { status: 1, stdout: "DOES NOT VERIFY", stderr: "ERROR: Missing META-INF/MANIFEST.MF" };
    if (file.endsWith("zipalign")) return { status: change.align ?? 0, stdout: "" };
    if (file === "unzip") {
      const entry = args.at(-1) ?? "";
      if (entry.endsWith("/ic_launcher.png")) {
        return { status: 0, stdout: change.launcherIconBytes ?? expectedLauncherIcon };
      }
      if (entry.endsWith("/ic_launcher_foreground.png")) {
        return { status: 0, stdout: change.foregroundIconBytes ?? expectedForegroundIcon };
      }
      if (entry.endsWith(".png")) {
        return { status: 0, stdout: Buffer.from("wrong-referenced-icon") };
      }
      return { status: 0, stdout: Buffer.from("fixture native bytes") };
    }
    if (file === "readelf") {
      const output = args.at(-1)!; extracted.push(output);
      expect(readFileSync(output).toString()).toBe("fixture native bytes");
      return { status: 0, stdout: change.elf ?? elf };
    }
    throw new Error(`Unexpected process ${file}`);
  };
  return { apk, buildTools: root, run, calls, extracted };
}

test("static inspection reports unsigned explicitly and cleans extracted files", async () => {
  const input = await fixture(); const report = await inspectAndroidApk(input);
  expect(report.ok).toBe(true); expect(report.signature).toBe("unsigned"); expect(report.releaseQualified).toBe(false);
  expect(input.extracted.length).toBe(1); expect(input.extracted.every((file) => !existsSync(file))).toBe(true);
  expect(input.calls.filter(([file]) => file === "apksigner").length).toBe(1);
});

test("an APK containing only another native library cannot stand in for the App", async () => {
  const input = await fixture({ library: "lib/arm64-v8a/libsome_sdk.so\n" });
  const report = await inspectAndroidApk(input);
  expect(report.ok).toBe(false); expect(report.issues.join(" ")).toContain("App native library");
});

test("the package mentioning yurucommu cannot replace the exact VIEW scheme", async () => {
  const input = await fixture({ manifest: manifest.replace('android:scheme(0x01010027)="yurucommu"', 'android:scheme(0x01010027)="another-app"') });
  const report = await inspectAndroidApk(input);
  expect(report.ok).toBe(false); expect(report.issues.join(" ")).toContain("scheme yurucommu");
});

test("an exported FCM service and a debuggable release are rejected", async () => {
  const input = await fixture({
    manifest: manifest
      .replace(
        "E: application",
        "E: application\n    A: android:debuggable(0x0101000f)=(type 0x12)0xffffffff",
      )
      .replace(
        'E: service\n      A: android:exported(0x01010010)=(type 0x12)0x0',
        'E: service\n      A: android:exported(0x01010010)=(type 0x12)0xffffffff',
      ),
  });
  const report = await inspectAndroidApk(input);
  expect(report.ok).toBe(false); expect(report.issues.join(" ")).toContain("debuggable"); expect(report.issues.join(" ")).toContain("must not be exported");
});

test("allowDebuggable permits debug APKs while default remains fail-closed", async () => {
  const debugManifest = manifest.replace(
    "E: application",
    "E: application\n    A: android:debuggable(0x0101000f)=(type 0x12)0xffffffff",
  );
  const denied = await inspectAndroidApk(await fixture({ manifest: debugManifest }));
  expect(denied.ok).toBe(false);
  expect(denied.issues).toContain("Release APK is debuggable");

  const allowed = await inspectAndroidApk({
    ...(await fixture({ manifest: debugManifest })),
    allowDebuggable: true,
  });
  expect(allowed.ok).toBe(true);
});

test("missing or enabled android:allowBackup is rejected", async () => {
  const missing = await inspectAndroidApk(
    await fixture({
      manifest: manifest.replace(
        "    A: android:allowBackup(0x01010280)=(type 0x12)0x0\n",
        "",
      ),
    }),
  );
  expect(missing.ok).toBe(false);
  expect(missing.issues.join(" ")).toContain('android:allowBackup="false"');

  const enabled = await inspectAndroidApk(
    await fixture({
      manifest: manifest.replace(
        "A: android:allowBackup(0x01010280)=(type 0x12)0x0",
        "A: android:allowBackup(0x01010280)=(type 0x12)0xffffffff",
      ),
    }),
  );
  expect(enabled.ok).toBe(false);
  expect(enabled.issues.join(" ")).toContain('android:allowBackup="false"');
});

test("missing or required camera features are rejected", async () => {
  const required = await inspectAndroidApk(
    await fixture({
      manifest: manifest.replace(
        'A: android:name(0x01010003)="android.hardware.camera.any"\n    A: android:required(0x0101028e)=(type 0x12)0x0',
        'A: android:name(0x01010003)="android.hardware.camera.any"\n    A: android:required(0x0101028e)=(type 0x12)0xffffffff',
      ),
    }),
  );
  expect(required.ok).toBe(false);
  expect(required.issues.join(" ")).toContain("android.hardware.camera.any");

  const omitted = await inspectAndroidApk(
    await fixture({
      manifest: manifest.replace(
        '  E: uses-feature\n    A: android:name(0x01010003)="android.hardware.camera.autofocus"\n    A: android:required(0x0101028e)=(type 0x12)0x0\n',
        "",
      ),
    }),
  );
  expect(omitted.ok).toBe(false);
  expect(omitted.issues.join(" ")).toContain("android.hardware.camera.autofocus");
});

test("missing or template launcher icons are rejected", async () => {
  const missingIcons = await inspectAndroidApk(await fixture({ icons: "" }));
  expect(missingIcons.ok).toBe(false);
  expect(missingIcons.issues.join(" ")).toContain("launcher icon is missing");

  const templateIcon = await inspectAndroidApk(
    await fixture({ launcherIconBytes: Buffer.from("not-the-product-png") }),
  );
  expect(templateIcon.ok).toBe(false);
  expect(templateIcon.issues.join(" ")).toContain("non-template icon required");

  const templateForeground = await inspectAndroidApk(
    await fixture({ foregroundIconBytes: Buffer.from("not-the-product-fg") }),
  );
  expect(templateForeground.ok).toBe(false);
  expect(templateForeground.issues.join(" ")).toContain("non-template icon required");

  // Referenced wrong icon MUST fail even when unused valid ic_launcher*.png files exist in res/
  const mismatchedReferenced = await inspectAndroidApk(
    await fixture({
      icons: `${defaultIconEntries}res/mipmap-xxxhdpi-v4/other.png\nres/mipmap-xxxhdpi-v4/other_foreground.png\n`,
      badging: defaultBadging.replace(
        "application-icon-640:'res/mipmap-xxxhdpi-v4/ic_launcher.png'",
        "application-icon-640:'res/mipmap-xxxhdpi-v4/other.png'",
      ),
      adaptiveXml: defaultAdaptiveXml.replace("@0x7f0c0001", "@0x7f0c0002"),
    }),
  );
  expect(mismatchedReferenced.ok).toBe(false);
  expect(mismatchedReferenced.issues.join(" ")).toContain("other.png");
  expect(mismatchedReferenced.issues.join(" ")).toContain("other_foreground.png");

  // minSdk >= 26 APKs report anydpi-v26 XML for application-icon-640 too; resolve via android:icon resource ID
  const adaptiveBadging = defaultBadging.replace(
    "application-icon-640:'res/mipmap-xxxhdpi-v4/ic_launcher.png'",
    "application-icon-640:'res/mipmap-anydpi-v26/ic_launcher.xml'",
  );
  const adaptiveOk = await inspectAndroidApk(await fixture({ badging: adaptiveBadging }));
  expect(adaptiveOk.ok).toBe(true);

  const adaptiveWrongManifestIcon = await inspectAndroidApk(
    await fixture({
      badging: adaptiveBadging,
      icons: `${defaultIconEntries}res/mipmap-xxxhdpi-v4/other.png\n`,
      manifest: manifest.replace("@0x7f0c0000", "@0x7f0c0003"),
    }),
  );
  expect(adaptiveWrongManifestIcon.ok).toBe(false);
  expect(adaptiveWrongManifestIcon.issues.join(" ")).toContain("other.png");
});

test("wrong product metadata stops before archive extraction", async () => {
  const input = await fixture({ badging: "package: name='com.other' versionName='0.1.0'\n" });
  const report = await inspectAndroidApk(input);
  expect(report.ok).toBe(false); expect(input.calls.length).toBe(1); expect(input.extracted.length).toBe(0);
});

test("an unsigned APK fails the explicit signature requirement", async () => {
  const input = await fixture(); const report = await inspectAndroidApk({ ...input, requireSigned: true });
  expect(report.ok).toBe(false); expect(report.issues).toContain("A verified APK signature is required");
});

test("a broken signature is not classified as an unsigned artifact", async () => {
  const input = await fixture({ signature: { status: 1, stdout: "DOES NOT VERIFY", stderr: "Signer signature did not verify" } });
  const report = await inspectAndroidApk(input);
  expect(report.ok).toBe(false); expect(report.signature).toBe("unknown");
});

test("missing manifest mixed with another signature error is not unsigned", async () => {
  const input = await fixture({ signature: { status: 1, stdout: "DOES NOT VERIFY\nAPK Signature Scheme v2 signer did not verify", stderr: "ERROR: Missing META-INF/MANIFEST.MF" } });
  const report = await inspectAndroidApk(input);
  expect(report.ok).toBe(false); expect(report.signature).toBe("unknown");
});

test("known JVM notices do not turn other exit statuses into unsigned", async () => {
  const notices = "WARNING: A restricted method in java.lang.System has been called\nWARNING: java.lang.System::loadLibrary has been called by org.conscrypt.NativeLibraryUtil in an unnamed module (file:/sdk/lib/apksigner.jar)\nWARNING: Use --enable-native-access=ALL-UNNAMED to avoid a warning for callers in this module\nWARNING: Restricted methods will be blocked in a future release unless native access is enabled\n";
  for (const status of [1, 2]) {
    const input = await fixture({ signature: { status, stdout: "DOES NOT VERIFY", stderr: notices + "ERROR: Missing META-INF/MANIFEST.MF" } });
    const report = await inspectAndroidApk(input);
    expect(report.ok).toBe(status === 1); expect(report.signature).toBe(status === 1 ? "unsigned" : "unknown");
  }
});

test("ZIP or ELF alignment and architecture failures are not skipped", async () => {
  const input = await fixture({ align: 1, elf: elf.replace("AArch64", "ARM").replace("0x4000", "0x1000") });
  const report = await inspectAndroidApk(input);
  expect(report.ok).toBe(false); expect(report.issues.join(" ")).toContain("ZIP entries"); expect(report.issues.join(" ")).toContain("native machine");
});

test("a failed SDK command never becomes a passing empty inspection", async () => {
  const input = await fixture();
  await expect(inspectAndroidApk({ ...input, run: () => ({ status: 2, stdout: "", stderr: "bad APK" }) })).rejects.toThrow("exited 2");
});

test("duplicate or traversing native entries are rejected", async () => {
  for (const library of ["lib/arm64-v8a/libyurucommu_mobile_lib.so\nlib/arm64-v8a/libyurucommu_mobile_lib.so\n", "lib/../escape.so\n"]) {
    const input = await fixture({ library }); const report = await inspectAndroidApk(input);
    expect(report.ok).toBe(false);
    if (library.includes("..")) expect(input.calls.some(([file]) => file === "unzip")).toBe(false);
  }
});

test("metadata must refer to the same APK bytes throughout inspection", async () => {
  const input = await fixture();
  const report = await inspectAndroidApk({ ...input, run(file, args) {
    const result = input.run(file, args);
    if (file === "readelf") writeFileSync(input.apk, "a different APK");
    return result;
  } });
  expect(report.ok).toBe(false); expect(report.issues).toContain("APK changed during inspection");
});

test("help requires neither SDK nor signing inputs", () => {
  const result = Bun.spawnSync([process.execPath, path.resolve("scripts/inspect-android-apk.mjs"), "--help"], { env: { PATH: "" } });
  expect(result.exitCode).toBe(0); expect(result.stdout.toString()).toContain("not the native release or device gate");
});
