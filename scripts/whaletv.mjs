import fs from "node:fs";
import zlib from "node:zlib";
import { chromium } from "playwright-core";

const base = "https://" + ["rlaxx", "zeasn", "tv"].join(".");
const web = "https://" + ["watch", "whaletvplus", "com"].join(".");
const cdnHost = ["d3b6luslimvglo", "cloudfront", "net"].join(".");
const cdn = "https://" + cdnHost + "/images/79/rlaxximages/channels-rescaled";
const cacheFile = "desc-cache.json";

let cache = { byId: {}, byTitle: {} };
try {
  if (fs.existsSync(cacheFile)) {
    const p = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    cache = { byId: p?.byId || {}, byTitle: p?.byTitle || {} };
  }
} catch {}

const norm = (s = "") => String(s).trim().toLowerCase().replace(/\s+/g, " ");
const getSlug = (c) => (typeof c?.imageIdentifier === "string" ? c.imageIdentifier.trim() : "");
const getLogo = (c) => {
  const s = getSlug(c);
  return s ? cdn + "/icon-white/" + s + "_white.png" : "";
};
const getPromo = (c) => {
  const s = getSlug(c);
  return s ? cdn + "/promographic/" + s + "_promographic.jpg" : "";
};

const browser = await chromium.launch({ headless: true });
const channelsMap = new Map();
const curById = new Map();
const curByTitle = new Map();
const epgRows = [];

async function collectPass({ label, forceCountry, forceLang }) {
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    locale: forceLang === "es" ? "es-ES" : "en-US",
    timezoneId: forceLang === "es" ? "Europe/Madrid" : "America/New_York",
  });
  const page = await context.newPage();

  if (forceCountry) {
    await page.route("**/" + ["rlaxx", "zeasn", "tv"].join(".") + "/**", async (route) => {
      const url = route.request().url();
      if (url.includes("countryCode=") || url.includes("langCode=")) {
        const u = new URL(url);
        if (u.searchParams.has("countryCode")) u.searchParams.set("countryCode", forceCountry);
        if (u.searchParams.has("langCode") && forceLang) u.searchParams.set("langCode", forceLang);
        await route.continue({ url: u.toString() });
        return;
      }
      await route.continue();
    });
  }

  page.on("response", async (res) => {
    const url = res.url();
    if (!url.includes(base) || res.status() !== 200) return;
    try {
      const j = await res.json();
      if (url.includes("channels") && !url.includes("/epg")) {
        for (const g of j?.data || []) {
          const list = Array.isArray(g?.channels) ? g.channels : g?.chlId ? [g] : [];
          for (const c of list) {
            if (!c?.chlId) continue;
            const id = String(c.chlId);
            const prev = channelsMap.get(id);
            channelsMap.set(
              id,
              prev
                ? {
                    ...c,
                    ...prev,
                    imageIdentifier: prev.imageIdentifier || c.imageIdentifier || "",
                    description: prev.description || c.description || "",
                    currentProgram: prev.currentProgram || c.currentProgram || null,
                  }
                : c
            );
            const cur = c.currentProgram;
            const d = typeof cur?.prgDesc === "string" ? cur.prgDesc.trim() : "";
            if (d) {
              if (cur.id != null) {
                const pid = String(cur.id);
                if (!curById.has(pid)) curById.set(pid, d);
                if (!cache.byId[pid]) cache.byId[pid] = d;
              }
              const nt = norm(cur.prgTitle ?? cur.title ?? "");
              if (nt) {
                if (!curByTitle.has(nt)) curByTitle.set(nt, d);
                if (!cache.byTitle[nt]) cache.byTitle[nt] = d;
              }
            }
          }
        }
      }
      if (url.includes("/epg") && !url.includes("/detail")) {
        for (const row of Array.isArray(j?.data) ? j.data : []) epgRows.push(row);
      }
    } catch {}
  });

  await page.goto(web, { waitUntil: "networkidle", timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(4500);
  const tabs = await page.locator("button, [role='tab']").all();
  for (const el of tabs.slice(0, 10)) {
    const txt = (await el.innerText().catch(() => "")).trim();
    if (!txt || txt.length > 28) continue;
    await el.click({ timeout: 1200 }).catch(() => {});
    await page.waitForTimeout(800);
  }
  await context.close();
  console.log("Pasada", label, "-> canales:", channelsMap.size, "| filas EPG:", epgRows.length);
}

await collectPass({ label: "ES (es)", forceCountry: "ES", forceLang: "es" });
await collectPass({ label: "ES (en)", forceCountry: "ES", forceLang: "en" });
await collectPass({ label: "por defecto", forceCountry: "", forceLang: "" });
await browser.close();

const channels = [...channelsMap.values()];
const esc = (s = "") =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const toMs = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : NaN;
};
const fmt = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, "").slice(0, 14) + " +0000";
const pickDesc = (o) => {
  for (const k of ["prgDesc", "prgDescription", "desc", "description", "synopsis", "summary"]) {
    if (typeof o?.[k] === "string" && o[k].trim()) return o[k].trim();
  }
  return "";
};

const seen = new Set();
const programs = [];
let fromProgram = 0;
let fromCurrent = 0;
let fromCache = 0;
let fromChannel = 0;
let withImg = 0;

for (const row of epgRows) {
  const rowChId = String(row.chlId ?? row.channelId ?? row.id ?? "");
  for (const p of row.ptList || row.programs || row.epgList || row.programList || []) {
    const targetCh = String(p.chlId ?? rowChId ?? p.prgchId ?? p.channelId ?? "");
    const startMs = toMs(p.prgStm ?? p.startTime ?? p.start);
    const stopMs = toMs(p.prgEtm ?? p.endTime ?? p.stop ?? p.end);
    const title = String(p.prgTitle ?? p.title ?? p.name ?? "").trim();
    if (!targetCh || !Number.isFinite(startMs) || !Number.isFinite(stopMs) || !title) continue;
    const key = targetCh + "|" + startMs + "|" + stopMs;
    if (seen.has(key)) continue;
    seen.add(key);

    const pid = p.id != null ? String(p.id) : "";
    const nt = norm(title);
    const ch = channelsMap.get(targetCh) || channelsMap.get(rowChId);
    let desc = pickDesc(p);
    if (desc) fromProgram++;
    else if (pid && curById.has(pid)) {
      desc = curById.get(pid);
      fromCurrent++;
    } else if (nt && curByTitle.has(nt)) {
      desc = curByTitle.get(nt);
      fromCurrent++;
    } else if (pid && cache.byId[pid]) {
      desc = cache.byId[pid];
      fromCache++;
    } else if (nt && cache.byTitle[nt]) {
      desc = cache.byTitle[nt];
      fromCache++;
    } else if (typeof ch?.description === "string" && ch.description.trim()) {
      desc = ch.description.trim();
      fromChannel++;
    }

    const icon = getPromo(ch);
    if (icon) withImg++;
    programs.push({ targetCh, start: fmt(startMs), stop: fmt(stopMs), title, desc, icon });
  }
}

const xml = ['<?xml version="1.0" encoding="UTF-8"?>', "<tv>"];
let withLogo = 0;
for (const c of channels) {
  const logo = getLogo(c);
  if (logo) withLogo++;
  xml.push('  <channel id="' + esc(c.chlId) + '">');
  xml.push("    <display-name>" + esc((c.chlName || c.name || "").trim()) + "</display-name>");
  if (logo) xml.push('    <icon src="' + esc(logo) + '"/>');
  xml.push("  </channel>");
}
for (const p of programs) {
  xml.push('  <programme start="' + p.start + '" stop="' + p.stop + '" channel="' + esc(p.targetCh) + '">');
  xml.push("    <title>" + esc(p.title) + "</title>");
  if (p.desc) xml.push("    <desc>" + esc(p.desc) + "</desc>");
  if (p.icon) xml.push('    <icon src="' + esc(p.icon) + '"/>');
  xml.push("  </programme>");
}
xml.push("</" + "tv>");

const withDesc = fromProgram + fromCurrent + fromCache + fromChannel;
console.log(
  "TOTAL -> Canales:",
  channels.length,
  "(logo:",
  withLogo + ") | Programas:",
  programs.length,
  "(img:",
  withImg + ") | Con descripción:",
  withDesc,
  "(evento:",
  fromProgram + ", actual:",
  fromCurrent + ", cache:",
  fromCache + ", canal:",
  fromChannel + ")"
);

fs.writeFileSync(cacheFile, JSON.stringify(cache));
const buf = Buffer.from(xml.join("\n"), "utf8");
fs.writeFileSync("whaletv.xml", buf);
fs.writeFileSync("whaletv.xml.gz", zlib.gzipSync(buf, { level: 9 }));
