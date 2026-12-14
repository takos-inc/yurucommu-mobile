#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { inspectMobileReleaseIdentity } from "../../mobile-kit/scripts/mobile-release-identity.mjs";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const REQUIRED_OPTIONAL_CAMERA_FEATURES = [
  "android.hardware.camera.any",
  "android.hardware.camera",
  "android.hardware.camera.autofocus",
];
const HELP = `Inspect a Yurucommu Android APK without signing, installing, or publishing it.

Usage: bun run inspect:android-apk -- <apk> --build-tools <Android build-tools directory>
       [--require-signed] [--allow-debuggable] [--readelf <executable>]

Requires aapt, apksigner, zipalign, unzip, and readelf. Expected identity and
deep-link schemes come from this product's source. --require-signed requires a
valid APK signature; it does not establish the publisher's signing identity.
--allow-debuggable permits debug APKs for preflight inspection while keeping
release rejection as the default.
This is a static inspection, not the native release or device gate.
`;

function processClient(file, args, binary = false) {
  const result = spawnSync(file, args, {
    encoding: binary ? null : "utf8",
    maxBuffer: 512 * 1024 * 1024,
    timeout: 120_000,
    windowsHide: true,
  });
  if (result.error) throw new Error(`${path.basename(file)}: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function xmlTree(source) {
  const root = { tag: "root", attrs: {}, children: [] };
  const stack = [{ indent: -1, node: root }];
  for (const line of source.split(/\r?\n/u)) {
    const element = /^(\s*)E: ([^ (]+)/u.exec(line);
    if (element) {
      const indent = element[1].length;
      while (stack.at(-1).indent >= indent) stack.pop();
      const node = { tag: element[2], attrs: {}, children: [] };
      stack.at(-1).node.children.push(node);
      stack.push({ indent, node });
      continue;
    }
    const attribute = /^\s*A: ([^(\s=]+)(?:\([^)]*\))?=(.*)$/u.exec(line);
    if (!attribute) continue;
    const quoted = /^("(?:\\.|[^"\\])*")/u.exec(attribute[2]);
    stack.at(-1).node.attrs[attribute[1]] = quoted
      ? JSON.parse(quoted[1])
      : attribute[2].trim();
  }
  return root;
}

function descendants(node, tag) {
  return node.children.flatMap((child) => [
    ...(child.tag === tag ? [child] : []),
    ...descendants(child, tag),
  ]);
}

function booleanAttribute(value, fallback) {
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  const number = /\(type 0x12\)(0x[0-9a-f]+)$/iu.exec(value);
  if (number) return BigInt(number[1]) !== 0n;
  throw new Error("Unrecognized Android boolean attribute");
}

function named(filter, tag, name) {
  return filter.children.some((node) => node.tag === tag && node.attrs["android:name"] === name);
}

function knownUnsigned(result) {
  if (result.status !== 1) return false;
  // These JVM notices accompany the installed SDK, not signature failures.
  const jvmNotices = [
    /^WARNING: A restricted method in java\.lang\.System has been called$/u,
    /^WARNING: java\.lang\.System::loadLibrary has been called by org\.conscrypt\.NativeLibraryUtil in an unnamed module \(file:.+\)$/u,
    /^WARNING: Use --enable-native-access=ALL-UNNAMED to avoid a warning for callers in this module$/u,
    /^WARNING: Restricted methods will be blocked in a future release unless native access is enabled$/u,
  ];
  const lines = (String(result.stdout) + "\n" + String(result.stderr ?? "")).split(/\r?\n/u)
    .map((line) => line.trim()).filter((line) => line && !jvmNotices.some((notice) => notice.test(line)));
  return lines.length === 2 && lines[0] === "DOES NOT VERIFY" && lines[1] === "ERROR: Missing META-INF/MANIFEST.MF";
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngRgba(raw) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (bytes.length < 33 || bytes.subarray(0, 8).compare(PNG_SIGNATURE) !== 0) {
    return undefined;
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let palette;
  let trns;
  const idatChunks = [];
  let sawIhdr = false;
  let sawIend = false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) return undefined;
    const chunk = bytes.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (length !== 13 || sawIhdr) return undefined;
      sawIhdr = true;
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      if (chunk[10] !== 0 || chunk[11] !== 0 || chunk[12] !== 0) return undefined;
      if (width === 0 || height === 0 || width > 4096 || height > 4096) return undefined;
    } else if (type === "PLTE") {
      palette = chunk;
    } else if (type === "tRNS") {
      trns = chunk;
    } else if (type === "IDAT") {
      idatChunks.push(chunk);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr || !sawIend || idatChunks.length === 0) return undefined;
  const samplesPerPixel = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!samplesPerPixel) return undefined;
  if (colorType === 0 || colorType === 3) {
    if (![1, 2, 4, 8].includes(bitDepth)) return undefined;
  } else if (bitDepth !== 8) {
    return undefined;
  }
  if (colorType === 3 && !palette) return undefined;
  let inflated;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks));
  } catch {
    return undefined;
  }
  const bitsPerPixel = samplesPerPixel * bitDepth;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const filterBpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  if (inflated.length < height * (rowBytes + 1)) return undefined;
  const unpacked = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * (rowBytes + 1)];
    const srcRow = y * (rowBytes + 1) + 1;
    const dstRow = y * rowBytes;
    const prevRow = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const rawByte = inflated[srcRow + x];
      const left = x >= filterBpp ? unpacked[dstRow + x - filterBpp] : 0;
      const up = y > 0 ? unpacked[prevRow + x] : 0;
      const upLeft = y > 0 && x >= filterBpp ? unpacked[prevRow + x - filterBpp] : 0;
      let value;
      if (filter === 0) value = rawByte;
      else if (filter === 1) value = (rawByte + left) & 0xff;
      else if (filter === 2) value = (rawByte + up) & 0xff;
      else if (filter === 3) value = (rawByte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) value = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
      else return undefined;
      unpacked[dstRow + x] = value;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  const trnsGray = colorType === 0 && trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
  const trnsRgb =
    colorType === 2 && trns && trns.length >= 6
      ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)]
      : undefined;
  const scaleGray = bitDepth === 8 ? 1 : 255 / ((1 << bitDepth) - 1);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    for (let x = 0; x < width; x += 1) {
      const out = (y * width + x) * 4;
      if (colorType === 6) {
        const idx = rowStart + x * 4;
        rgba[out] = unpacked[idx];
        rgba[out + 1] = unpacked[idx + 1];
        rgba[out + 2] = unpacked[idx + 2];
        rgba[out + 3] = unpacked[idx + 3];
      } else if (colorType === 2) {
        const idx = rowStart + x * 3;
        const r = unpacked[idx];
        const g = unpacked[idx + 1];
        const b = unpacked[idx + 2];
        rgba[out] = r;
        rgba[out + 1] = g;
        rgba[out + 2] = b;
        rgba[out + 3] = trnsRgb && r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2] ? 0 : 255;
      } else if (colorType === 4) {
        const idx = rowStart + x * 2;
        const g = unpacked[idx];
        rgba[out] = g;
        rgba[out + 1] = g;
        rgba[out + 2] = g;
        rgba[out + 3] = unpacked[idx + 1];
      } else {
        const bitPos = x * bitDepth;
        const byte = unpacked[rowStart + (bitPos >> 3)];
        const shift = 8 - bitDepth - (bitPos & 7);
        const sample = (byte >> shift) & ((1 << bitDepth) - 1);
        if (colorType === 3) {
          const p = sample * 3;
          if (p + 2 >= palette.length) return undefined;
          rgba[out] = palette[p];
          rgba[out + 1] = palette[p + 1];
          rgba[out + 2] = palette[p + 2];
          rgba[out + 3] = trns && sample < trns.length ? trns[sample] : 255;
        } else {
          const g = Math.round(sample * scaleGray);
          rgba[out] = g;
          rgba[out + 1] = g;
          rgba[out + 2] = g;
          rgba[out + 3] = sample === trnsGray ? 0 : 255;
        }
      }
    }
  }
  return { width, height, rgba };
}

function pngImagesMatch(actualRaw, expectedRaw) {
  const actualBuf = Buffer.isBuffer(actualRaw) ? actualRaw : Buffer.from(actualRaw);
  const expectedBuf = Buffer.isBuffer(expectedRaw) ? expectedRaw : Buffer.from(expectedRaw);
  if (actualBuf.compare(expectedBuf) === 0) return true;
  const actual = decodePngRgba(actualBuf);
  const expected = decodePngRgba(expectedBuf);
  if (!actual || !expected) return false;
  if (actual.width !== expected.width || actual.height !== expected.height) return false;
  for (let i = 0; i < actual.rgba.length; i += 4) {
    const a = actual.rgba[i + 3];
    if (a !== expected.rgba[i + 3]) return false;
    if (
      a !== 0 &&
      (actual.rgba[i] !== expected.rgba[i] ||
        actual.rgba[i + 1] !== expected.rgba[i + 1] ||
        actual.rgba[i + 2] !== expected.rgba[i + 2])
    ) {
      return false;
    }
  }
  return true;
}

function resolveResourcePngEntries(resourcesDump, resourceId) {
  const idLower = resourceId.toLowerCase();
  const lines = resourcesDump.split(/\r?\n/u);
  const paths = [];
  let collecting = false;
  for (const line of lines) {
    const resMatch = /^\s*resource\s+(0x[0-9a-f]+)\b/iu.exec(line);
    if (resMatch) {
      collecting = resMatch[1].toLowerCase() === idLower;
      if (collecting) {
        const inline = /\b(res\/[^\s"']+\.png)\b/u.exec(line);
        if (inline) paths.push(inline[1]);
      }
      continue;
    }
    if (!collecting) continue;
    if (/^\s*(?:config\b|type\b|spec\b|Package\b)/u.test(line)) {
      collecting = false;
      continue;
    }
    const quoted = /"(res\/[^"\\]+\.png)"/u.exec(line);
    if (quoted) {
      paths.push(quoted[1]);
      continue;
    }
    const bare = /\(file\)\s+(res\/[^\s"']+\.png)/u.exec(line);
    if (bare) paths.push(bare[1]);
  }
  return [...new Set(paths)];
}

function safeResourceEntry(entry, ext) {
  if (typeof entry !== "string" || entry.includes("..")) return undefined;
  const pattern =
    ext === ".xml"
      ? /^res\/[A-Za-z0-9_./-]+\.xml$/u
      : /^res\/[A-Za-z0-9_./-]+\.png$/u;
  return pattern.test(entry) ? entry : undefined;
}

function manifestIssues(source, schemes, { allowDebuggable = false } = {}) {
  const tree = xmlTree(source);
  const applications = descendants(tree, "application");
  if (applications.length !== 1) return ["APK must declare exactly one application"];
  const application = applications[0];
  const issues = [];
  if (!application.attrs["android:icon"]) {
    issues.push("APK application must declare android:icon");
  }
  if (!allowDebuggable && booleanAttribute(application.attrs["android:debuggable"], false)) {
    issues.push("Release APK is debuggable");
  }
  if (booleanAttribute(application.attrs["android:allowBackup"], true)) {
    issues.push('APK must declare android:allowBackup="false"');
  }
  const usesFeatures = descendants(tree, "uses-feature");
  for (const featureName of REQUIRED_OPTIONAL_CAMERA_FEATURES) {
    const matching = usesFeatures.filter((node) => node.attrs["android:name"] === featureName);
    if (
      matching.length === 0 ||
      matching.some((node) => booleanAttribute(node.attrs["android:required"], true))
    ) {
      issues.push(
        `APK must declare optional camera feature ${featureName} with android:required="false"`,
      );
    }
  }
  for (const node of usesFeatures) {
    const name = node.attrs["android:name"];
    if (
      typeof name === "string" &&
      name.startsWith("android.hardware.camera.") &&
      !REQUIRED_OPTIONAL_CAMERA_FEATURES.includes(name) &&
      booleanAttribute(node.attrs["android:required"], true)
    ) {
      issues.push(`Camera feature ${name} must declare android:required="false"`);
    }
  }
  for (const scheme of schemes) {
    const registered = application.children.some((activity) =>
      ["activity", "activity-alias"].includes(activity.tag) &&
      booleanAttribute(activity.attrs["android:exported"], false) &&
      activity.children.some((filter) =>
        filter.tag === "intent-filter" &&
        named(filter, "action", "android.intent.action.VIEW") &&
        named(filter, "category", "android.intent.category.BROWSABLE") &&
        named(filter, "category", "android.intent.category.DEFAULT") &&
        filter.children.some((node) => node.tag === "data" && node.attrs["android:scheme"] === scheme),
      ),
    );
    if (!registered) issues.push(`Missing exported VIEW intent for scheme ${scheme}`);
  }
  const messaging = application.children.filter((node) => node.tag === "service" &&
    node.children.some((filter) => filter.tag === "intent-filter" && named(filter, "action", "com.google.firebase.MESSAGING_EVENT")));
  if (!messaging.length) issues.push("FCM messaging service intent is missing");
  if (messaging.some((service) => booleanAttribute(service.attrs["android:exported"], true))) issues.push("FCM messaging service must not be exported");
  return issues;
}

/** SDK process injection is for portable tests; the CLI always uses real tools. */
export async function inspectAndroidApk({
  apk,
  buildTools,
  readelf = "readelf",
  requireSigned = false,
  allowDebuggable = false,
  run = processClient,
}) {
  const identity = inspectMobileReleaseIdentity(appDir);
  if (identity.issues.length) throw new Error(identity.issues.map((issue) => issue.detail).join("; "));
  const version = identity.tauriConfig.version;
  if (typeof version !== "string" || !version) throw new Error("Product has no release version");
  const cargo = Bun.TOML.parse(await readFile(path.join(appDir, "src-tauri/Cargo.toml"), "utf8"));
  const library = cargo.lib?.name;
  if (typeof library !== "string" || !/^[A-Za-z0-9_]+$/u.test(library)) throw new Error("Product has no valid Cargo library name");
  const appLibrary = `lib${library}.so`;
  const schemes = [...new Set((identity.tauriConfig.plugins?.["deep-link"]?.mobile ?? []).flatMap((entry) => entry.scheme ?? []))];
  if (!schemes.length || schemes.some((scheme) => typeof scheme !== "string" || !scheme)) throw new Error("Product has no valid mobile deep-link scheme");
  const file = path.resolve(apk);
  if (!(await stat(file)).isFile()) throw new Error("APK must be a regular file");
  const report = { kind: "yurucommu.android-apk-inspection@v1", apk: file, sha256: createHash("sha256").update(await readFile(file)).digest("hex"),
    expected: { bundleId: identity.bundleId, version, schemes, appLibrary }, signature: "unknown", native: [], issues: [], releaseQualified: false,
    limits: "Static inspection only; authorized signer, device, OIDC, push delivery, store and deployed service are not verified." };
  const executable = (name) => path.join(path.resolve(buildTools), name + (process.platform === "win32" ? name === "apksigner" ? ".bat" : ".exe" : ""));
  function command(program, args, binary = false) {
    const result = run(program, args, binary);
    if (!result || !Number.isInteger(result.status)) throw new Error(`${path.basename(program)} did not return an exit status`);
    return result;
  }
  function success(program, args, binary = false) {
    const result = command(program, args, binary);
    if (result.status !== 0) throw new Error(`${path.basename(program)} exited ${result.status}: ${String(result.stderr ?? "").slice(0, 1000)}`);
    return result.stdout;
  }
  const badging = String(success(executable("aapt"), ["dump", "badging", file]));
  const packageLine = /^package: name='([^']+)'[^\n]* versionName='([^']+)'/mu.exec(badging);
  if (!packageLine || packageLine[1] !== identity.bundleId || packageLine[2] !== version) {
    report.issues.push("APK package or version does not match product source");
    return { ...report, ok: false };
  }
  const manifestSource = String(
    success(executable("aapt"), ["dump", "xmltree", file, "AndroidManifest.xml"]),
  );
  report.issues.push(
    ...manifestIssues(manifestSource, schemes, { allowDebuggable }),
  );
  const manifestIconAttr =
    descendants(xmlTree(manifestSource), "application")[0]?.attrs["android:icon"];
  const manifestIconRef =
    typeof manifestIconAttr === "string"
      ? /^@(0x[0-9a-f]+)$/iu.exec(manifestIconAttr)?.[1]
      : undefined;
  const signed = command(executable("apksigner"), ["verify", "--verbose", file]);
  if (signed.status === 0) report.signature = "verified";
  else if (knownUnsigned(signed)) report.signature = "unsigned";
  else report.issues.push("APK signature verification failed");
  if (requireSigned && report.signature !== "verified") report.issues.push("A verified APK signature is required");
  const aligned = command(executable("zipalign"), ["-c", "-P", "16", "4", file]);
  if (aligned.status !== 0) report.issues.push("APK ZIP entries are not 16 KiB aligned");
  const entries = String(success(executable("aapt"), ["list", file])).split(/\r?\n/u).filter(Boolean);
  let cachedResourcesDump;
  const getResourcesDump = () => {
    cachedResourcesDump ??= String(
      success(executable("aapt"), ["dump", "--values", "resources", file]),
    );
    return cachedResourcesDump;
  };
  const expectedLauncherIconPath = path.join(appDir, "src-tauri/icons/android/mipmap-xxxhdpi/ic_launcher.png");
  const expectedForegroundIconPath = path.join(
    appDir,
    "src-tauri/icons/android/mipmap-xxxhdpi/ic_launcher_foreground.png",
  );
  const applicationIcon640 = /^application-icon-640:'([^']+)'/mu.exec(badging)?.[1];
  const applicationIconAnydpi = /^application-icon-65534:'([^']+)'/mu.exec(badging)?.[1];
  const applicationDefaultIcon = /^application:[^\n]*\bicon='([^']+)'/mu.exec(badging)?.[1];
  let referencedLauncher = safeResourceEntry(
    applicationIcon640?.endsWith(".png")
      ? applicationIcon640
      : applicationDefaultIcon?.endsWith(".png")
        ? applicationDefaultIcon
        : undefined,
    ".png",
  );
  // On minSdk >= 26 APKs, aapt dump badging reports the anydpi-v26 adaptive XML
  // for application-icon-640 too. Resolve the raster xxxhdpi PNG directly from
  // the manifest's android:icon resource ID in resources.arsc.
  if (
    !referencedLauncher &&
    manifestIconRef &&
    (applicationIcon640?.endsWith(".xml") || applicationDefaultIcon?.endsWith(".xml"))
  ) {
    const resolvedRaster = resolveResourcePngEntries(
      getResourcesDump(),
      manifestIconRef,
    ).filter(
      (candidate) =>
        Boolean(safeResourceEntry(candidate, ".png")) && entries.includes(candidate),
    );
    referencedLauncher = resolvedRaster.find((candidate) =>
      /^res\/mipmap-xxxhdpi(?:-v\d+)?\/[^/]+\.png$/u.test(candidate),
    );
  }
  if (!referencedLauncher || !entries.includes(referencedLauncher)) {
    report.issues.push("APK referenced mipmap-xxxhdpi launcher icon is missing");
  } else {
    const actualIconBytes = success("unzip", ["-p", file, referencedLauncher], true);
    const expectedIconBytes = await readFile(expectedLauncherIconPath);
    if (!pngImagesMatch(actualIconBytes, expectedIconBytes)) {
      report.issues.push(
        `APK launcher icon (${referencedLauncher}) does not match product icon (non-template icon required)`,
      );
    }
  }
  if (existsSync(expectedForegroundIconPath)) {
    const adaptiveXml = safeResourceEntry(
      applicationIconAnydpi?.endsWith(".xml")
        ? applicationIconAnydpi
        : applicationIcon640?.endsWith(".xml")
          ? applicationIcon640
          : applicationDefaultIcon?.endsWith(".xml")
            ? applicationDefaultIcon
            : undefined,
      ".xml",
    );
    if (!adaptiveXml || !entries.includes(adaptiveXml)) {
      report.issues.push("APK referenced adaptive launcher icon XML is missing");
    } else {
      const adaptiveTree = xmlTree(
        String(success(executable("aapt"), ["dump", "xmltree", file, adaptiveXml])),
      );
      const adaptiveRoot = descendants(adaptiveTree, "adaptive-icon")[0];
      const foregroundNode = adaptiveRoot
        ? descendants(adaptiveRoot, "foreground")[0]
        : undefined;
      const drawableRef = foregroundNode?.attrs["android:drawable"];
      let foregroundEntry;
      if (typeof drawableRef === "string") {
        const refIdMatch = /^@(0x[0-9a-f]+)$/iu.exec(drawableRef);
        if (refIdMatch) {
          const resolved = resolveResourcePngEntries(
            getResourcesDump(),
            refIdMatch[1],
          ).filter((candidate) =>
            Boolean(safeResourceEntry(candidate, ".png")) && entries.includes(candidate),
          );
          foregroundEntry = resolved.find((candidate) =>
            /^res\/mipmap-xxxhdpi(?:-v\d+)?\/[^/]+\.png$/u.test(candidate),
          );
        } else {
          const direct = safeResourceEntry(drawableRef, ".png");
          if (direct && entries.includes(direct)) foregroundEntry = direct;
        }
      }
      if (!foregroundEntry) {
        report.issues.push(
          `APK adaptive launcher foreground icon referenced by ${adaptiveXml} is missing`,
        );
      } else {
        const actualForegroundBytes = success("unzip", ["-p", file, foregroundEntry], true);
        const expectedForegroundBytes = await readFile(expectedForegroundIconPath);
        if (!pngImagesMatch(actualForegroundBytes, expectedForegroundBytes)) {
          report.issues.push(
            `APK adaptive launcher foreground icon (${foregroundEntry}) does not match product icon (non-template icon required)`,
          );
        }
      }
    }
  }
  const libraries = entries.filter((name) => name.startsWith("lib/") && name.endsWith(".so"));
  if (!libraries.length) report.issues.push("APK has no native libraries");
  if (new Set(libraries).size !== libraries.length) report.issues.push("Duplicate native archive entries");
  const abis = [...new Set(libraries.map((name) => name.split("/")[1]))];
  for (const abi of abis) if (!libraries.includes(`lib/${abi}/${appLibrary}`)) report.issues.push(`App native library is missing for ${abi}`);
  const declared = [...(badging.match(/^native-code:\s*(.*)$/mu)?.[1] ?? "").matchAll(/'([^']+)'/gu)].map((match) => match[1]);
  if (JSON.stringify([...declared].sort()) !== JSON.stringify([...abis].sort())) report.issues.push("APK declared and packaged native ABIs disagree");
  const machines = { "arm64-v8a": "AArch64", "armeabi-v7a": "ARM", x86: "Intel 80386", x86_64: "Advanced Micro Devices X86-64" };
  const scratch = await mkdtemp(path.join(tmpdir(), "yurucommu-apk-inspection-"));
  try {
    for (const [index, name] of libraries.entries()) {
      const entry = /^lib\/([^/]+)\/[A-Za-z0-9_.+-]+\.so$/u.exec(name);
      if (!entry || !machines[entry[1]]) { report.issues.push(`Unsupported native library entry: ${name}`); continue; }
      const bytes = success("unzip", ["-p", file, name], true);
      const extracted = path.join(scratch, `${index}.so`);
      await writeFile(extracted, bytes, { mode: 0o600, flag: "wx" });
      const elf = String(success(readelf, ["-W", "-h", "-l", extracted]));
      const machine = /^\s*Machine:\s*(.+)$/mu.exec(elf)?.[1]?.trim();
      const loads = elf.split(/\r?\n/u).filter((line) => /^\s*LOAD\s/u.test(line)).map((line) => line.trim().split(/\s+/u));
      const loadAligned = loads.length > 0 && loads.every((row) => {
        const align = row.at(-1);
        if (![row[1], row[2], align].every((value) => /^0x[0-9a-f]+$/iu.test(value ?? ""))) return false;
        const size = BigInt(align);
        return size >= 16384n && size % 16384n === 0n && BigInt(row[1]) % size === BigInt(row[2]) % size;
      });
      if (machine !== machines[entry[1]] || !loadAligned) report.issues.push(`Invalid native machine or 16 KiB LOAD alignment: ${name}`);
      report.native.push({ entry: name, machine, loadAligned, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
  if (createHash("sha256").update(await readFile(file)).digest("hex") !== report.sha256) report.issues.push("APK changed during inspection");
  return { ...report, ok: report.issues.length === 0 };
}

export async function main(args = process.argv.slice(2)) {
  args = [...args];
  if (args[0] === "--") args.shift();
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) { process.stdout.write(HELP); return 0; }
  const options = { apk: args.shift() };
  while (args.length) {
    const flag = args.shift();
    if (flag === "--require-signed") options.requireSigned = true;
    else if (flag === "--allow-debuggable") options.allowDebuggable = true;
    else if (["--build-tools", "--readelf"].includes(flag) && args.length) options[flag === "--build-tools" ? "buildTools" : "readelf"] = args.shift();
    else throw new Error(`Unknown or incomplete argument: ${flag}`);
  }
  if (!options.apk || !options.buildTools) throw new Error(HELP);
  const report = await inspectAndroidApk(options);
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  return report.ok ? 0 : 1;
}

if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
