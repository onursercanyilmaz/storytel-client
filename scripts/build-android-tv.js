#!/usr/bin/env node
"use strict";

const { execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = path.resolve(__dirname, "..");
const androidDir = path.join(root, "android");
const assetsWebDir = path.join(androidDir, "app", "src", "main", "assets", "web");
const distAndroidDir = path.join(root, "dist-android");
const outDir = path.join(root, "out");
const apiDir = path.join(root, "src", "app", "api");
const apiBackupDir = path.join(root, ".api-export-backup");

const skipGradle = process.argv.includes("--web-only");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const version = pkg.version || "1.1.5";

function findAndroidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(os.homedir(), "Library", "Android", "sdk"),
    path.join(os.homedir(), "Android", "Sdk"),
    "/opt/homebrew/share/android-commandlinetools",
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

function findGradleCommand() {
  if (fs.existsSync(path.join(androidDir, "gradlew"))) {
    return "./gradlew";
  }
  const distsDir = path.join(os.homedir(), ".gradle", "wrapper", "dists");
  if (fs.existsSync(distsDir)) {
    const stack = [distsDir];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.name === "gradle" && cur.endsWith(`${path.sep}bin`)) {
          return full;
        }
      }
    }
  }
  return "gradle";
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function exportWebUi() {
  if (fs.existsSync(apiBackupDir)) {
    throw new Error("Previous .api-export-backup exists; resolve manually before building.");
  }

  let movedApi = false;
  try {
    if (fs.existsSync(apiDir)) {
      fs.renameSync(apiDir, apiBackupDir);
      movedApi = true;
    }
    fs.rmSync(path.join(root, ".next"), { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });

    console.log("[android-tv] Building Next.js static export for Android WebView...");
    execSync("npx next build", {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, NEXT_OUTPUT: "export" },
    });
  } finally {
    if (movedApi && fs.existsSync(apiBackupDir) && !fs.existsSync(apiDir)) {
      fs.renameSync(apiBackupDir, apiDir);
    }
  }

  if (!fs.existsSync(path.join(outDir, "index.html"))) {
    throw new Error("Static export did not produce out/index.html");
  }

  fs.rmSync(assetsWebDir, { recursive: true, force: true });
  copyDir(outDir, assetsWebDir);
  console.log("[android-tv] Bundled web assets into:", assetsWebDir);
}

function buildApk() {
  const sdkDir = findAndroidSdk();
  if (sdkDir) {
    const localProps = path.join(androidDir, "local.properties");
    const escaped = sdkDir.replace(/\\/g, "\\\\");
    fs.writeFileSync(localProps, `sdk.dir=${escaped}\n`, "utf8");
    console.log("[android-tv] Using Android SDK:", sdkDir);
  }

  const gradleCmd = findGradleCommand();
  console.log(`[android-tv] Building Android TV APK via ${gradleCmd}...`);
  execSync(`${gradleCmd} assembleRelease --no-daemon`, {
    cwd: androidDir,
    stdio: "inherit",
    env: {
      ...process.env,
      ...(sdkDir ? { ANDROID_HOME: sdkDir, ANDROID_SDK_ROOT: sdkDir } : {}),
    },
  });

  const builtApk = path.join(
    androidDir,
    "app",
    "build",
    "outputs",
    "apk",
    "release",
    "app-release.apk",
  );
  if (!fs.existsSync(builtApk)) {
    throw new Error(`Expected APK not found at ${builtApk}`);
  }

  fs.mkdirSync(distAndroidDir, { recursive: true });
  const outApk = path.join(
    distAndroidDir,
    `Storytel-Client-AndroidTV-${version}.apk`,
  );
  fs.copyFileSync(builtApk, outApk);
  console.log(`[android-tv] APK ready: ${outApk}`);
}

exportWebUi();
if (!skipGradle) {
  buildApk();
}
