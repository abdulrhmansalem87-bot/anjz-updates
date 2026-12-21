#!/usr/bin/env node
"use strict";
/*
  ANJZ publish — نشر نسخة بأمر واحد، مفيش خطوة يدوية.

  أوامر:
    node publish.mjs keygen  --out ~/.anjz/anjz-signing.key
    node publish.mjs publish --build 172 --tag v1.9.0 --exe dist/ANJZ-172-Setup.exe --key ~/.anjz/anjz-signing.key [--repo owner/name] [--part-size 25165824] [--replace] [--dry-run]
    node publish.mjs verify  [--repo owner/name] [--pub ~/.anjz/anjz-signing.key.pub]

  التوكن: من البيئة GITHUB_TOKEN فقط (ممنوع في سطر الأوامر).
  صفر تبعيات: Node 18+ بس (fetch + crypto + fs).

  الترتيب اللي السكربت بيفرضه:
    الأجزاء ترفع → تتنزّل تاني من الروابط العامة وتتحقق → البيان يتوقّع ويتعمل commit في نفس اللحظة (آخر خطوة)
    → نتحقق من البيان من الشبكة زي التطبيق بالظبط. أي فشل = مفيش نشر وexit غير صفري.
*/

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const API = "https://api.github.com";
const UPLOADS = "https://uploads.github.com";
const DEFAULT_REPO = "abdulrhmansalem87-bot/anjz-updates";
const PART_SIZE_DEFAULT = 25 * 1024 * 1024; // 25MB — نفس المقاس اللي اتجرب، وممكن نكبره مع رفع API
const KEY_ID = "anjz-1";

/* ------------------------------- helpers ------------------------------- */

function die(msg, code) {
  console.error("✖ " + msg);
  process.exit(code || 1);
}
function log(msg) {
  console.log("• " + msg);
}
function ok(msg) {
  console.log("✔ " + msg);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[k] = true;
    else {
      out[k] = next;
      i++;
    }
  }
  return out;
}

// JSON قانوني: مفاتيح مرتبة، بدون مسافات — نفس البايتات اللي بتتوقّع واللي بتتحقق
function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object")
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(v[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(v);
}

function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const s = fs.createReadStream(p);
    s.on("data", (d) => h.update(d));
    s.on("error", reject);
    s.on("end", () => resolve(h.digest("hex")));
  });
}

function sha256Buf(b) {
  return crypto.createHash("sha256").update(b).digest("hex");
}

function human(n) {
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return n.toFixed(i ? 1 : 0) + u[i];
}

function token() {
  const t = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!t) die("GITHUB_TOKEN مش موجود في البيئة. حطه: export GITHUB_TOKEN=... (صلاحية repo بس)", 2);
  return t;
}

async function gh(method, url, body, isUpload) {
  const headers = {
    Authorization: "Bearer " + token(),
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "anjz-publish",
  };
  let payload;
  if (isUpload) {
    payload = body; // FormData
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const r = await fetch(url, { method, headers, body: payload });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (e) {
    json = null;
  }
  if (!r.ok) {
    const m = (json && (json.message || json.error)) || text.slice(0, 300);
    const e = new Error("GitHub " + r.status + " " + method + " " + url.replace(API, "").replace(UPLOADS, "") + " → " + m);
    e.status = r.status;
    throw e;
  }
  return json;
}

// تحميل عام بدون توكن — نفس اللي التطبيق بيعمله
async function publicGet(url, dest) {
  const r = await fetch(url, { headers: { "User-Agent": "anjz-verify" }, redirect: "follow" });
  if (!r.ok) throw new Error("HTTP " + r.status + " " + url);
  if (!dest) {
    const b = Buffer.from(await r.arrayBuffer());
    return { buf: b, len: b.length };
  }
  const h = crypto.createHash("sha256");
  let len = 0;
  const out = fs.createWriteStream(dest);
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    len += value.length;
    h.update(value);
    if (!out.write(Buffer.from(value))) await new Promise((res) => out.once("drain", res));
  }
  await new Promise((res, rej) => out.end((e) => (e ? rej(e) : res())));
  return { len, sha256: h.digest("hex") };
}

/* ------------------------------- keygen ------------------------------- */

function keygen(args) {
  const out = args.out || path.join(os.homedir(), ".anjz", "anjz-signing.key");
  if (fs.existsSync(out)) die("الملف موجود بالفعل: " + out + " — متعملش مفتاح تاني بالغلط (هيكسر كل النسخ القديمة).", 2);
  fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const priv = privateKey.export({ type: "pkcs8", format: "pem" });
  fs.writeFileSync(out, priv, { mode: 0o600 });
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  fs.writeFileSync(out + ".pub", pubPem, { mode: 0o644 });
  console.log("");
  ok("المفتاح الخاص: " + out + "  (احتفظ بيه بره الريبو — لو ضاع، كل النسخ القديمة مش هتقبل تحديثات)");
  ok("المفتاح العام: " + out + ".pub");
  console.log("");
  console.log("الصق ده في main.js مرة واحدة (ثابت، مش بيتغير):");
  console.log("");
  console.log("const ANJZ_UPDATE_PUBKEY = `" + pubPem.trim() + "`;");
  console.log("");
  process.exit(0);
}

/* ------------------------------- verify ------------------------------- */

async function fetchManifest(repo) {
  // من الـAPI مش raw: raw.githubusercontent بيرجّع كاش قديم (شوفنا 162 بدل 170)
  const j = await publicGet(API + "/repos/" + repo + "/contents/version.json?ref=main");
  const meta = JSON.parse(j.buf.toString("utf8"));
  const bytes = Buffer.from(meta.content || "", "base64");
  const s = await publicGet(API + "/repos/" + repo + "/contents/version.json.sig?ref=main");
  const sigMeta = JSON.parse(s.buf.toString("utf8"));
  return { bytes, sig: Buffer.from(sigMeta.content || "", "base64"), meta };
}

function verifySig(bytes, sigFile, pubPem) {
  let env;
  try {
    env = JSON.parse(sigFile.toString("utf8"));
  } catch (e) {
    return { ok: false, reason: "sig file is not JSON" };
  }
  if (!env || env.alg !== "ed25519" || !env.sig) return { ok: false, reason: "unsupported signature envelope" };
  if (env.keyId && env.keyId !== KEY_ID) return { ok: false, reason: "unknown keyId " + env.keyId };
  const okv = crypto.verify(null, bytes, pubPem, Buffer.from(env.sig, "base64"));
  return { ok: okv, reason: okv ? "" : "signature mismatch" };
}

async function verify(args) {
  const repo = args.repo || DEFAULT_REPO;
  const pubPath = args.pub || path.join(os.homedir(), ".anjz", "anjz-signing.key.pub");
  if (!fs.existsSync(pubPath)) die("مفيش مفتاح عام في " + pubPath + " — مرر --pub", 2);
  const pubPem = fs.readFileSync(pubPath);

  log("بنقرا البيان من " + repo + " (API، مش raw)");
  let man;
  try {
    man = await fetchManifest(repo);
  } catch (e) {
    if (/version\.json\.sig/.test(e.message) && /404/.test(e.message))
      die("البيان المنشور غير موقّع (مفيش version.json.sig) — التطبيق لازم يرفض التحديث ده", 4);
    die("مش قادر أقرا البيان: " + e.message, 3);
  }

  const v = verifySig(man.bytes, man.sig, pubPem);
  if (!v.ok) die("البيان غير موثوق: " + v.reason + " — التطبيق لازم يرفض التحديث ده", 4);
  ok("توقيع البيان صح");

  const m = JSON.parse(man.bytes.toString("utf8"));
  const inst = m.installer;
  if (!inst || !Array.isArray(inst.parts) || !inst.parts.length) die("البيان مفيهوش أجزاء", 5);
  log("النسخة " + m.version + " (rev " + (m.rev || 0) + ") · " + inst.parts.length + " جزء · " + human(inst.size));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anjz-verify-"));
  const joined = path.join(tmp, "joined.exe");
  const out = fs.createWriteStream(joined);
  let total = 0;
  for (let i = 0; i < inst.parts.length; i++) {
    const p = inst.parts[i];
    const dest = path.join(tmp, "part" + String(i).padStart(2, "0"));
    const r = await publicGet(p.url, dest);
    if (r.len !== p.size) die("الجزء " + p.name + " حجمه " + r.len + " مش " + p.size, 6);
    if (r.sha256 !== p.sha256) die("الجزء " + p.name + " sha256 مختلف:\n  متوقع " + p.sha256 + "\n  فعلي  " + r.sha256, 6);
    total += r.len;
    await new Promise((res, rej) => {
      const s = fs.createReadStream(dest);
      s.on("data", (d) => out.write(d));
      s.on("end", res);
      s.on("error", rej);
    });
    log("جزء " + (i + 1) + "/" + inst.parts.length + " ✔ " + human(p.size));
  }
  await new Promise((res) => out.end(res));

  if (total !== inst.size) die("الحجم المجموع " + total + " مش " + inst.size, 7);
  const fin = await sha256File(joined);
  if (fin !== inst.sha256) die("sha256 للملف المجموع مختلف:\n  متوقع " + inst.sha256 + "\n  فعلي  " + fin, 7);
  ok("الملف المجموع سليم: " + human(total) + " · sha256 " + fin);
  ok("النسخة " + m.version + " كاملة وجاهزة — " + inst.name);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
}

/* ------------------------------- publish ------------------------------- */

async function currentManifest(repo) {
  try {
    const j = await gh("GET", API + "/repos/" + repo + "/contents/version.json?ref=main");
    const bytes = Buffer.from(j.content || "", "base64");
    return { json: JSON.parse(bytes.toString("utf8")), sha: j.sha };
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

async function ensureRelease(repo, tag, build) {
  try {
    const rel = await gh("GET", API + "/repos/" + repo + "/releases/tags/" + encodeURIComponent(tag));
    return rel;
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  const rel = await gh("POST", API + "/repos/" + repo + "/releases", {
    tag_name: tag,
    name: "ANJZ " + build,
    body: "ANJZ build " + build,
    draft: false,
    prerelease: false,
  });
  return rel;
}

async function uploadPart(repo, rel, name, buf, replace) {
  const assets = await gh("GET", API + "/repos/" + repo + "/releases/" + rel.id + "/assets?per_page=100");
  const hit = assets.find((a) => a.name === name);
  if (hit) {
    if (!replace) die("الأصل " + name + " موجود بالفعل على " + rel.tag_name + " — استخدم --replace لو ده إعادة رفع مقصودة", 8);
    log("بمسح الأصل القديم " + name);
    await gh("DELETE", API + "/repos/" + repo + "/releases/assets/" + hit.id);
  }
  const fd = new FormData();
  fd.append("file", new Blob([buf]), name);
  const url = UPLOADS + "/repos/" + repo + "/releases/" + rel.id + "/assets?name=" + encodeURIComponent(name);
  const r = await gh("POST", url, fd, true);
  return r;
}

async function resolveReleaseParts(repo, tag, wantName) {
  const rel = await gh("GET", API + "/repos/" + repo + "/releases/tags/" + encodeURIComponent(tag));
  const assets = rel.assets || [];
  if (!assets.length) die("الريلز " + tag + " مفيهوش أصول", 14);
  let pick = [];
  if (wantName) {
    const exact = assets.find((a) => a.name === wantName);
    if (exact) pick = [exact];
    else {
      const stem = wantName.replace(/\.exe$/i, "");
      pick = assets.filter((a) => a.name.indexOf(stem + ".part") === 0).sort((a, b) => a.name.localeCompare(b.name));
    }
  }
  if (!pick.length) {
    const exes = assets.filter((a) => /\.exe$/i.test(a.name));
    if (exes.length === 1) pick = exes;
  }
  if (!pick.length) die("مش عارف أحدد الأصل على " + tag + " — مرر --exe باسم الأصل بالظبط", 14);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anjz-rel-"));
  const joined = path.join(tmp, "joined.exe");
  const out = fs.createWriteStream(joined);
  const parts = [];
  let total = 0;
  for (const a of pick) {
    const dest = path.join(tmp, a.name.replace(/[^\w.\-]/g, "_"));
    const r = await publicGet(a.browser_download_url, dest);
    if (r.len !== a.size) die("حجم " + a.name + " على GitHub " + a.size + " لكن المنزّل " + r.len, 14);
    total += r.len;
    parts.push({ name: a.name, size: r.len, sha256: r.sha256, url: a.browser_download_url });
    await new Promise((res, rej) => {
      const st = fs.createReadStream(dest);
      st.on("data", (d) => out.write(d));
      st.on("end", res);
      st.on("error", rej);
    });
    log("نزّل وتحقّق " + a.name + " · " + human(r.len));
  }
  await new Promise((res) => out.end(res));
  const totalSha = await sha256File(joined);
  fs.rmSync(tmp, { recursive: true, force: true });
  const name = pick.length === 1 ? pick[0].name : (wantName ? path.basename(wantName) : pick[0].name.replace(/\.part\d+$/, ".exe"));
  return { parts, total, totalSha, name };
}

async function publish(args) {
  const repo = args.repo || DEFAULT_REPO;
  const build = Number(args.build);
  const tag = String(args.tag || "");
  const keyPath = args.key || path.join(os.homedir(), ".anjz", "anjz-signing.key");
  const partSize = Number(args["part-size"] || PART_SIZE_DEFAULT);
  const dry = !!args["dry-run"];
  const replace = !!args.replace;
  const skip = !!args["skip-upload"];

  if (!build || !tag) die("لازم --build و--tag", 2);
  if (!skip && !args.exe) die("لازم --exe (أو --skip-upload لو الأصول مرفوعة بالفعل)", 2);
  if (!fs.existsSync(keyPath)) die("مفيش مفتاح توقيع في " + keyPath + " — اعمل واحد: node publish.mjs keygen", 2);
  const privPem = fs.readFileSync(keyPath);
  const pubPem = fs.existsSync(keyPath + ".pub")
    ? fs.readFileSync(keyPath + ".pub")
    : crypto.createPublicKey(privPem).export({ type: "spki", format: "pem" });

  let parts = [];
  let size = 0;
  let sha = "";
  let base = "";

  if (skip) {
    /* الأصول اترفعت من مكان تاني (مثلاً GitHub Actions). البصمة المتوقعة بتيجي من ملخص البناء،
       وبنطابق اللي على GitHub عليها قبل التوقيع — ممنوع توقيع ملف مش عارفين مصدره. */
    const expected = String(args.sha256 || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) die("--skip-upload محتاج --sha256 (٦٤ حرف) من ملخص تشغيل البناء", 2);
    log("بنقرا أصول الريلز " + tag + " وبنطابقها مع البصمة المتوقعة");
    const r = await resolveReleaseParts(repo, tag, args.exe ? path.basename(args.exe) : "");
    if (r.totalSha !== expected) die("اللي على GitHub بصمته " + r.totalSha + " مش " + expected + " — مفيش توقيع", 13);
    parts = r.parts;
    size = r.total;
    sha = r.totalSha;
    base = r.name;
    ok("الأصل على GitHub مطابق للبصمة: " + base + " · " + human(size));
  } else {
    const exe = args.exe;
    if (!fs.existsSync(exe)) die("مفيش ملف: " + exe, 2);
    size = fs.statSync(exe).size;
    sha = await sha256File(exe);
    base = path.basename(exe);
    const nameNoExt = base.replace(/\.exe$/i, "");
    log("الملف: " + base + " · " + human(size) + " · sha256 " + sha);

    if (!dry) {
      const cur = await currentManifest(repo);
      if (cur && cur.json) {
        const cv = Number(cur.json.version || 0);
        const crv = Number(cur.json.rev || 0);
        if (build < cv) die("النسخة " + build + " أقدم من المنشور " + cv + " — ممنوع النزول لنسخة أقدم", 9);
        if (build === cv && !replace) die("النسخة " + build + " منشورة بالفعل (rev " + crv + ") — زوّد البناء أو استخدم --replace", 9);
        log("المنشور حاليًا: " + cv + " (rev " + crv + ")");
      } else {
        log("مفيش بيان منشور — أول نشر");
      }
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anjz-pub-"));
    const nParts = Math.max(1, Math.ceil(size / partSize));
    const fd = fs.openSync(exe, "r");
    try {
      for (let i = 0; i < nParts; i++) {
        const want = Math.min(partSize, size - i * partSize);
        const buf = Buffer.allocUnsafe(want);
        let got = 0;
        while (got < want) got += fs.readSync(fd, buf, got, want - got, i * partSize + got);
        const name = nParts === 1 ? base : nameNoExt + ".part" + String(i + 1).padStart(2, "0");
        const pp = path.join(tmp, name);
        fs.writeFileSync(pp, buf);
        parts.push({ name, size: buf.length, sha256: sha256Buf(buf), url: "" });
        log("جزء " + (i + 1) + "/" + nParts + " · " + name + " · " + human(buf.length));
      }
    } finally {
      fs.closeSync(fd);
    }

    if (!dry) {
      const rel = await ensureRelease(repo, tag, build);
      log("الريلز: " + rel.tag_name + " (id " + rel.id + ")");
      for (const p of parts) {
        const buf = fs.readFileSync(path.join(tmp, p.name));
        const a = await uploadPart(repo, rel, p.name, buf, replace);
        p.url = a.browser_download_url;
        ok("اترفع " + p.name + " → " + p.url);
      }
      for (const p of parts) {
        const r = await publicGet(p.url);
        if (r.len !== p.size) die("بعد الرفع: " + p.name + " حجمه " + r.len + " مش " + p.size, 10);
        if (sha256Buf(r.buf) !== p.sha256) die("بعد الرفع: " + p.name + " sha256 مختلف", 10);
        ok("اتحقق من الرابط العام " + p.name);
      }
    } else {
      for (const p of parts) p.url = "https://github.com/" + repo + "/releases/download/" + tag + "/" + p.name;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const manifest = {
    version: build,
    rev: 0,
    tag,
    releasedAt: new Date().toISOString(),
    installer: {
      name: base,
      size,
      sha256: sha,
      parts: parts.map((p) => ({ name: p.name, size: p.size, sha256: p.sha256, url: p.url })),
    },
  };
  const bytes = Buffer.from(canonical(manifest), "utf8");
  const sig = crypto.sign(null, bytes, privPem);
  const sigEnv = Buffer.from(JSON.stringify({ alg: "ed25519", keyId: KEY_ID, sig: sig.toString("base64") }), "utf8");
  ok("البيان موقّع · " + bytes.length + " بايت");

  if (!dry) {
    const files = [
      { path: "version.json.sig", content: sigEnv },
      { path: "version.json", content: bytes },
    ];
    try {
      const rl = await gh("GET", API + "/repos/" + repo + "/contents/releases.json?ref=main");
      const old = JSON.parse(Buffer.from(rl.content || "", "base64").toString("utf8"));
      old.builds = Array.isArray(old.builds) ? old.builds : [];
      old.builds.push({ build, tag, name: base, size, sha256: sha, at: manifest.releasedAt });
      files.push({ path: "releases.json", content: Buffer.from(JSON.stringify(old, null, 1) + "\n", "utf8") });
    } catch (e) {
      if (e.status !== 404) throw e;
      files.push({ path: "releases.json", content: Buffer.from(JSON.stringify({ builds: [{ build, tag, name: base, size, sha256: sha, at: manifest.releasedAt }] }, null, 1) + "\n", "utf8") });
    }
    for (const f of files) {
      let sha0 = null;
      try {
        const ex = await gh("GET", API + "/repos/" + repo + "/contents/" + f.path + "?ref=main");
        sha0 = ex.sha;
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      const body = { message: "publish " + build + " (" + f.path + ")", content: f.content.toString("base64"), branch: "main" };
      if (sha0) body.sha = sha0;
      await gh("PUT", API + "/repos/" + repo + "/contents/" + f.path, body);
      ok("اتكتب " + f.path);
    }
  } else {
    console.log("\n--- dry-run: البيان ---\n" + bytes.toString("utf8") + "\n-----------------------\n");
  }

  if (!dry) {
    const man = await fetchManifest(repo);
    const v = verifySig(man.bytes, man.sig, pubPem);
    if (!v.ok) die("التحقق النهائي فشل: " + v.reason, 11);
    const m = JSON.parse(man.bytes.toString("utf8"));
    if (Number(m.version) !== build) die("البيان اللي على الشبكة نسخته " + m.version + " مش " + build, 11);
    ok("التحقق النهائي: البيان موقّع · النسخة " + m.version + " · " + m.installer.parts.length + " جزء على الشبكة");
  }

  console.log("\nالنسخة " + build + " جاهزة.\n  sha256: " + sha + "\n  الحجم:  " + human(size) + "\n  التاج:  " + tag);
  process.exit(0);
}

/* ------------------------------- main ------------------------------- */

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  try {
    if (cmd === "keygen") return keygen(args);
    if (cmd === "publish") return await publish(args);
    if (cmd === "verify") return await verify(args);
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
    process.exit(2);
  } catch (e) {
    die(e && e.message ? e.message : String(e), e && e.status === 401 ? 12 : 1);
  }
})();
