#!/usr/bin/env python3
"""
Merge Perfwright's catalog (src/third_party/perfwright/catalog/catalog.json) and the
ESP32-S3 SuperMini HW-747 (from public/boards/curator-radio.js) into public/shelf.json.

Rules:
- Keep our existing entry when both have a part, UNLESS Perfwright has pin NAMES and
  ours has only numbered pins (e.g. 1, 2, 3...).
- Keep Perfwright's `verified` state and pin `roles`.
- Entries marked `varies-by-seller` (or `flag == 'varies'`) get `check: true`.
- Add ESP32-S3 SuperMini HW-747 with `check: true` and credit `Read off a real board`.
  Do NOT invent the ESP32-C3 SuperMini.
- Remove `missing` entries that now exist (and narrow the SuperMini missing item to C3 only).
- Add credits for Perfwright and medinstech Perfboard Studio (both Apache-2.0) and
  Read off a real board.
- Apply tools/shelf-extra.json last: parts on leads sized from datasheets/footprints, and
  in-place body fixes for pw-* entries whose size was wrong.
Rebuild: python3 tools/merge-perfwright-shelf.py   (idempotent; --out <file> for a dry run)
"""
from __future__ import annotations

import json
import math
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SHELF_PATH = REPO_ROOT / "public" / "shelf.json"
PW_CATALOG_PATH = REPO_ROOT / "src" / "third_party" / "perfwright" / "catalog" / "catalog.json"
EXTRA_PATH = REPO_ROOT / "tools" / "shelf-extra.json"
EXTRA_CREDIT = json.loads(EXTRA_PATH.read_text("utf-8"))["credit"]["name"]

PITCH = 2.54
MIN_BODY_MM = 1.0
MAX_BODY_MM = 200.0
MAX_PIN_TO_BODY_MM = 6.0
MAX_BOARD_HOLES = 80

CAT_TO_KIND = {
    "logic": "ic",
    "analog": "ic",
    "timer": "ic",
    "interface": "ic",
    "adc": "ic",
    "display-driver": "driver",
    "memory": "ic",
    "rtc": "module",
    "driver": "driver",
    "mcu": "ic",
    "regulator": "power",
    "transistor": "transistor",
    "mosfet": "transistor",
    "diode": "diode",
    "led": "led",
    "display": "display",
    "opto": "ic",
    "passive": "resistor",  # refined per id below
    "switch": "switch",
    "sound": "buzzer",
    "motor": "motor",
    "sensor": "sensor",
    "module": "module",
    "power": "power",
    "board": "board",
    "connector": "connector",
    "adapter": "module",
    "protection": "fuse",
    "ic": "ic",
    "relay": "relay",
}

# Verified manufacturer / datasheet / open-source footprint board sizes for pw-* modules
# that Perfwright stores as a 1-row pin strip. Every source matches pin count, pin names,
# and pin order, and gives the exact board outline and pin row position.
# Marked guess=True (sellers vary) with exact file URL.
# Format: pw_id -> (w_mm, l_mm, h_mm, at_x_mm, at_y_mm, source_url)
SOURCED_STRIP_MODULE_SIZES = {
    "sh1106-oled": (35.4, 33.5, 4.5, 3.81, 14.75, "https://github.com/Elias-m-S/deskdeck/blob/main/hardware/deskdeck.pretty/OLED_1.3in_I2C_Socket.kicad_mod"),
    "bme280": (15.24, 11.43, 3.5, 6.35, 4.45, "https://github.com/axello/kicad/blob/master/6.0/projects/1w-grove-v0.1/1w-grove-v0.1.pretty/ali_bme280.kicad_mod"),
    "vl53l0x": (24.89, 11.05, 3.5, 6.10, -4.01, "https://github.com/usini/usini_kicad_sensors/blob/main/usini_sensors.pretty/module_vl53l0x.kicad_mod"),
    "hx711": (15.24, 22.86, 3.5, 3.81, 10.16, "https://github.com/mortenfyhn/coffee-scales/blob/master/hardware/CoffeeLib.pretty/HX711_Breakout.kicad_mod"),
    "hc-12": (12.7, 25.02, 4.0, 5.08, 11.24, "https://github.com/ysoldak/fpvc-gadget/blob/master/pcb/Gadget.pretty/HC-12.kicad_mod"),
    "relay-module-1ch": (22.86, 50.84, 18.5, 2.67, -21.50, "https://github.com/pcbcupid/pcbcupid-hardware-libraries/blob/main/pcbcupid_footprint/pcbcupid_footprint.pretty/gmod-relay_1ch.kicad_mod"),
    "ky-040-encoder": (18.63, 26.3, 22.0, 7.23, 17.54, "https://github.com/wokwi/wokwi-elements/blob/main/src/ky-040-element.ts"),
    "ky-023-joystick": (26.0, 34.0, 24.0, 5.05, -19.10, "https://github.com/marcinwisniowski/ElegooFritzingBin/blob/master/bin/part.KY-023_02b4fc53691639376d37c1cdf2405ea6_13.fzp"),
    "ky-016-rgb-led": (14.86, 18.86, 8.5, 3.60, 11.48, "https://github.com/marcinwisniowski/ElegooFritzingBin/blob/master/bin/part.KY-016_6e5c5e1160376fa5d6fd95838c820fa2_6.fzp"),
    "micro-sd-module": (24.0, 42.0, 4.5, 6.17, -17.02, "https://github.com/fritzing/fritzing-parts/blob/develop/core/microsdmodule.fzp"),
    "ds1307-tiny-rtc": (26.67, 26.67, 6.5, 8.26, -11.84, "https://github.com/Ardumower/ardumower/blob/master/pcb/KiCad/6.99/footprints/Zimprich.pretty/Tiny_RTC_DS1307.kicad_mod"),
    "ftdi-basic": (15.24, 26.67, 5.0, -6.35, 10.80, "https://github.com/fritzing/fritzing-parts/blob/develop/core/FTDI%20Basic-v13.fzp"),
    "usb-micro-bo": (20.32, 10.16, 4.5, 5.08, 3.81, "https://github.com/adafruit/Fritzing-Library/blob/master/parts/Adafruit%20Micro%20USB%20Breakout.fzpz"),
    "ttp223-touch": (11.0, 14.0, 3.5, 2.54, 5.50, "https://github.com/LetsDrinkSomeTea/kicad-bibliothek/blob/main/ldst.pretty/Modul_TTP223_11x14mm.kicad_mod"),
}

# Discrete 2-lead components whose real physical body genuinely IS ~2.3..2.54 mm wide (not a strip-only module)
TRUE_NARROW_DISCRETE_PW = {"ind-axial", "ferrite-bead", "ntc-mf52", "reed-switch-glass"}

STRIP_MODULE_KINDS = {"module", "board", "display", "sensor", "relay", "driver", "power", "wireless", "audio", "motor"}

    # Generic passive/connector/socket families we already have with full KiCad STEP models
SKIP_GENERIC_PW_PATTERNS = [
    r"^res-(eighth|quarter|half|1w|2w)$",
    r"^cap-(disc|mlcc|film|elec)",
    r"^led-[35]mm$",
    r"^led-ir-5mm$",
    r"^tact-6x6$",
    r"^dipsw-",
    r"^(f|ra)?hdr-",
    r"^ra-(female-)?header-",
    r"^box-2x",
    r"^skt-dip\d+$",
    r"^terminal-\d+-508$",
    r"^bourns-3296w$",
    r"^pot-trimmer-3296$",
    r"^crystal-hc49",
    r"^crystal-32k$",
    r"^fuse-5x20$",
    r"^arduino-nano$",
    r"^hc-sr04$",
    r"^1n4148$",
    r"^1n4007$",
]


def pw_kind(p: dict) -> str:
    pid = p["id"]
    cat = p["cat"]
    if cat == "passive":
        if pid.startswith("cap-") or pid.startswith("supercap"):
            return "capacitor"
        if pid.startswith(("pot-", "bourns-3296", "rv09")):
            return "potentiometer"
        if pid.startswith(("crystal-", "osc-", "resonator-")):
            return "crystal"
        if pid.startswith(("fuse-", "thermistor-ptc")):
            return "fuse"
        if pid.startswith(("ind-", "ferrite", "bourns-78f")):
            return "module"
        if pid.startswith(("thermistor-", "ldr-")):
            return "sensor"
        return "resistor"
    if cat == "power" and pid.startswith(("battery-", "coin-holder")):
        return "battery"
    if cat == "connector" and pid.startswith("terminal-"):
        return "terminal"
    return CAT_TO_KIND.get(cat, "module")


def has_only_numbered_pins(pins: list) -> bool:
    for p in pins:
        name = str(p[2]).strip()
        if not re.match(r"^\d+[a-z]?$", name, re.I):
            return False
    return True


def has_named_pins(pw_part: dict) -> bool:
    named = 0
    for q in pw_part["pins"]:
        name = str(q["name"]).strip()
        if not re.match(r"^\d+$", name):
            named += 1
    return named >= max(1, len(pw_part["pins"]) // 2)


def norm_key(name: str) -> str:
    s = name.lower()
    s = re.sub(r"\(.*?\)", " ", s)
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    return s


def dist_to_rect(px: float, py: float, x0: float, y0: float, x1: float, y1: float) -> float:
    dx = (x0 - px) if px < x0 else (px - x1) if px > x1 else 0.0
    dy = (y0 - py) if py < y0 else (py - y1) if py > y1 else 0.0
    return math.hypot(dx, dy)


def convert_pw_entry(p: dict, credit_pw: int, credit_med: int, existing_names: set[str]) -> dict | None:
    g = p.get("g") or {}
    g_pins = g.get("pins") or []
    pins_meta = p.get("pins") or []
    if not pins_meta or len(g_pins) != len(pins_meta):
        return None
    if len(pins_meta) > 200:
        return None

    # Shift coordinates so pin 0 is at [0, 0] and ensure integer holes
    p0x, p0y = g_pins[0]
    p0x_i, p0y_i = round(p0x), round(p0y)
    seen_xy = set()
    name_counts: dict[str, int] = {}
    out_pins = []
    roles = []
    for meta, xy in zip(pins_meta, g_pins):
        dx = int(round(xy[0]) - p0x_i)
        dy = int(round(xy[1]) - p0y_i)
        if abs(dx) > MAX_BOARD_HOLES or abs(dy) > MAX_BOARD_HOLES:
            return None
        if (dx, dy) in seen_xy:
            return None
        seen_xy.add((dx, dy))

        raw_name = str(meta.get("name") or meta.get("n")).strip() or str(meta.get("n"))
        if raw_name == "~":
            raw_name = "NC"
        cnt = name_counts.get(raw_name, 0) + 1
        name_counts[raw_name] = cnt
        pname = raw_name if cnt == 1 else f"{raw_name} {cnt}"
        out_pins.append([dx, dy, pname[:64]])
        roles.append(str(meta.get("role") or ""))

    if out_pins[0][0] != 0 or out_pins[0][1] != 0:
        return None

    # Body in mm
    gb = g.get("body") or {"x": -0.5, "y": -0.5, "w": 1, "h": 1}
    bx0 = (gb["x"] - p0x_i) * PITCH
    by0 = (gb["y"] - p0y_i) * PITCH
    bw = max(MIN_BODY_MM, min(MAX_BODY_MM, round(gb["w"] * PITCH, 2)))
    bl = max(MIN_BODY_MM, min(MAX_BODY_MM, round(gb["h"] * PITCH, 2)))
    bh = max(MIN_BODY_MM, min(MAX_BODY_MM, round(float(g.get("h") or 8.5), 2)))

    # Ensure every pin is within MAX_PIN_TO_BODY_MM (6 mm) of body rect
    ax = round(bx0 + bw / 2.0, 2)
    ay = round(by0 + bl / 2.0, 2)
    x0, x1 = ax - bw / 2.0, ax + bw / 2.0
    y0, y1 = ay - bl / 2.0, ay + bl / 2.0
    min_px = min(q[0] * PITCH for q in out_pins)
    max_px = max(q[0] * PITCH for q in out_pins)
    min_py = min(q[1] * PITCH for q in out_pins)
    max_py = max(q[1] * PITCH for q in out_pins)
    # Expand body minimally if any pin violates dist_to_rect > 6 mm
    if any(dist_to_rect(q[0] * PITCH, q[1] * PITCH, x0, y0, x1, y1) > MAX_PIN_TO_BODY_MM - 0.1 for q in out_pins):
        x0 = min(x0, min_px - 1.27)
        x1 = max(x1, max_px + 1.27)
        y0 = min(y0, min_py - 1.27)
        y1 = max(y1, max_py + 1.27)
        bw = round(min(MAX_BODY_MM, max(MIN_BODY_MM, x1 - x0)), 2)
        bl = round(min(MAX_BODY_MM, max(MIN_BODY_MM, y1 - y0)), 2)
        ax = round((x0 + x1) / 2.0, 2)
        ay = round((y0 + y1) / 2.0, 2)
        x0, x1 = ax - bw / 2.0, ax + bw / 2.0
        y0, y1 = ay - bl / 2.0, ay + bl / 2.0
        if any(dist_to_rect(q[0] * PITCH, q[1] * PITCH, x0, y0, x1, y1) > MAX_PIN_TO_BODY_MM - 0.05 for q in out_pins):
            return None

    # Ensure unique name (strip bare resistance values like "10k" from generic passive names)
    name = re.sub(r"\b10k\b", "", str(p["name"]), flags=re.I)
    name = re.sub(r"\s{2,}", " ", name).strip()[:120]
    if name.lower() in existing_names:
        cand = f"{name}, {len(out_pins)} pins"[:120]
        if cand.lower() in existing_names:
            cand = f"{name} ({p['id']})"[:120]
            if cand.lower() in existing_names:
                return None
        name = cand

    verified = str(p.get("verified") or "")
    is_imported = p.get("flag") == "imported" or verified.startswith("imported")
    from_idx = credit_med if is_imported else credit_pw

    safe_pid = re.sub(r"[^a-zA-Z0-9_-]+", "-", str(p["id"])).strip("-")
    entry = {
        "id": f"pw-{safe_pid}"[:64],
        "name": name,
        "kind": pw_kind(p),
        "pins": out_pins,
        "body": {"w": bw, "l": bl, "h": bh},
        "at": [ax, ay],
        "from": from_idx,
    }
    span_w = max(q[0] for q in out_pins) - min(q[0] for q in out_pins) + 1
    span_h = max(q[1] for q in out_pins) - min(q[1] for q in out_pins) + 1
    if span_w > 26 or span_h > 31:
        entry["off"] = True
    # Apply verified real board sizes for strip-only modules, or flag remaining strip-only modules with stripOnly
    sourced = SOURCED_STRIP_MODULE_SIZES.get(p["id"])
    if sourced is not None:
        sw, sl, sh, sax, say, surl = sourced
        entry["body"] = {"w": sw, "l": sl, "h": sh}
        entry["at"] = [sax, say]
        entry["guess"] = True
        entry["page"] = surl
    else:
        is_strip_body = min(bw, bl) <= 2.6 or p["id"] == "arduino-uno"
        is_module_like = (
            entry["kind"] in STRIP_MODULE_KINDS
            or p["id"] == "arduino-uno"
            or bool(re.search(r"\b(module|board|breakout|charger|sensor|display|oled|tft|relay|encoder|boost|buck|driver|gps|sd|joystick)\b", name, re.I))
        )
        if is_strip_body and is_module_like and p["id"] not in TRUE_NARROW_DISCRETE_PW and not entry.get("off"):
            entry["stripOnly"] = True

    if verified:
        entry["verified"] = verified
    if any(r for r in roles):
        entry["roles"] = roles
    if verified == "varies-by-seller" or p.get("flag") == "varies" or p["id"] in ("rgb-led-5mm-cc", "rgb-led-5mm-ca"):
        entry["check"] = True
    return entry


def apply_extra(parts: list[dict], credits: list[dict]) -> list[dict]:
    """Fix wrong pw-* bodies and add on-lead parts from tools/shelf-extra.json (sizes from datasheets/footprints)."""
    extra = json.loads(EXTRA_PATH.read_text("utf-8"))
    credit_extra = len(credits)
    credits.append(extra["credit"])
    kicad = next(i for i, c in enumerate(credits) if c["name"].startswith("KiCad"))
    bad_ids = [p["id"] for p in extra["parts"] if not p["id"].startswith("ds-")]
    if bad_ids:
        sys.exit(f"shelf-extra part ids must start with ds- (stripped and re-added on every run): {bad_ids}")
    out = []
    for p in parts:
        fix = extra["fix"].get(p["id"])
        if not fix:
            out.append(p)
            continue
        merged = {**p, **{k: v for k, v in fix.items() if k != "read"}}
        if "body" in fix and not fix.get("guess"):
            merged.pop("guess", None)
        out.append(merged)
    missing_fix = set(extra["fix"]) - {p["id"] for p in out}
    if missing_fix:
        sys.exit(f"shelf-extra fix ids not on the shelf: {sorted(missing_fix)}")
    for p in extra["parts"]:
        entry = {k: v for k, v in p.items() if k not in ("read", "credit")}
        entry["from"] = kicad if p["credit"] == "kicad" else credit_extra
        out.append(entry)
    return out


def make_esp32_s3_supermini(credit_real: int) -> dict:
    # Pins read directly off a real HW-747 board (public/boards/curator-radio.js)
    pins = [
        [0, 0, "5V"], [0, 1, "GND"], [0, 2, "3V3"], [0, 3, "IO13"], [0, 4, "IO12"],
        [0, 5, "IO11"], [0, 6, "IO10"], [0, 7, "IO9"], [0, 8, "IO8"],
        [6, 0, "TX"], [6, 1, "RX"], [6, 2, "IO1"], [6, 3, "IO2"], [6, 4, "IO3"],
        [6, 5, "IO4"], [6, 6, "IO5"], [6, 7, "IO6"], [6, 8, "IO7"],
    ]
    roles = [
        "power", "ground", "power", "io", "io", "io", "io", "io", "io",
        "io", "io", "io", "io", "io", "io", "io", "io", "io",
    ]
    # 7 holes wide x 9 holes tall (18.0 x 22.6 mm, 4.3 mm height from curator-radio.3d.json)
    return {
        "id": "real-esp32-s3-supermini-hw747",
        "name": "ESP32-S3 SuperMini (HW-747)",
        "kind": "board",
        "pins": pins,
        "body": {"w": 18.0, "l": 22.6, "h": 4.3},
        "at": [round(3 * PITCH, 2), round(4 * PITCH, 2)],
        "standoff": 2.5,
        "verified": "read-off-real-board",
        "roles": roles,
        "check": True,
        "from": credit_real,
    }


def main():
    dry_out = None
    if len(sys.argv) >= 3 and sys.argv[1] == "--out":
        dry_out = Path(sys.argv[2])

    shelf = json.loads(SHELF_PATH.read_text("utf-8"))
    pw_cat = json.loads(PW_CATALOG_PATH.read_text("utf-8"))

    # Remove any prior pw-/real- entries so script is idempotent
    base_parts = [p for p in shelf["parts"] if not p["id"].startswith(("pw-", "real-", "ds-"))]
    credits = [
        c for c in shelf["credits"]
        if c["name"] not in ("Perfwright", "medinstech Perfboard Studio (via Perfwright)", "Read off a real board", EXTRA_CREDIT)
    ]
    credit_pw = len(credits)
    credits.append({
        "name": "Perfwright",
        "licence": "Apache-2.0",
        "url": "https://github.com/cvcvka5/perfwright-app",
    })
    credit_med = len(credits)
    credits.append({
        "name": "medinstech Perfboard Studio (via Perfwright)",
        "licence": "Apache-2.0",
        "url": "https://github.com/medinstech/perfboard-studio",
    })
    credit_real = len(credits)
    credits.append({
        "name": "Read off a real board",
        "licence": "CC0-1.0",
        "url": "https://github.com/williavs/tackjoint",
    })

    # Detect existing parts that have ONLY numbered pins or duplicate modules replaced by Perfwright
    REPLACE_NUMBERED = {
        "kc-wemos-d1-mini-light": "wemos-d1-mini",
        "kc-raspberrypi-pico-comm": "rpi-pico",
        "kc-ssd1306": "ssd1306-i2c-gnd-vcc",
        "kc-ca56-12cgkwa": "ca56-12",
        "kc-cc56-12gwa": "cc56-12",
        "kc-r-array-sip6": "res-array-sip6",
        "kc-r-array-sip9": "res-array-sip9",
    }
    # Duplicate Fritzing modules superseded by canonical Perfwright/base entries, or duplicate variants with internal IDs
    DROP_BASE_IDS = {
        "fz-wemos-d1-mini-female",
        "fz-wemos-d1-mini-male-he",
        "fz-sparkfun-displays-3",
        "fz-ftdi-basic-v13-3-3v",
        "fz-ftdi-basic-v13-lily",
        "fz-pic-16f877a",
    }
    # Clean up internal IDs left in base Fritzing names
    RENAME_BASE_IDS = {
        "fz-sparkfun-displays-2": "LCD-16X2, 2x8 header",
    }
    # Exact Perfwright internal duplicates (same pins/body as another canonical Perfwright entry)
    SKIP_PW_DUPLICATES = {
        "rgb-led-cc",
        "rgb-led-ca",
        "battery-9v-clip",
    }
    replaced_ids = []
    dropped_base = []
    kept_parts = []
    for p in base_parts:
        if p["id"] in REPLACE_NUMBERED and has_only_numbered_pins(p["pins"]):
            replaced_ids.append((p["id"], p["name"], REPLACE_NUMBERED[p["id"]]))
            continue
        if p["id"] in DROP_BASE_IDS:
            dropped_base.append((p["id"], p["name"]))
            continue
        if p["id"] in RENAME_BASE_IDS:
            p = {**p, "name": RENAME_BASE_IDS[p["id"]]}
        kept_parts.append(p)

    # Index existing part names & key chips so we keep ours when both have a part with named pins
    existing_names = {p["name"].strip().lower() for p in kept_parts}
    existing_norm = {norm_key(p["name"]): p for p in kept_parts}
    existing_ids = {p["id"] for p in kept_parts}

    # Build token set of existing Adafruit/Fritzing parts that ALREADY have named pins
    existing_named_tokens = set()
    for p in kept_parts:
        if has_only_numbered_pins(p["pins"]):
            continue
        nm = p["name"].lower()
        for tok in re.findall(r"\b[a-z]{2,}\d+[a-z0-9]*\b", nm):
            if len(tok) >= 4:
                existing_named_tokens.add(tok)

    # Skip Perfwright entries that duplicate our existing named-pin parts
    # EXCEPT explicitly wanted canonical parts we definitely want (e.g. both SSD1306 orders, boards, modules, ICs, etc.)
    FORCE_INCLUDE_PW = {
        "esp32-devkit-v1", "esp32-devkitc", "esp32-cam",
        "esp32-s3-devkitc-1", "esp32-s3-devkitm-1", "esp32-c3-devkitm-1", "esp32-c3-devkitc-02",
        "esp32-c6-devkitc-1", "esp32-s2-devkitm-1",
        "rpi-pico", "rpi-pico-w", "rpi-pico-2", "rpi-pico-2-w",
        "seeed-xiao-esp32c3", "seeed-xiao-esp32s3", "seeed-xiao-esp32c6", "seeed-xiao-rp2040",
        "nodemcu-devkit-1.0", "wemos-d1-mini", "pro-mini", "pro-micro", "arduino-uno",
        "ky-040-encoder", "ec11-encoder", "tp4056-module", "relay-module-1ch",
        "srd-05vdc-sl-c", "srd-12vdc-sl-c",
        "dht11", "dht22", "ds18b20", "bme280", "bmp280", "mpu6050", "ds3231", "bh1750",
        "st7789-13", "ssd1306-i2c-gnd-vcc", "ssd1306-i2c-vcc-gnd", "sh1106-oled",
        "lcd-1602", "lcd-1602-i2c", "max7219-matrix", "tm1637-display", "st7735-tft-18",
        "7805", "7809", "7812", "7905", "7912", "lm317t", "ld1117v33", "ams1117-33-module",
        "bc547", "bc548", "bc557", "bc337", "bc327", "2n3904", "2n3906", "pn2222a", "tip120",
        "2n7000", "bs170", "irlz44n", "irfz44n", "irf540", "irf9540",
        "atmega328p", "attiny85", "ne555", "tlc555", "ne556",
        "74hc00", "74hc04", "74hc08", "74hc14", "74hc32", "74hc86", "74hc595", "74hc165", "cd4017",
        "lm358", "lm324", "lm386", "tl072", "mcp6002", "lm393",
        "l293d", "l298n-module", "uln2003", "a4988", "drv8833", "tb6612fng",
        "lm2596-mod", "mp1584-mod", "mt3608-mod",
        "dc-jack-55x21", "rgb-led-5mm-cc", "rgb-led-5mm-ca",
        "1n4001", "1n4004", "1n5819", "bat85", "bzx55c3v3", "bzx55c5v1",
        "pc817", "4n35", "mcp3008", "mcp23017", "pcf8574", "ads1115", "ina219",
        "ca56-12", "cc56-12", "sa56-11", "sc56-11", "res-array-sip6", "res-array-sip9",
        "battery-9v", "battery-9v-clip", "battery-18650", "usb-c-bo", "usb-micro-bo",
        "ftdi-6", "isp-2x3", "slide-spdt", "toggle-spdt", "servo-sg90", "stepper-28byj",
        "bss138-shifter", "ws2812b-strip", "hc-sr501", "lm35", "tmp36", "hx711", "dfplayer-mini",
    }

    added = []
    skipped_dup = 0
    skipped_geom = 0
    for p in pw_cat["parts"]:
        pid = p["id"]
        if pid in SKIP_PW_DUPLICATES or any(re.search(pat, pid) for pat in SKIP_GENERIC_PW_PATTERNS):
            skipped_dup += 1
            continue
        if f"pw-{pid}" in existing_ids:
            skipped_dup += 1
            continue

        # Check overlap with our existing named-pin shelf parts
        nk = norm_key(p["name"])
        if pid not in FORCE_INCLUDE_PW:
            # Skip duplicate Adafruit/SparkFun breakouts that we already have from Adafruit Fritzing
            if pid.startswith(("adafruit-", "sparkfun-", "pololu-", "gy-")):
                # check if chip token already exists with named pins in our shelf
                toks = [t for t in re.findall(r"[a-z]{2,}\d+[a-z0-9]*", pid) if len(t) >= 4]
                if any(t in existing_named_tokens for t in toks):
                    skipped_dup += 1
                    continue
            if nk in existing_norm and not has_only_numbered_pins(existing_norm[nk]["pins"]):
                skipped_dup += 1
                continue
            # Skip generic RPi 1/2/3/4/5 huge 40-pin SBC headers unless Pico; keep Pico family + Zero
            if re.match(r"^rpi-[12345]-", pid):
                skipped_dup += 1
                continue

        entry = convert_pw_entry(p, credit_pw, credit_med, existing_names)
        if entry is None:
            skipped_geom += 1
            continue
        existing_names.add(entry["name"].lower())
        existing_ids.add(entry["id"])
        added.append(entry)

    # Add ESP32-S3 SuperMini HW-747 read off a real board
    s3_entry = make_esp32_s3_supermini(credit_real)
    if s3_entry["name"].lower() not in existing_names:
        existing_names.add(s3_entry["name"].lower())
        added.append(s3_entry)

    all_parts = apply_extra(kept_parts + added, credits)

    # Update missing list: remove entries that now exist; narrow SuperMini to C3 only (do not invent C3)
    NOW_COVERED_PATTERNS = [
        r"esp32 devkit v1",
        r"esp32-c3 supermini",
        r"raspberry pi pico",
        r"ky-040",
        r"tp4056",
        r"ssd1306",
        r"seeed xiao",
        r"dc barrel jack",
        r"rgb led",
        r"dht22",
        r"lm2596",
        r"l298n",
        r"nodemcu",
        r"relay breakout",
    ]
    new_missing = []
    removed_missing = []
    for m in shelf.get("missing", []):
        low = m["name"].lower()
        if any(re.search(pat, low) for pat in NOW_COVERED_PATTERNS):
            removed_missing.append(m["name"])
            continue
        new_missing.append(m)
    extra_missing = json.loads(EXTRA_PATH.read_text("utf-8"))["missing"]
    new_missing = [m for m in new_missing if m["name"] not in {e["name"] for e in extra_missing}] + extra_missing

    out = {
        "made": shelf["made"],
        "credits": credits,
        "parts": all_parts,
        "missing": new_missing,
    }
    text = json.dumps(out, separators=(",", ":"), ensure_ascii=False)
    target = dry_out if dry_out else SHELF_PATH
    target.write_text(text + "\n", encoding="utf-8")
    size_kb = len(text.encode("utf-8")) / 1024
    print(
        f"merge ok -> {target}: base={len(base_parts)} replaced_numbered={len(replaced_ids)} "
        f"added={len(added)} total={len(all_parts)} skipped_dup={skipped_dup} skipped_geom={skipped_geom} "
        f"missing={len(new_missing)} (removed {len(removed_missing)}) size={size_kb:.1f} KB"
    )
    if replaced_ids:
        print("  replaced numbered-only entries:", replaced_ids)
    print("  remaining missing:", [m["name"] for m in new_missing])


if __name__ == "__main__":
    main()
