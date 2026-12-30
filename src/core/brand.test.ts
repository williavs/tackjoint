import assert from "node:assert/strict";
import fs from "node:fs";
import { APP_NAME, LINKS } from "../brand.ts";

const ROOT = import.meta.dirname + "/../../";
const read = (p: string) => fs.readFileSync(ROOT + p, "utf8");
const html = read("index.html");

assert.match(html, new RegExp(`<title>${APP_NAME}</title>`));
assert.match(html, new RegExp(`id="board-btn"[^>]*>${APP_NAME}</button>`));
for (const f of ["index.html", "src/main.ts"]) assert.doesNotMatch(read(f), /perfboard studio/i, f);
assert.equal(JSON.parse(read("package.json")).name, "tackjoint");
for (const [k, url] of Object.entries(LINKS)) assert.equal(new URL(url).protocol, "https:", k);
assert.ok(fs.statSync(ROOT + "public/willy.png").size > 0);

console.log("brand ok");
