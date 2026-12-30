# Licences and Attribution for `public/shelf.json`

`public/shelf.json` is an extracted data index of through-hole pin coordinates,
pin names, body outlines, heights, and remote 3D model URLs for perfboard layout.
It is built by `tools/shelf.py` and `tools/merge-perfwright-shelf.py` from open-source
libraries plus one real-board pinout entry. No raw `.step` or `.svg` source
files are bundled here (except one GPL-3.0 `.fzpz` source archive under
`public/licences/sources/`); instead, `public/models/` bundles 382 KiCad STEP
models baked into compact binary meshes (`.pbm`, built by `tools/make-models.mjs`,
CC BY-SA 4.0) and `public/looks/` bundles 266 rasterised top-view `.webp` board
pictures (269 entries in `public/looks/index.json` including 3 procedural looks,
built by `tools/make-looks.mjs`).

## Combined licence for `public/shelf.json`

Because this file redistributes adapted library data from CC BY-SA 4.0 (KiCad)
and CC BY-SA 3.0 (Adafruit Fritzing Library, Fritzing Parts Library) sources,
**`public/shelf.json` is distributed under the Creative Commons
Attribution-ShareAlike 4.0 International (CC BY-SA 4.0) licence**
(CC BY-SA 3.0 section 4(b) permits ShareAlike distribution under a later version
of the same licence; MIT is permissive and compatible):

- Full licence text: https://creativecommons.org/licenses/by-sa/4.0/legalcode

This ShareAlike licence applies to the `public/shelf.json` data file itself and
any modified redistribution of it, not to unrelated application code. Keep this
`shelf-LICENSE.md` file alongside `shelf.json` whenever `shelf.json` is
published or redistributed, and keep the `credits` array in `shelf.json` intact.

---

## Upstream sources

### 1. KiCad Official Footprints and 3D Libraries
- **Repositories**:
  - https://gitlab.com/kicad/libraries/kicad-footprints (extracted from commit `a2aff252521d9e11c0b157b3d99c910e47f3ccfc`)
  - https://gitlab.com/kicad/libraries/kicad-packages3D (STEP heights measured and remote GitLab API URLs referenced)
- **Licence**: Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0), with the KiCad electronic-design exception:
  - https://creativecommons.org/licenses/by-sa/4.0/legalcode
  - http://kicad.org/libraries/license
- **Modifications made**: Filtered to through-hole parts fitting the 2.54 mm grid
  (plus 2-lead bendable passives up to 1.3 mm and the cited `SW_PUSH_6mm`
  4.5 x 6.5 mm tactile switch exception), extracted integer hole offsets,
  applied KiCad polarised pin names (`K`/`A`, `+`/`-`) and plain-language names,
  computed `F.Fab`/`F.CrtYd` body boxes and STEP heights.
- **Note on the KiCad exception**: KiCad's design exception waives CC BY-SA
  article 3 for electronic designs made using the libraries, but explicitly does
  **not** apply when redistributing a library collection. Accordingly,
  `public/shelf.json` retains full CC BY-SA 4.0 terms and attribution.

### 2. Adafruit Fritzing Library
- **Repository**: https://github.com/adafruit/Fritzing-Library (commit `8c7b9c3e3c292e54d3fbc3ef28abd9691b23dbbc`)
- **Copyright**: Adafruit Industries
- **Licence**: Creative Commons Attribution-ShareAlike 3.0 Unported (CC BY-SA 3.0)
  - https://creativecommons.org/licenses/by-sa/3.0/
- **Modifications made**: Extracted 2.54 mm through-hole pad coordinates,
  connector names, internal bus connections, and PCB outline dimensions;
  verified top-view handedness against breadboard views and Adafruit Eagle
  `.brd` files; collapsed duplicate colour-only variants.

### 3. Fritzing Parts Library (`core`)
- **Repository**: https://github.com/fritzing/fritzing-parts (commit `14296fa4b6797ce8ddedc55b47eafa0fe9c2a0e0`)
- **Copyright**: Fritzing contributors
- **Licence**: Creative Commons Attribution-ShareAlike 3.0 Unported (CC BY-SA 3.0)
  - https://creativecommons.org/licenses/by-sa/3.0/
- **Modifications made**: Filtered to boards, sensors, displays, drivers, and
  modules on the 2.54 mm grid; extracted pad coordinates, connector names,
  internal bus connections, and PCB outline dimensions; verified top-view
  handedness.

### 4. Adafruit CAD Parts (3D bounding-box heights for matched Adafruit breakouts)
- **Repository**: https://github.com/adafruit/Adafruit_CAD_Parts
- **Licence**: MIT License
  - https://github.com/adafruit/Adafruit_CAD_Parts/blob/main/LICENSE

### 5. Perfwright Parts Catalog
- **Repository**: https://github.com/cvcvka5/perfwright-app (commit `677d2c10fd369651ceafe4df4188b35abbe24e62`, Release 3.2.0)
- **Copyright**: Copyright 2026 Ulus Vatansever
- **Licence**: Apache License, Version 2.0
  - https://www.apache.org/licenses/LICENSE-2.0
- **Modifications made**: Converted hole coordinates, pin names, pin roles,
  `verified` states, and body outlines into the `shelf.json` schema; marked
  `varies-by-seller` parts with `check: true`; retained existing KiCad/Fritzing
  entries where both had named pins and replaced numbered-only KiCad entries
  where Perfwright provided named pins.

### 6. medinstech Perfboard Studio (via Perfwright)
- **Repository**: https://github.com/medinstech/perfboard-studio
- **Copyright**: Copyright 2026 medinstech
- **Licence**: Apache License, Version 2.0
  - https://www.apache.org/licenses/LICENSE-2.0
- **Attribution**: Part data (pin names, numbering, and package codes) marked
  `imported` / `imported-approx-footprint` in Perfwright's catalog was derived
  from medinstech Perfboard Studio (see `src/third_party/perfwright/NOTICE`).
  No 3D models, logos, or trademarks from that project are included.

### 7. Read off a real board
- **Part**: `ESP32-S3 SuperMini (HW-747)` (`real-esp32-s3-supermini-hw747`, marked `check: true`)
- **Source**: Pinout read directly off the owner's physical HW-747 board (`public/boards/curator-radio.js`).
- **Licence**: CC0 1.0 Universal (public domain dedication).

### 7b. Sizes of parts on leads (maker datasheets and open footprints)
- **Data**: `tools/shelf-extra.json` (each part's `page` and `read` say where its size comes from and what was read there).
  Applied by `tools/merge-perfwright-shelf.py`; rebuild the shelf with `python3 tools/merge-perfwright-shelf.py`.
- **Licence**: only dimensions (facts) are taken; no datasheet drawings, text, footprints or 3D models are copied.
  Credit entry: "Maker datasheets and open footprints (sizes only)". The MPD 18650 holder is credited to KiCad (CC BY-SA 4.0) for its pin 1 = + and outline.
- One line per part: id, size w x l x h in mm, source.
  - `pw-speaker-8r` (fixed in place; was 5.08 x 2.54 x 8.5, the size of its two solder pads): 40 x 40 x 5, PUI Audio AS04008MR-2-LWC80 data sheet, https://docs.rs-online.com/d0d5/A700000015754162.pdf
  - `ds-speaker-8r-20mm`: 20 x 20 x 3, PUI Audio AS02008MR-LW152-R, https://puiaudio.com/product/speakers-and-receivers/as02008mr-lw152-r
  - `ds-speaker-8r-28mm`: 28 x 28 x 5.2, PUI Audio AS02808MR-LW152-R, https://puiaudio.com/products/AS02808MR-LW152-R
  - `ds-speaker-8r-oval-30x20`: 20 x 30 x 5, Adafruit 3923 Mini Oval Speaker, https://www.adafruit.com/product/3923
  - `ds-lipo-402030`: 20.5 x 31 x 4.3, EEMB LP402030, https://www.eemb.com/product-128
  - `ds-lipo-502030`: 20.5 x 31 x 5.3 (max), EEMB LP502030-PCM-LD spec ZJQM-RD-SPC-A03249, https://macrogroup.ru/upload/iblock/e3d/mn6d0finupmn2dsbdzdql60028vz1xp7/LP502030.pdf
  - `ds-lipo-503450`: 34.5 x 52 x 5.3, EEMB LP503450, https://www.eemb.com/product-138
  - `ds-lipo-103450`: 34.5 x 51 x 10.3, EEMB LP103450LC, https://www.eemb.com/product-159
  - LiPo size code (EEMB, https://www.eemb.com/faq-6): the six digits are thickness (0.1 mm), width (mm), length (mm), cell only; EEMB gives about +0.3 mm thickness, +0.5 mm width, +1 mm length. A maker convention, not a formal standard.
  - `ds-tp4056-microusb-protected`: 17.2 x 26 x 4.9, pad names and spacing from https://github.com/klein0r/pcb-footprint-collection-kicad/blob/master/haus-automatisierung.pretty/TP4056.kicad_mod (MIT); 26.0 x 17.2 also in ZeroPhone-PCBs (https://github.com/ZeroPhone/ZeroPhone-PCBs, GPL-3.0) TP4056_BREAKOUT and plut0nium/0xLib (https://github.com/plut0nium/0xLib, CC BY-SA 4.0); height measured on lilka-dev/lilka (https://github.com/lilka-dev/lilka, GPL-2.0) tp4056_pcb_asm.stp. Spread across 6 open footprints: 26.0-28.4 x 17.0-17.8.
  - `ds-tp4056-usbc-protected`: 17.3 x 29 x 4.3, AZ-Delivery "TP4056 Type C with protection" data sheet, https://cdn.shopify.com/s/files/1/1509/1638/files/TP4056-TypeC_datasheet.pdf; pad spacing from kholia/mShuffle (https://github.com/kholia/mShuffle, no licence stated) TP4056_USB-C_module.kicad_mod.
  - `ds-mpd-bh-18650-pc`: 77.7 x 20.9 x 21.31, MPD BH-18650-PC drawing rev G, https://www.batteryholders.com/uploads/parts/BH-18650-PC/datasheets/BH-18650-PC-datasheet.pdf, with KiCad Battery.pretty/BatteryHolder_MPD_BH-18650-PC.kicad_mod
  - `ds-vibration-motor-10mm`: 10 x 10 x 2.7, Adafruit 1201 Vibrating Mini Motor Disc, https://www.adafruit.com/product/1201
  - `ds-inmp441-i2s-mic`: 12 x 14 x 5.5, TDK InvenSense INMP441 datasheet DS-INMP441-00 Rev 1.1 (https://datasheet.octopart.com/INMP441-InvenSense-datasheet-155375882.pdf) for the IC and Robiz INMP441 module page (https://robiz.net/en-gb/inmp441) for the 14 mm notched round board, 6 pins at 2.54 mm and pin names; 12.0 mm width, 7.62 mm row spacing, pin sides and 5.5 mm height (3.0 mm board+chip on 2.5 mm header) from QEDA footprint SENSOR_INMP441-BOARD (https://git.cuvoodoo.info/kingkevin/qeda_library, no licence stated, dimensions only, nothing copied).
  - `ds-esp32-c3-supermini`: 18 x 22.52 x 4.2, pad coordinates and outline from https://github.com/thiesgerken/hoermann-hcp2-adapter/blob/main/pcb/HCP.pretty/ESP32-C3_SuperMini.kicad_mod (MIT), cross-checked with jkramarz/TheTick (https://github.com/jkramarz/TheTick, GPL-3.0, 18 x 22.70), Feather-Research/fr-kicad (https://github.com/Feather-Research/fr-kicad, CERN-OHL-W-2.0, 18 x 22.52, Y offset), zargony/touch-n-drink (https://github.com/zargony/touch-n-drink, EUPL-1.2, 18 x 22.70), gorbit99/tiny-slime (https://github.com/gorbit99/tiny-slime, MIT, 4.20 mm height measured on `ESP32-C3 supermini v5.step`), maker datasheet/schematic https://cdn.espboards.net/boards/esp32-c3-super-mini/docs/datasheet.pdf, and Espressif arduino-esp32 `nologo_esp32c3_super_mini` variant (LGPL-2.1).
  - `ds-tp4056-usbc-unprotected`: 17.4 x 21 x 4.3, pad names/positions (14.2 x 17.1 mm), outline (17.4 x 21.0 mm) and height (4.26 mm on `tp4056.step`) from gorbit99/tiny-slime (https://github.com/gorbit99/tiny-slime/blob/master/Custom_Parts.pretty/TP4056.kicad_mod and `Custom_Parts.kicad_sym`, MIT); polarity and ballpark size compared with candykingdom/homebrew.pretty (https://github.com/candykingdom/homebrew.pretty, no licence stated, 18.0 x 23.0 mm micro-USB, pads 13.5 x 18.0 mm, dimensions only).
- Weak spots, said plainly: the micro-USB TP4056 height (4.86 mm) is the overall height of a 29.2 mm long model, including 0.85 mm below its origin; kholia/mShuffle (https://github.com/kholia/mShuffle), ccadic/TP4056-18650 (https://github.com/ccadic/TP4056-18650), and candykingdom/homebrew.pretty (https://github.com/candykingdom/homebrew.pretty) state no licence (only their dimensions were compared, nothing copied); unprotected 4-pad TP4056 clones span 21-24 x 17-18 mm across USB-C and micro-USB variants; ESP32-C3 SuperMini clones vary slightly in PCB length (22.52 vs 22.70 mm) and USB-C overhang (~1.3-1.9 mm); the 402030, 503450 and 103450 sizes are bare-cell product-page sizes and their lead spots reuse the 502030 drawing (leads 8.5 mm apart at one short end); the speaker pin spots are not on any drawing (the part hangs on its wires); for `ds-inmp441-i2s-mic`, the width across the notches, row spacing, pin sides and height are not on the cited pages and instead follow QEDA footprint `SENSOR_INMP441-BOARD` (https://git.cuvoodoo.info/kingkevin/qeda_library), which states no licence (dimensions only, nothing copied), so check the pin labels printed on your own module.

### 7c. Strip-module board sizes (open footprints, dimensions only)
`tools/merge-perfwright-shelf.py` (`SOURCED_STRIP_MODULE_SIZES`) reads board size and pin-row position numbers for eight `pw-*` modules from open KiCad footprint files; dimensions only, no footprint file or drawing is copied (the other entries in that table use Wokwi Elements, ElegooFritzingBin, Fritzing Parts Library, or Adafruit Fritzing Library, listed elsewhere here):
- `pw-sh1106-oled`: https://github.com/Elias-m-S/deskdeck (licence file present, not recognised by GitHub — see repository)
- `pw-bme280`: https://github.com/axello/kicad (none stated)
- `pw-vl53l0x`: https://github.com/usini/usini_kicad_sensors (none stated)
- `pw-hx711`: https://github.com/mortenfyhn/coffee-scales (GPL-3.0)
- `pw-hc-12`: https://github.com/ysoldak/fpvc-gadget (MIT)
- `pw-relay-module-1ch`: https://github.com/pcbcupid/pcbcupid-hardware-libraries (MIT)
- `pw-ds1307-tiny-rtc`: https://github.com/Ardumower/ardumower (none stated)
- `pw-ttp223-touch`: https://github.com/LetsDrinkSomeTea/kicad-bibliothek (licence file present, not recognised by GitHub — see repository)

---

## Board pictures (`public/looks/`)

Top-view board pictures (`public/looks/*.webp` + `public/looks/index.json`) are generated by
`tools/make-looks.mjs` from pin-aligned open-source breadboard artwork and KiCad footprints/3D models.
In addition to the KiCad, Adafruit, and Fritzing Core libraries listed above, `public/looks/` uses:

### 8. Seeed Studio Fritzing Parts
- **Repository**: https://github.com/Seeed-Studio/fritzing_parts (commit `aec4c5d84a93a3ecac34c1e2fb5de92975d1ddcc`)
- **Author**: Seeed Studio contributors (incl. Gokul, vanepp)
- **Licence**: CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/)
- **Parts**: XIAO ESP32C3, XIAO ESP32S3, XIAO ESP32C6, XIAO RP2040.

### 9. Wokwi Elements
- **Repository**: https://github.com/wokwi/wokwi-elements
- **Author**: Uri Shaked (Copyright 2020)
- **Licence**: MIT License
- **Parts**: ESP32 DevKit V1, GY-521 MPU-6050, LCD2004, KY-040, HX711, HC-SR501.

### 10. squix78 ESP8266 Fritzing Parts
- **Repository**: https://github.com/squix78/esp8266-fritzing-parts (commit `a94a6c368cd8f5e6076f66d2fc84ed7da27d2143`)
- **Author**: Daniel Eichhorn
- **Licence**: MIT License
- **Parts**: SSD1306 0.96" I2C OLED (VCC GND SCL SDA), NodeMCU DevKit 1.0.

### 11. mkjanke Fritzing-Parts
- **Repository**: https://github.com/mkjanke/Fritzing-Parts (commit `6e7f8b1c2a83cf98eb58b2f2921323fd4170c986`)
- **Authors**: Werner Rothschopf, vanepp, MKJ
- **Licence**: GNU General Public License v3.0 (GPL-3.0)
- **Parts**: ESP32-C3-DevKitM-1.

### 12. Espressif KiCad Libraries
- **Repository**: https://github.com/espressif/kicad-libraries (commit `d5b68fd9269c639b3a60681e00b91df33b4db4a3`)
- **Author**: Espressif Systems
- **Licence**: CC BY-SA 4.0 (KiCad Libraries License)
- **Parts**: ESP32-DevKitC, ESP32-C3-DevKitC-02, ESP32-C6-DevKitC-1, ESP32-S2-DevKitM-1, ESP32-S3-DevKitC-1.

### 14. Raspberry Pi Pico / Pico W Fritzing Parts
- **Documents**: `RP-008310-DS` (`Pico-R3-Fritzing.fzpz`), `RP-008316-DS` (`PicoW-Fritzing.fzpz`), documented in https://github.com/raspberrypi/documentation
- **Authors**: Raspberry Pi (Alasdair Allan, Jack Wills, vanepp, Natalie Turner)
- **Licence**: BSD (permissive zero-clause design grant: permission to use, copy, modify, and distribute for any purpose with or without fee)

### 15. Elegoo Fritzing Bin & mgesteiro Fritzing Parts
- **ElegooFritzingBin**: https://github.com/marcinwisniowski/ElegooFritzingBin (commit `c189343713f495459693d57d75afca0fba3d60a8`, MIT, Copyright 2019 Marcin F. Wiśniowski)
- **mgesteiro/fritzing-parts**: https://github.com/mgesteiro/fritzing-parts (commit `56ef4f1b691add1d75309e99323f0a1054da24ab`, CC BY-SA 4.0)

### 16. Tackjoint procedural board looks
- **Repository**: https://github.com/williavs/tackjoint (`tools/looks-extra.json`, `src/lookCache.ts`, `src/tryStage.ts`)
- **Author**: The Tackjoint authors
- **Licence**: GNU General Public License v3.0 or later (GPL-3.0-or-later)
- **Parts**:
  - `pw-toggle-spdt` (`tackjoint/spdt-toggle-procedural`): procedural 3D miniature SPDT toggle switch body and tilting bat lever drawn by this project.
  - `ds-inmp441-i2s-mic` (`tackjoint/inmp441-datasheet-procedural`): procedural 3D breakout drawn by this project from factual dimensions in TDK InvenSense INMP441 datasheet DS-INMP441-00 Rev 1.1 (https://datasheet.octopart.com/INMP441-InvenSense-datasheet-155375882.pdf) for the IC, the Robiz INMP441 module page (https://robiz.net/en-gb/inmp441) for the 14 mm notched board, 6 pins at 2.54 mm and pin names, and QEDA footprint `SENSOR_INMP441-BOARD` (https://git.cuvoodoo.info/kingkevin/qeda_library, no licence stated, dimensions only, nothing copied) for the 12.0 mm width, 7.62 mm row spacing, pin sides and 5.5 mm height.
  - `pw-ws2812b-strip` (`adafruit/1426-neopixel-stick-8`): procedural 8-LED NeoPixel stick drawn from factual dimensions on Adafruit product 1426 (https://www.adafruit.com/product/1426).

```text
MIT License

Copyright (c) Adafruit Industries

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
