// Writes public/licences.html and public/licences/* from what the site really ships:
// package versions, vendored code notes, the parts list credits and the picture and model folders.
// Run after adding a dependency or a parts source. `--check` fails if the committed output is stale.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const at = (...p) => path.join(ROOT, ...p);
const read = (...p) => fs.readFileSync(at(...p), "utf8");
const pkg = JSON.parse(read("package.json"));
const dep = name => JSON.parse(fs.readFileSync(path.join(fs.realpathSync(at("node_modules", name)), "package.json"), "utf8"));
const grab = (file, re) => (read(file).match(re) ?? [])[1] ?? "?";
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const shellsmithCommit = pkg.dependencies.shellsmith.split("#")[1];
const perfwrightCommit = grab("src/third_party/perfwright/UPSTREAM.md", /\*\*Commit:\*\* `([0-9a-f]+)`/);
const espVersion = grab("src/third_party/esp_emulator/UPSTREAM.md", /\*\*Version:\*\* `([^`]+)`/);

// name, version, licence, where its source is, licence files to ship [from, as]
const CODE = [
  ["three.js", dep("three").version, "MIT", "https://github.com/mrdoob/three.js", [["node_modules/three/LICENSE", "three-LICENSE.txt"]]],
  ["avr8js", dep("avr8js").version, "MIT", "https://github.com/wokwi/avr8js", [["node_modules/avr8js/LICENSE", "avr8js-LICENSE.txt"]]],
  ["Manifold", dep("manifold-3d").version, "Apache-2.0", "https://github.com/elalish/manifold", [["node_modules/manifold-3d/LICENSE", "manifold-3d-LICENSE.txt"]]],
  ["occt-import-js", dep("occt-import-js").version, "LGPL-2.1", "https://github.com/kovacsv/occt-import-js", [["node_modules/occt-import-js/LICENSE.md", "occt-import-js-LICENSE.txt"]]],
  ["Open CASCADE Technology (inside occt-import-js)", "", "LGPL-2.1 with the Open CASCADE exception", "https://github.com/Open-Cascade-SAS/OCCT", []],
  ["shellsmith (case shapes)", shellsmithCommit, "GPL-3.0-or-later", `https://github.com/williavs/shellsmith/tree/${shellsmithCommit}`, [["node_modules/shellsmith/LICENSE", "shellsmith-LICENSE.txt"]]],
  ["QMK Firmware (keyboard layout data inside shellsmith)", "", "GPL-2.0-or-later", "https://github.com/qmk/qmk_firmware", []],
  ["Perfwright (circuit simulator, hook-up rules, part shapes)", perfwrightCommit.slice(0, 10), "Apache-2.0", `https://github.com/cvcvka5/perfwright-app/tree/${perfwrightCommit}`, [
    ["src/third_party/perfwright/LICENSE", "perfwright-LICENSE.txt"],
    ["src/third_party/perfwright/NOTICE", "perfwright-NOTICE.txt"],
    ["src/third_party/perfwright/THIRD_PARTY_NOTICES.md", "perfwright-THIRD_PARTY_NOTICES.txt"],
  ]],
  ["Espressif esp-emulator (ESP32 chips; contains Espressif chip ROM code, shipped unchanged)", espVersion, "Apache-2.0", `https://github.com/espressif/esp-emulator/releases/tag/v${espVersion}`, [["src/third_party/esp_emulator/LICENSE", "esp-emulator-LICENSE.txt"]]],
];

// Compiled example firmware: file, its source beside it, and what was compiled in [name, version, licence, source].
const FIRMWARE = [
  ["examples/pocket-arcade/pocket-arcade.bin", "examples/pocket-arcade/pocket-arcade.ino", [
    ["Arduino core for ESP32", "3.3.11", "LGPL-2.1", "https://github.com/espressif/arduino-esp32/tree/3.3.11"],
    ["ESP-IDF (inside the core)", "v5.5.5", "Apache-2.0", "https://github.com/espressif/esp-idf/tree/v5.5.5"],
    ["Adafruit GFX Library", "", "BSD-2-Clause", "https://github.com/adafruit/Adafruit-GFX-Library"],
  ]],
];

// Fail loudly when something ships without a row here.
const DEP_ROWS = { three: "three.js", avr8js: "avr8js", "manifold-3d": "Manifold", "occt-import-js": "occt-import-js", shellsmith: "shellsmith" };
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const missing = [
  ...Object.keys(pkg.dependencies).filter(d => !CODE.some(c => c[0].startsWith(DEP_ROWS[d] ?? "\0"))).map(d => `dependency ${d}`),
  ...walk(at("public/examples")).filter(f => /\.(bin|hex|uf2|elf)$/.test(f)).map(f => path.relative(at("public"), f))
    .filter(f => !FIRMWARE.some(([file, src]) => file === f && fs.existsSync(at("public", src)))).map(f => `firmware ${f}`),
];
if (missing.length) { console.error(`not on the licences page: ${missing.join(", ")}`); process.exit(1); }

const shelf = JSON.parse(read("public/shelf.json"));
const counts = {};
for (const p of shelf.parts) counts[p.from] = (counts[p.from] ?? 0) + 1;
const looks = JSON.parse(read("public/looks/index.json")).looks;
const models = fs.readdirSync(at("public/models")).filter(f => f.endsWith(".pbm")).length;

const link = (href, text = href) => `<a href="${esc(href)}">${esc(text)}</a>`;
const rows = r => r.map(c => `<tr>${c.map(x => `<td>${x}</td>`).join("")}</tr>`).join("\n");
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sources and licences</title>
<style>body{font:16px/1.55 system-ui,sans-serif;color:#2f3437;background:#fbfbfa;max-width:860px;margin:40px auto;padding:0 20px}
h1{font-size:28px}h2{font-size:19px;margin-top:36px}table{border-collapse:collapse;width:100%;font-size:14px}
td,th{border-bottom:1px solid #eaeaea;padding:8px 10px 8px 0;text-align:left;vertical-align:top}a{color:#1f6c9f}small{color:#787774}</style></head><body>
<h1>Sources and licences</h1>
<p>Tackjoint is free software, built on open-source code and open part libraries. Everything it ships is listed here with its licence and where to get the source.</p>

<h2>Source code of this site</h2>
<p>Copyright (C) 2026 the Tackjoint authors. This program is free software: you can redistribute it and/or modify it under the terms of the ${link("licences/GPL-3.0.txt", "GNU General Public License")}, version 3 or any later version. It comes with no warranty.</p>
<p>${link("source/tackjoint-source.tar.gz", "Download the complete source of this build")} <small>(present on the published site; libraries are fetched by the lockfile inside it).</small></p>

<h2>Software inside</h2>
<table><tr><th>What</th><th>Version</th><th>Licence</th><th>Source</th></tr>
${rows(CODE.map(([name, version, licence, url, files]) => [esc(name), esc(version), files.length ? files.map(([, as]) => link(`licences/${as}`, as === files[0][1] ? licence : as.replace(/^.*-(\w+)\.txt$/, "$1"))).join(", ") : esc(licence), link(url, "source")]))}
</table>
<p><small>occt-import-js is shipped as its own separate file, so it can be swapped for a modified build.</small></p>

<h2>Parts list (${shelf.parts.length} parts)</h2>
<table><tr><th>From</th><th>Parts</th><th>Licence</th></tr>
${rows(shelf.credits.map((c, i) => [c.url && !c.url.includes('williavs/tackjoint') ? link(c.url, c.name) : esc(c.name), counts[i] ?? 0, esc(c.licence)]))}
</table>
<p>The combined parts list, the ${looks.length} board pictures and the ${models} 3D models are adapted from these libraries and offered under the same share-alike terms (CC BY-SA 4.0 for the combined list and the models). Exact upstream commits, authors and what was changed, for every source including the board pictures: ${link("shelf-LICENSE.md")}.</p>
<p>One board picture (ESP32-C3-DevKitM-1) comes from mkjanke/Fritzing-Parts under GPL-3.0. Its original file: ${link("licences/sources/ESP32-C3-DevKitM-1.fzpz")}.</p>

<h2>Example firmware</h2>
${FIRMWARE.map(([file, src, libs]) => `<p>${link(file, file.split("/").pop())} is compiled from ${link(src, src.split("/").pop())}, which ships beside it, with: ${libs.map(([n, v, l, u]) => `${link(u, n)}${v ? " " + esc(v) : ""} (${esc(l)})`).join(", ")}. The other examples ship as source only.</p>`).join("\n")}

<h2>Licence texts</h2>
<p>${[["GPL-3.0.txt", "GPL-3.0"], ...CODE.flatMap(c => c[4].map(([, as]) => [as, as.replace(/\.txt$/, "")]))].map(([f, t]) => link(`licences/${f}`, t)).join(" · ")} · ${link("https://creativecommons.org/licenses/by-sa/4.0/legalcode", "CC BY-SA 4.0")} · ${link("https://creativecommons.org/licenses/by-sa/3.0/legalcode", "CC BY-SA 3.0")}</p>
</body></html>
`;

const out = new Map([["public/licences.html", html], ["public/licences/GPL-3.0.txt", read("LICENSE")]]);
for (const c of CODE) for (const [from, as] of c[4]) out.set(`public/licences/${as}`, fs.readFileSync(fs.realpathSync(at(from)), "utf8"));

if (process.argv.includes("--check")) {
  const stale = [...out].filter(([f, text]) => !fs.existsSync(at(f)) || read(f) !== text).map(([f]) => f);
  if (stale.length) { console.error(`stale: ${stale.join(", ")}\nrun: node tools/make-licences.mjs`); process.exit(1); }
  console.log(`licences ok (${out.size} files)`);
} else {
  fs.mkdirSync(at("public/licences"), { recursive: true });
  for (const [f, text] of out) fs.writeFileSync(at(f), text);
  console.log(`wrote ${out.size} files`);
}
