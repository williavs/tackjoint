// Onboard power regulators, quiescent loads, brown-out thresholds, and plain-English power diagnostics for MCU boards.
import type { Board } from '../core/types.ts';
import { boardOf } from '../third_party/perfwright/core/boards.mjs';
import { type PwCatalog, netMap } from '../third_party/perfwright/core/doc.mjs';
import type { PwSimNetlist } from '../third_party/perfwright/core/sim.mjs';
import type { ToSimDocResult } from './doc.ts';

export interface BoardRegulatorSpec {
  inPin: string;
  outPin: string;
  volts: number;
  drop: number;
  amps: number;
  /** Regulator quiescent draw in amps (from input to ground). */
  idle?: number;
}

export interface BoardPowerSpec {
  /** Main operating rail pin name (the rail the MCU core runs from). */
  mainRail: string;
  /** Nominal voltage of the main rail. */
  nominalV: number;
  /** Lowest main-rail voltage where the board still runs (brown-out threshold). */
  minV: number;
  /** Realistic own current draw on the main rail in mA (drains decoupling caps when power is cut). */
  loadMa: number;
  /** Onboard regulators from external power input pin -> main rail, and main rail -> secondary rail. */
  regulators: BoardRegulatorSpec[];
  /** Field paths in this row whose value is not read from a document (e.g. 'loadMa', 'regulators[0].drop'). */
  estimates: string[];
  /** Datasheet / schematic reference with document URLs. */
  source: string;
}

const REG_INPUT_CAP_F = 10e-6;

/**
 * Keyed by id patterns matching src/third_party/perfwright/core/boards.mjs.
 * Every regulator uses perfsim's `U in out volts common drop amps` element.
 * Rules per field (applied uniformly; anything not meeting the rule is listed in `estimates`):
 * - `drop`: datasheet dropout from the table row whose load current is nearest to `loadMa` (row noted per entry; max if given, else typ in `estimates`; if no row is within 5x of `loadMa`, keep pre-Stage-2 value in `estimates`). Switching converters stay as estimates.
 * - `amps`: board maker's stated rail limit if documented, else regulator rated output current.
 * - `idle`: datasheet typical quiescent/ground current. `volts`, `nominalV`: as documented.
 * - `minV`: as-shipped brown-out or reset threshold from fuses or chip default config (Arduino `boards.txt` + BODLEVEL; ESP-IDF default BOD; bare chip with BOD off by default -> datasheet min operating voltage); else pre-Stage-2 value in `estimates`.
 * - `loadMa`: maker's board-level figure if published; else old value in `estimates`.
 * - Official doc disagreement: keep old value in `estimates` and name both documents.
 */
export const BOARD_POWER_TABLE: ReadonlyArray<readonly [RegExp, BoardPowerSpec]> = [
  [
    /^arduino-nano$/,
    {
      mainRail: '5V',
      nominalV: 5,
      minV: 2.7,
      loadMa: 20,
      regulators: [
        { inPin: 'VIN', outPin: '5V', volts: 5, drop: 1.2, amps: 0.8, idle: 0.005 },
        { inPin: '5V', outPin: '3V3', volts: 3.3, drop: 0.3, amps: 0.05 },
      ],
      // LM1117 max drop 1.2 V @100 mA (§7.5 p. 6, 0-125 C; §7.6 LM1117I -40 C max is 1.3 V); minV=2.7 V BODLEVEL=101 (boards.txt extended_fuses=0xFD, Atmel-8271 Table 29-12); loadMa TBC; FT232R omits LDO drop.
      estimates: ['loadMa', 'regulators[1].drop'],
      source: 'Arduino Nano v3.3 schematic (LM1117IMPX-5.0, FT232RL) https://docs.arduino.cc/resources/schematics/A000005-schematics.pdf ; Nano datasheet https://docs.arduino.cc/resources/datasheets/A000005-datasheet.pdf ; ArduinoCore-avr boards.txt https://raw.githubusercontent.com/arduino/ArduinoCore-avr/master/boards.txt ; TI LM1117 §7.5 https://www.ti.com/lit/ds/symlink/lm1117.pdf ; FTDI FT232R §4.2,§5.2 https://www.farnell.com/datasheets/2007793.pdf ; ATmega328P Atmel-8271 https://docs.arduino.cc/resources/datasheets/Atmel-8271-8-bit-AVR-Microcontroller-ATmega48A-48PA-88A-88PA-168A-168PA-328-328P_datasheet_Complete.pdf',
    },
  ],
  [
    /^arduino-uno$/,
    {
      mainRail: '5V',
      nominalV: 5,
      minV: 2.7,
      loadMa: 45,
      regulators: [
        { inPin: 'VIN', outPin: '5V', volts: 5, drop: 1.2, amps: 1.0, idle: 0.005 },
        { inPin: '5V', outPin: '3V3', volts: 3.3, drop: 0.225, amps: 0.15 },
      ],
      // Official docs disagree on U1: schematic=NCP1117ST50T3G (1.10 V max @100 mA, 1 A, 6 mA) vs User Manual §3.1=SPX1117M3-L-5 (1.20 V max @100 mA, 0.8 A, 5 mA); U2=LP2985 legacy full-temp max drop 0.225 V @50 mA (M3 rev 0.184 V); minV=2.7 V BODLEVEL=101 (boards.txt extended_fuses=0xFD, Atmel-8271 Table 29-12); loadMa est.
      estimates: ['loadMa', 'regulators[0].drop', 'regulators[0].amps', 'regulators[0].idle'],
      source: 'Arduino Uno R3 schematic (NCP1117ST50T3G, LP2985-33DBVR) https://docs.arduino.cc/resources/schematics/A000066-schematics.pdf ; Uno R3 User Manual §3.1 (SPX1117M3-L-5) https://docs.arduino.cc/resources/datasheets/A000066-datasheet.pdf ; ArduinoCore-avr boards.txt https://raw.githubusercontent.com/arduino/ArduinoCore-avr/master/boards.txt ; onsemi NCP1117 https://www.onsemi.com/pdf/datasheet/ncp1117-d.pdf ; MaxLinear SPX1117 https://www.maxlinear.com/ds/spx1117.pdf ; TI LP2985 §5.5 https://www.ti.com/lit/ds/symlink/lp2985.pdf ; ATmega328P Atmel-8271 https://docs.arduino.cc/resources/datasheets/Atmel-8271-8-bit-AVR-Microcontroller-ATmega48A-48PA-88A-88PA-168A-168PA-328-328P_datasheet_Complete.pdf',
    },
  ],
  [
    /^(?:sparkfun-)?pro-mini$/,
    {
      mainRail: 'VCC',
      nominalV: 5,
      minV: 2.7,
      loadMa: 15,
      regulators: [{ inPin: 'RAW', outPin: 'VCC', volts: 5, drop: 0.23, amps: 0.15, idle: 0.00008 }],
      // MIC5205-5.0: 0.23 V full-temp max @50 mA (Table 1-1 p. 3), 80 uA typ idle (p. 4); minV=2.7 V BODLEVEL=101 (boards.txt pro.menu.cpu.16MHzatmega328 extended_fuses=0xFD, Atmel-8271 Table 29-12); loadMa est.
      estimates: ['loadMa'],
      source: 'SparkFun Pro Mini v14 schematic (MIC5205) https://cdn.sparkfun.com/datasheets/Dev/Arduino/Boards/Arduino-Pro-Mini-v14.pdf ; Pro Mini 5V/16MHz pinout https://cdn.sparkfun.com/assets/d/5/2/f/0/ProMini16MHzv2.pdf ; ArduinoCore-avr boards.txt https://raw.githubusercontent.com/arduino/ArduinoCore-avr/master/boards.txt ; Microchip MIC5205 Table 1-1 https://ww1.microchip.com/downloads/en/DeviceDoc/20005785A.pdf ; ATmega328P Atmel-8271 https://docs.arduino.cc/resources/datasheets/Atmel-8271-8-bit-AVR-Microcontroller-ATmega48A-48PA-88A-88PA-168A-168PA-328-328P_datasheet_Complete.pdf',
    },
  ],
  [
    /^atmega328p$/,
    {
      mainRail: 'VCC',
      nominalV: 5,
      minV: 1.8,
      loadMa: 12,
      regulators: [],
      // Bare chip with BOD off by default (Atmel-8271 Table 28-6 p. 282 BODLEVEL=111): minV=1.8 V datasheet min operating voltage (p. 2, Fig 29-1 p. 303; 16 MHz SOA 4.5 V); loadMa 16 MHz est (Table 29-8 lists 5.2 mA typ @ 8 MHz).
      estimates: ['loadMa'],
      source: 'ATmega48A/PA/88A/PA/168A/PA/328/P Datasheet (Atmel-8271I) p. 2, §29.2.8 Table 29-8 p. 303, §29.3 Fig 29-1 p. 303, §29.5 Table 29-12 p. 305 https://docs.arduino.cc/resources/datasheets/Atmel-8271-8-bit-AVR-Microcontroller-ATmega48A-48PA-88A-88PA-168A-168PA-328-328P_datasheet_Complete.pdf',
    },
  ],
  [
    /^attiny85$/,
    {
      mainRail: 'VCC',
      nominalV: 5,
      minV: 2.7,
      loadMa: 5,
      regulators: [],
      // Bare chip with BOD off by default (Atmel-2586Q Table 20-4 p. 148 BODLEVEL=111): minV=2.7 V ATtiny85-20PU min operating voltage (p. 1, Fig 21-2 p. 163), loadMa=5 mA typ Active 8 MHz @ 5 V (Table 21-1 p. 162).
      estimates: [],
      source: 'Microchip ATtiny25/45/85 Datasheet (Atmel-2586Q) p. 1, §21.2 Table 21-1 p. 162, §21.3 Fig 21-2 p. 163 https://ww1.microchip.com/downloads/en/DeviceDoc/Atmel-2586-AVR-8-bit-Microcontroller-ATtiny25-ATtiny45-ATtiny85_Datasheet.pdf',
    },
  ],
  [
    /^rpi-pico(?:-2)?-w$/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.8,
      loadMa: 45,
      regulators: [{ inPin: 'VSYS', outPin: '3V3', volts: 3.3, drop: 0.1, amps: 0.3, idle: 0.00002 }],
      // RT6154AGQW (20 uA typ Iq, 300 mA board 3V3 limit): buck-boost converter (input 1.8 to 5.5 V); modelled as a low-dropout regulator, so inputs below 3.4 V read as unpowered here. minV=2.8 V pre-Stage-2 est (no 3V3 BOD doc; RP2040 BOR is on 1.1 V DVDD, RP2350 PDF >10 MB); loadMa est.
      estimates: ['minV', 'loadMa', 'regulators[0].drop'],
      source: 'Raspberry Pi Pico 2 W datasheet §2.1,§2.3,§3.4 https://pip-assets.raspberrypi.com/categories/1088-raspberry-pi-pico-2-w/documents/RP-008304-DS-4-pico-2-w-datasheet.pdf ; Pico 2 W schematic (RT6154AGQW) https://datasheets.raspberrypi.com/picow/pico-2-w-schematic.pdf ; Pico W design files https://datasheets.raspberrypi.com/picow/RPi-PicoW-PUBLIC-20220607.zip ; Richtek RT6154A/B §12 https://www.richtek.com/content/dam/richtek/data/en/resources/product-specifications/rt61/rt6154a-rt6154b/product-data-sheets/pdf/DS6154AB-05.pdf',
    },
  ],
  [
    /^rpi-pico/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.8,
      loadMa: 25,
      regulators: [{ inPin: 'VSYS', outPin: '3V3', volts: 3.3, drop: 0.1, amps: 0.3, idle: 0.00006 }],
      // RT6150B-33GQW (60 uA typ Iq, 300 mA board 3V3 limit): buck-boost converter (input 1.8 to 5.5 V); modelled as a low-dropout regulator, so inputs below 3.4 V read as unpowered here. minV=2.8 V pre-Stage-2 est (no 3V3 BOD doc; RP2040 BOR is on 1.1 V DVDD, RP2350 PDF >10 MB); loadMa est.
      estimates: ['minV', 'loadMa', 'regulators[0].drop'],
      source: 'Raspberry Pi Pico 2 datasheet §2.1,§3.3,§4.1.2,§5.4 https://pip-assets.raspberrypi.com/categories/1005-raspberry-pi-pico-2/documents/RP-008299-DS-3-pico-2-datasheet.pdf ; Pico 1 design files (RT6150B-33GQW) https://datasheets.raspberrypi.com/pico/RPi-Pico-R3-PUBLIC-20200119.zip ; Richtek RT6150A/B p. 4 https://www.richtek.com/content/dam/richtek/data/en/resources/product-specifications/rt61/rt6150a-rt6150b/product-data-sheets/pdf/DS6150AB-06.pdf',
    },
  ],
  [
    /^esp32-devkit-v1$/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.43,
      loadMa: 50,
      regulators: [{ inPin: 'VIN', outPin: '3V3', volts: 3.3, drop: 1.1, amps: 1.0, idle: 0.006 }],
      // DOIT U1=NCP1117 (1.10 V max drop @100 mA p. 3, 1 A rated, 6 mA typ Iq); minV=2.43 V ESP-IDF default BOD (ESP_BROWNOUT_DET_LVL_SEL_0); loadMa est.
      estimates: ['loadMa'],
      source: 'DOIT ESP32 DevKit V1 schematic (U1=NCP1117) https://embedded-systems-design.github.io/overview-of-the-esp32-devkit-doit-v1/SchematicsforESP32.pdf ; onsemi NCP1117 p. 3-4 https://www.onsemi.com/pdf/datasheet/ncp1117-d.pdf ; ESP-IDF esp32 Kconfig.power https://raw.githubusercontent.com/espressif/esp-idf/master/components/esp_hw_support/power_supply/port/esp32/Kconfig.power ; ESP32 datasheet §5.2 https://www.espressif.com/sites/default/files/documentation/esp32_datasheet_en.pdf',
    },
  ],
  [
    /^esp32-devkitc$/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.43,
      loadMa: 50,
      regulators: [{ inPin: '5V', outPin: '3V3', volts: 3.3, drop: 1.1, amps: 1.0, idle: 0.005 }],
      // U2=AMS1117-3.3 (1 A rated, 5 mA typ Iq; drop=1.1 V pre-Stage-2 est because datasheet only lists IOUT=0.8 A, 16x loadMa); minV=2.43 V ESP-IDF default BOD (ESP_BROWNOUT_DET_LVL_SEL_0); loadMa est.
      estimates: ['loadMa', 'regulators[0].drop'],
      source: 'Espressif ESP32-DevKitC V4 schematic (U2=AMS1117-3.3) https://dl.espressif.com/dl/schematics/esp32_devkitc_v4_sch.pdf ; AMS1117 datasheet p. 1-3 http://www.advanced-monolithic.com/pdf/ds1117.pdf ; ESP-IDF esp32 Kconfig.power https://raw.githubusercontent.com/espressif/esp-idf/master/components/esp_hw_support/power_supply/port/esp32/Kconfig.power ; ESP32 datasheet §5.2 https://www.espressif.com/sites/default/files/documentation/esp32_datasheet_en.pdf',
    },
  ],
  [
    /^esp32-c5-devkitc-1$/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.51,
      loadMa: 50,
      regulators: [{ inPin: '5V', outPin: '3V3', volts: 3.3, drop: 0.5, amps: 1.0, idle: 0.00004 }],
      // SY8088AAC 100%-duty buck (1 A rated, 40 uA typ Iq; drop est, RDS(ON) 260 mOhm typ, no max drop spec, modelled as LDO); minV=2.51 V ESP-IDF default BOD (ESP_BROWNOUT_DET_LVL_SEL_7); loadMa est.
      estimates: ['loadMa', 'regulators[0].drop'],
      source: 'ESP32-C5-DevKitC-1 v1.2 schematic (SY8088AAC) https://dl.espressif.com/dl/schematics/SCH_ESP32-C5-DevkitC-1_V1.2_20250211.pdf ; Silergy SY8088 p. 1,3 https://datasheet.octopart.com/SY8088AAC-Silergy-datasheet-194212273.pdf ; ESP-IDF esp32c5 Kconfig.power https://raw.githubusercontent.com/espressif/esp-idf/master/components/esp_hw_support/power_supply/port/esp32c5/Kconfig.power ; ESP32-C5 datasheet §5.2 https://documentation.espressif.com/esp32-c5_datasheet_en.pdf',
    },
  ],
  [
    /^esp32-p4-function-ev$/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.6,
      loadMa: 50,
      regulators: [{ inPin: '5V', outPin: '3V3', volts: 3.3, drop: 0.5, amps: 2.0, idle: 0.000035 }],
      // TLV62569 100%-duty buck (2 A rated, 35 uA typ Iq; drop est, RDS(ON) 100 mOhm typ + DCR, no max drop spec, modelled as LDO); minV=2.6 V ESP-IDF default BOD (ESP_BROWNOUT_DET_LVL_SEL_7; v0.x fixed ~2.52 V); loadMa est.
      estimates: ['loadMa', 'regulators[0].drop'],
      source: 'ESP32-P4-Function-EV v1.52 schematic (TLV62569) https://dl.espressif.com/dl/schematics/esp32-p4-function-ev-board-schematics_v1.52.pdf ; TI TLV62569 §6.3,§6.5,§7.3.2 https://www.ti.com/lit/ds/symlink/tlv62569.pdf ; ESP-IDF esp32p4 Kconfig.power https://raw.githubusercontent.com/espressif/esp-idf/master/components/esp_hw_support/power_supply/port/esp32p4/Kconfig.power ; ESP32-P4 datasheet §5.2 https://documentation.espressif.com/esp32-p4_datasheet_en.pdf',
    },
  ],
  [
    /^esp32-/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.51,
      loadMa: 50,
      regulators: [
        { inPin: '5V', outPin: '3V3', volts: 3.3, drop: 0.08, amps: 0.8, idle: 0.00008 },
        { inPin: 'VBAT', outPin: '3V3', volts: 3.3, drop: 0.3, amps: 0.5, idle: 0.001 },
      ],
      // 10 DevKits use SGM2212-3.3XKC3G/TR (0.08 V full-temp max drop @100 mA p. 6, 800 mA rated, 80 uA typ Iq); minV=2.51 V ESP-IDF default BOD for C2/C3/C6/C61 (kept in estimates: catch-all spans S2/S3 2.44 V, H2 2.57 V); loadMa & VBAT->3V3 est.
      estimates: ['minV', 'loadMa', 'regulators[1].volts', 'regulators[1].drop', 'regulators[1].amps', 'regulators[1].idle'],
      source: 'Espressif DevKit schematics (SGM2212-3.3XKC3G/TR) https://dl.espressif.com/dl/schematics/SCH_ESP32-S3-DevKitC-1_V1.1_20221130.pdf , https://dl.espressif.com/dl/schematics/SCH_ESP32-C3-DEVKITM-1_V1_20200915A.pdf , https://dl.espressif.com/dl/schematics/esp32-c6-devkitc-1-schematics_v1.2.pdf , https://dl.espressif.com/dl/schematics/esp32-h2-devkitm-1_v1.3_schematics.pdf ; SG Micro SGM2212 p. 5-6 https://www.sg-micro.com/rect/assets/54089b71-cc25-4f36-af2e-34b07f00a108/SGM2212.pdf ; ESP-IDF Kconfig.power (C3/C6/S3/H2) https://raw.githubusercontent.com/espressif/esp-idf/master/components/esp_hw_support/power_supply/port/esp32c3/Kconfig.power , https://raw.githubusercontent.com/espressif/esp-idf/master/components/esp_hw_support/power_supply/port/esp32s3/Kconfig.power , https://raw.githubusercontent.com/espressif/esp-idf/master/components/esp_hw_support/power_supply/port/esp32h2/Kconfig.power',
    },
  ],
  [
    /^seeed-xiao-esp32c3$/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.51,
      loadMa: 25,
      regulators: [{ inPin: '5V', outPin: '3V3', volts: 3.3, drop: 0.3, amps: 0.5, idle: 0.000025 }],
      // U2=TLV75733PDBVR (25 uA typ Iq; drop=0.3 V pre-Stage-2 est because §5.5 only lists IOUT=1 A, 40x loadMa); minV=2.51 V ESP-IDF default BOD (ESP_BROWNOUT_DET_LVL_SEL_7); loadMa=25 mA Seeed wiki Modem-sleep; official Seeed docs disagree on amps (wiki/F1=500 mA vs schematic=700 mA).
      estimates: ['regulators[0].drop', 'regulators[0].amps'],
      source: 'Seeed XIAO ESP32C3 v1.3 schematic (U2=TLV75733PDBVR) https://files.seeedstudio.com/wiki/XIAO_WiFi/Resources/XIAO_ESP32C3_v1.3_SCH_260116.pdf ; Seeed Wiki https://wiki.seeedstudio.com/XIAO_ESP32C3_Getting_Started/ ; TI TLV757P §5.5 https://www.ti.com/lit/ds/symlink/tlv757p.pdf ; ESP-IDF esp32c3 Kconfig.power https://raw.githubusercontent.com/espressif/esp-idf/master/components/esp_hw_support/power_supply/port/esp32c3/Kconfig.power',
    },
  ],
  [
    /^seeed-xiao-esp32/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.51,
      loadMa: 45,
      regulators: [{ inPin: '5V', outPin: '3V3', volts: 3.3, drop: 0.3, amps: 0.6, idle: 0.0000023 }],
      // SGM6029CYG/TR 100%-duty buck (0.6 A S3 schematic Imax, 2.3 uA typ PSM Iq; drop est due to buck RDS(ON) + series LMBR4010BST5G Schottky); minV=2.51 V ESP-IDF default BOD for C6 (kept in estimates: row spans S3 2.44 V, C6 2.51 V); loadMa est.
      estimates: ['minV', 'loadMa', 'regulators[0].drop'],
      source: 'Seeed XIAO ESP32S3 v1.4 schematic (SGM6029CYG/TR) https://files.seeedstudio.com/wiki/SeeedStudio-XIAO-ESP32S3/new-res/202003751_XIAO%20ESP32S3_v1.4_SCH_260226.pdf.pdf ; XIAO ESP32C6 v1.0 schematic https://files.seeedstudio.com/wiki/SeeedStudio-XIAO-ESP32C6/XIAO_ESP32_C6_v1.0_SCH_260114.pdf ; SG Micro SGM6029 p. 2,5 https://www.sg-micro.com/rect/assets/3323f5dc-718f-4b81-b820-398ddb702989/SGM6029.pdf ; ESP-IDF Kconfig.power (S3/C6) https://raw.githubusercontent.com/espressif/esp-idf/master/components/esp_hw_support/power_supply/port/esp32s3/Kconfig.power , https://raw.githubusercontent.com/espressif/esp-idf/master/components/esp_hw_support/power_supply/port/esp32c6/Kconfig.power',
    },
  ],
  [
    /^seeed-xiao-rp2040$/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.8,
      loadMa: 25,
      regulators: [{ inPin: '5V', outPin: '3V3', volts: 3.3, drop: 0.3, amps: 0.5, idle: 0.00003 }],
      // U4=RS3236-3.3YUTDN4 (500 mA min, 30 uA typ Iq; drop=0.3 V pre-Stage-2 est because §8.3 only lists IOUT=500 mA, 20x loadMa; series D2 Schottky on VBUS); minV=2.8 V pre-Stage-2 est (no 3V3 BOD doc; RP2040 BOR is 0.86 V on 1.1 V DVDD); loadMa est.
      estimates: ['minV', 'loadMa', 'regulators[0].drop'],
      source: 'Seeed XIAO RP2040 v1.3 schematic (U4=RS3236-3.3YUTDN4) https://files.seeedstudio.com/wiki/XIAO-RP2040/res/Seeed-Studio-XIAO-RP2040-v1.3.pdf ; Runic RS3236 §8.3 p. 11 https://en.run-ic.com/upload/goods/20241223/202412230952555921.pdf ; RP2040 datasheet §2.12.3 https://pip-assets.raspberrypi.com/categories/814-rp2040/documents/RP-008371-DS-3-rp2040-datasheet.pdf',
    },
  ],
  [
    /^nodemcu-devkit-1\.0$/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.8,
      loadMa: 70,
      regulators: [{ inPin: 'VIN', outPin: '3V3', volts: 3.3, drop: 1.1, amps: 0.8, idle: 0.006 }],
      // Sheet 4 U4=NCP1117ST33T3G (1.10 V max drop @100 mA p. 3, 800 mA board working output, 6 mA typ Iq); minV=2.8 V pre-Stage-2 est (ESP8266EX has no documented BOD threshold; working min 2.5 V); loadMa est.
      estimates: ['minV', 'loadMa'],
      source: 'NodeMCU DevKit v1.0 schematic Sheet 4 (U4=NCP1117ST33T3G) https://raw.githubusercontent.com/nodemcu/nodemcu-devkit-v1.0/master/NODEMCU_DEVKIT_V1.0.PDF ; onsemi NCP1117 p. 3-4 https://www.onsemi.com/pdf/datasheet/ncp1117-d.pdf ; ESP8266EX datasheet §5.1 Table 5-1 https://www.espressif.com/sites/default/files/documentation/0a-esp8266ex_datasheet_en.pdf',
    },
  ],
  [
    /^wemos-d1-mini$/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.8,
      loadMa: 70,
      regulators: [{ inPin: '5V', outPin: '3V3', volts: 3.3, drop: 0.12, amps: 0.5, idle: 0.00003 }],
      // ME6211C33 (500 mA SOT23-5, 30 uA typ Iq; drop=0.12 V typ @100 mA p. 9 kept in estimates because datasheet gives no max); minV=2.8 V pre-Stage-2 est (no ESP8266EX BOD threshold; Espressif 2.5 V vs WEMOS 1.7 V); loadMa est.
      estimates: ['minV', 'loadMa', 'regulators[0].drop'],
      source: 'WEMOS D1 mini v3.0.0 & v4.0.0 schematics (ME6211C33) https://www.wemos.cc/en/latest/_static/files/sch_d1_mini_v3.0.0.pdf , https://www.wemos.cc/en/latest/_static/files/sch_d1_mini_v4.0.0.pdf ; Microne ME6211 p. 9 https://datasheet.lcsc.com/datasheet/pdf/c9ef11d769b31cb43b095af03eae2458.pdf?productCode=C403651 ; ESP8266EX datasheet §5.1 https://www.espressif.com/sites/default/files/documentation/0a-esp8266ex_datasheet_en.pdf',
    },
  ],
  [
    /^rpi-(?!pico)/,
    {
      mainRail: '3V3',
      nominalV: 3.3,
      minV: 2.8,
      loadMa: 150,
      regulators: [{ inPin: '5V', outPin: '3V3', volts: 3.3, drop: 0.3, amps: 0.5, idle: 0.005 }],
      // Zero/Zero 2 W use PAM2306AYPKE, 3B+/4B use XR77004/MxL7704, Pi 400/5/500/500+ schematics not public; no 3V3 minV or 3V3 pin limit published.
      estimates: ['minV', 'loadMa', 'regulators[0].drop', 'regulators[0].amps', 'regulators[0].idle'],
      source: 'Raspberry Pi GPIO & power docs https://raw.githubusercontent.com/raspberrypi/documentation/master/documentation/asciidoc/computers/raspberry-pi/gpio-on-raspberry-pi.adoc , https://raw.githubusercontent.com/raspberrypi/documentation/master/documentation/asciidoc/computers/raspberry-pi/power-supplies.adoc ; Zero/Zero 2 W/4B schematics (PAM2306AYPKE, MxL7704) https://datasheets.raspberrypi.com/rpizero/raspberry-pi-zero-reduced-schematics.pdf , https://datasheets.raspberrypi.com/rpi4/raspberry-pi-4-reduced-schematics.pdf ; Diodes PAM2306 https://www.diodes.com/assets/Datasheets/PAM2306.pdf ; MaxLinear MxL7704 https://www.maxlinear.com/ds/mxl7704.pdf',
    },
  ],
];

export function boardPowerOf(id: string): BoardPowerSpec | null {
  for (const [re, spec] of BOARD_POWER_TABLE) {
    if (re.test(id)) return spec;
  }
  const b = boardOf(id);
  if (!b) return null;
  // Generic fallback for any unlisted board: only gets power through its rail pins
  const railEntry = Object.entries(b.rails).find(([, v]) => Math.abs(v - b.high) < 0.3) ?? Object.entries(b.rails)[0];
  const mainRail = railEntry?.[0] ?? (b.high <= 3.5 ? '3V3' : '5V');
  return {
    mainRail,
    nominalV: b.high,
    minV: b.high <= 3.5 ? 2.8 : 2.7,
    loadMa: b.high <= 3.5 ? 35 : 20,
    regulators: [],
    estimates: ['minV', 'loadMa'],
    source: 'Generic board fallback (rail pins only)',
  };
}

export interface McuPowerInfo {
  partId: string;
  ref: string;
  label: string;
  matchedId: string;
  spec: BoardPowerSpec;
  gndNode: number;
  mainNode: number;
  mainPin: string;
  inputPins: { name: string; node: number | null; drop: number; outVolts: number }[];
  isUsbPowered: boolean;
}

export interface PostProcessPowerResult {
  lines: string[];
  text: string;
  primaryMcu: McuPowerInfo | null;
}

/**
 * Post-process Perfwright's simNetlist() text before wasm.load().
 * Element indexes are line numbers, so existing lines are ONLY replaced in place and new lines are ONLY appended.
 */
export function applyBoardPower(
  netlist: PwSimNetlist,
  translated: ToSimDocResult,
  board: Board,
  cat: PwCatalog,
  opts: { selectedPower: string | null; supplyVolts?: number },
): PostProcessPowerResult {
  const lines = netlist.text ? netlist.text.split('\n') : [];
  const nm = netMap(translated.doc);
  const appended: string[] = [];
  let nextNode = Math.max(0, ...Object.values(netlist.nodes), ...Object.values(netlist.holes));

  const pinNodesNamed = (ref: string, id: string, pinName: string, allocate = false): number[] => {
    const def = cat.get(id);
    if (!def) return [];
    const out: number[] = [];
    for (const q of def.pins) {
      if (q.name !== pinName) continue;
      const pwPin = `${ref}.${q.n}`;
      const net = nm.get(pwPin);
      let node = (net !== undefined ? netlist.nodes[net] : undefined) ?? netlist.holes[pwPin];
      if (node === undefined && allocate && net !== undefined) {
        node = ++nextNode;
        netlist.nodes[net] = node;
        netlist.holes[pwPin] = node;
      }
      if (node !== undefined && !out.includes(node)) out.push(node);
    }
    return out;
  };

  let primaryMcu: McuPowerInfo | null = null;

  for (let mIdx = 0; mIdx < netlist.mcus.length; mIdx++) {
    const mcu = netlist.mcus[mIdx];
    const partId = translated.refToPartId[mcu.ref];
    if (!partId) continue;
    const rep = translated.parts[partId];
    const matchedId = rep?.matchedId;
    if (!matchedId) continue;
    const spec = boardPowerOf(matchedId);
    if (!spec) continue;

    const isUsbPowered = opts.selectedPower === `usb:${partId}`;
    const gndNode = mcu.gnd ?? 0;
    const mainNodes = pinNodesNamed(mcu.ref, matchedId, spec.mainRail);
    const mainNode = mainNodes[0] ?? 0;

    const inputPins: McuPowerInfo['inputPins'] = [];
    const seenIn = new Set<string>();
    for (const reg of spec.regulators) {
      if (reg.outPin !== spec.mainRail || seenIn.has(reg.inPin)) continue;
      seenIn.add(reg.inPin);
      const nodes = pinNodesNamed(mcu.ref, matchedId, reg.inPin, !isUsbPowered);
      inputPins.push({ name: reg.inPin, node: nodes[0] ?? null, drop: reg.drop, outVolts: reg.volts });
    }

    if (mIdx === 0) {
      primaryMcu = {
        partId,
        ref: mcu.ref,
        label: board.parts[partId]?.label ?? partId,
        matchedId,
        spec,
        gndNode,
        mainNode,
        mainPin: spec.mainRail,
        inputPins,
        isUsbPowered,
      };
    }

    if (isUsbPowered) continue;

    // 1. Replace this MCU's USB rail V sources IN PLACE with 1 GOhm resistors (zero index shift)
    const railNodeSet = new Set<number>();
    for (const railName of Object.keys(mcu.board?.rails ?? {})) {
      for (const n of pinNodesNamed(mcu.ref, matchedId, railName)) railNodeSet.add(n);
    }

    for (const item of netlist.items) {
      if (item.ref === mcu.ref && item.kind === 'source') {
        const line = lines[item.index];
        if (line && line.startsWith('V ')) {
          const [, a = '0', b = '0'] = line.split(/\s+/);
          lines[item.index] = `R ${a} ${b} 1e9`;
        }
      }
    }
    // Also neutralize any USB fallback `V <usb> <gnd> <v>` immediately followed by `D <usb> <rail> 0.3`
    for (let i = 0; i < lines.length - 1; i++) {
      const mV = /^V\s+(\d+)\s+(\d+)\s+/.exec(lines[i]);
      if (!mV) continue;
      const mD = /^D\s+(\d+)\s+(\d+)\s+0\.3$/.exec(lines[i + 1]);
      if (mD && mD[1] === mV[1] && Number(mV[2]) === gndNode && railNodeSet.has(Number(mD[2]))) {
        lines[i] = `R ${mV[1]} ${mV[2]} 1e9`;
      }
    }

    // 2. Tie duplicate pins of the same rail/input name on this board (e.g. multiple 3V3 or 5V pins on ESP32/NodeMCU)
    const tiedNames = new Set<string>([spec.mainRail, ...Object.keys(mcu.board?.rails ?? {})]);
    for (const reg of spec.regulators) {
      tiedNames.add(reg.inPin);
      tiedNames.add(reg.outPin);
    }
    for (const pName of tiedNames) {
      const nodes = pinNodesNamed(mcu.ref, matchedId, pName);
      for (let k = 1; k < nodes.length; k++) {
        appended.push(`R ${nodes[k]} ${nodes[0]} 0.01`);
      }
    }

    // 3. Append onboard regulators (`U in out volts common drop amps`) + quiescent draw
    for (const reg of spec.regulators) {
      const inNodes = pinNodesNamed(mcu.ref, matchedId, reg.inPin, true);
      const outNodes = pinNodesNamed(mcu.ref, matchedId, reg.outPin, true);
      if (inNodes.length === 0 || outNodes.length === 0) continue;
      const inNode = inNodes[0];
      const outNode = outNodes[0];
      if (inNode === outNode) continue;
      appended.push(`U ${inNode} ${outNode} ${reg.volts} ${gndNode} ${reg.drop} ${reg.amps}`);
      if (reg.idle && reg.idle > 0) {
        const iqOhms = Math.round((Math.abs(reg.volts) + reg.drop) / reg.idle);
        appended.push(`R ${inNode} ${gndNode} ${iqOhms}`);
        // ponytail: one input capacitor value for every board. ESTIMATE, not read per board (schematics show 4.7 to 47 uF).
        // Without it the engine does not settle when a switch opens ahead of a regulator whose idle current is in the uA range
        // (esp.test.ts battery-switch case fails); ask upstream for a solver fix, then drop this or make it a per-row figure.
        appended.push(`C ${inNode} ${gndNode} ${REG_INPUT_CAP_F}`);
      }
    }

    // 4. Append realistic board own load on its main rail so caps drain after power is cut
    if (mainNode !== gndNode && spec.loadMa > 0) {
      const loadOhms = +(spec.nominalV / (spec.loadMa / 1000)).toFixed(2);
      appended.push(`R ${mainNode} ${gndNode} ${loadOhms}`);
    }
  }

  // 5. If powering via a header wired straight to an MCU rail pin, sim.mjs skipped its bench V source because the MCU's
  //    now-removed V source had put that node into `powered`. Restore the chosen header voltage here.
  const selOpt = translated.powerOptions.find(o => o.id === opts.selectedPower);
  if (selOpt?.kind === 'header') {
    const hdrRef = translated.partIdToRef[selOpt.partId];
    const hdrVolts = opts.supplyVolts ?? 5;
    if (hdrRef) {
      for (const net of translated.doc.nets) {
        if (net.name === 'GND') continue;
        if (!net.pins.some(p => p.startsWith(hdrRef + '.'))) continue;
        const node = netlist.nodes[net.name];
        if (node === undefined || node === 0) continue;
        const alreadyDriven =
          lines.some(l => l.startsWith(`V ${node} `)) || appended.some(l => l.startsWith(`V ${node} `));
        if (!alreadyDriven) {
          appended.push(`V ${node} 0 ${hdrVolts}`);
        }
      }
    }
  }

  const finalLines = appended.length ? [...lines, ...appended] : lines;
  return {
    lines: finalLines,
    text: finalLines.join('\n'),
    primaryMcu,
  };
}

function fmtNeededVolts(v: number): string {
  const rounded = Math.round(v);
  if (Math.abs(v - rounded) < 0.25) return `${rounded} V`;
  return `${v.toFixed(1)} V`;
}

interface SwitchCandidate {
  a: number;
  b: number;
  label: string;
  verb: string;
}

/**
 * Determine a plain-English reason and cure when an MCU has no power.
 * Names a switch ONLY if closing it would really connect an active supply to the MCU's power input or main rail.
 */
export function diagnoseUnpoweredMcu(
  info: McuPowerInfo,
  lines: string[],
  netlist: PwSimNetlist,
  translated: ToSimDocResult,
  board: Board,
  inputState: Record<string, number>,
  volts: Float64Array,
): { title: string; detail: string } {
  const title = `${info.label} has no power`;
  const gndV = volts[info.gndNode] ?? 0;
  const vAt = (node: number | null) => (node === null ? 0 : Math.max(0, (volts[node] ?? 0) - gndV));
  const mainV = vAt(info.mainNode);

  // Build conducting graph (excluding ground node 0) + collect live V sources and open switches
  const liveSources: { plus: number; minus: number; volts: number }[] = [];
  const adj = new Map<number, number[]>(); // undirected conducting edges (non-zero nodes)
  const dirFwd = new Map<number, number[]>(); // directed edges a -> b (diodes, regulators)
  const dirRev = new Map<number, number[]>(); // reverse directed edges b -> a
  const addUndir = (u: number, v: number) => {
    if (u === 0 || v === 0 || u === v) return;
    (adj.get(u) ?? adj.set(u, []).get(u)!).push(v);
    (adj.get(v) ?? adj.set(v, []).get(v)!).push(u);
  };
  const addDir = (u: number, v: number) => {
    if (u === 0 || v === 0 || u === v) return;
    (dirFwd.get(u) ?? dirFwd.set(u, []).get(u)!).push(v);
    (dirRev.get(v) ?? dirRev.set(v, []).get(v)!).push(u);
  };

  // Map switch element line index -> current closed boolean & open candidate info
  const switchClosed = new Map<number, boolean>();
  const openSwitches: SwitchCandidate[] = [];

  for (const item of netlist.items) {
    const partId = translated.refToPartId[item.ref];
    if (!partId) continue;
    const part = board.parts[partId];
    const partLabel = part?.label ?? partId;
    const pinCount = part ? (part.kind === 'onboard' ? part.pins.length : part.pins.length) : 0;

    if (item.kind === 'button') {
      const closed = Boolean(inputState[partId]);
      switchClosed.set(item.index, closed);
      const m = /^S\s+(\d+)\s+(\d+)\s+/.exec(lines[item.index] ?? '');
      if (!closed && m) {
        openSwitches.push({ a: Number(m[1]), b: Number(m[2]), label: partLabel, verb: `Hold the ${partLabel}` });
      }
    } else if (item.kind === 'spdt') {
      const side = inputState[partId] ? 1 : 0;
      switchClosed.set(item.index, side === 0);
      switchClosed.set(item.index + 1, side === 1);
      if (pinCount === 2) {
        // 2-pin switch uses COM <-> 3 (item.index + 1): open when side === 0
        const m = /^S\s+(\d+)\s+(\d+)\s+/.exec(lines[item.index + 1] ?? '');
        if (side === 0 && m) {
          openSwitches.push({ a: Number(m[1]), b: Number(m[2]), label: partLabel, verb: `Turn on the ${partLabel}` });
        }
      } else {
        // 3-pin switch: whichever throw is currently open
        const openIdx = side === 0 ? item.index + 1 : item.index;
        const m = /^S\s+(\d+)\s+(\d+)\s+/.exec(lines[openIdx] ?? '');
        if (m) {
          openSwitches.push({ a: Number(m[1]), b: Number(m[2]), label: partLabel, verb: `Flip the ${partLabel}` });
        }
      }
    } else if (item.kind === 'dip') {
      const ctlId = `${partId}:${item.way}`;
      const closed = Boolean(inputState[ctlId]);
      switchClosed.set(item.index, closed);
      const m = /^S\s+(\d+)\s+(\d+)\s+/.exec(lines[item.index] ?? '');
      if (!closed && m) {
        openSwitches.push({
          a: Number(m[1]),
          b: Number(m[2]),
          label: `${partLabel} ${(item.way ?? 0) + 1}`,
          verb: `Turn on ${partLabel} ${(item.way ?? 0) + 1}`,
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const f = line.split(/\s+/);
    const tag = f[0];
    if (tag === 'V') {
      const plus = Number(f[1]);
      const minus = Number(f[2]);
      const v = Number(f[3]);
      if (Number.isFinite(v) && Math.abs(v) > 0.5) {
        liveSources.push(v >= 0 ? { plus, minus, volts: v } : { plus: minus, minus: plus, volts: -v });
      }
    } else if (tag === 'R') {
      const ohms = Number(f[3]);
      if (Number.isFinite(ohms) && ohms < 1000) addUndir(Number(f[1]), Number(f[2]));
    } else if (tag === 'L') {
      addUndir(Number(f[1]), Number(f[2]));
    } else if (tag === 'S') {
      const closed = switchClosed.has(i) ? switchClosed.get(i)! : Number(f[3]) !== 0;
      if (closed) addUndir(Number(f[1]), Number(f[2]));
    } else if (tag === 'D') {
      addDir(Number(f[1]), Number(f[2]));
    } else if (tag === 'U') {
      addDir(Number(f[1]), Number(f[2]));
    }
  }

  // Ground connectivity check: does any live source return share the MCU's ground node (0)?
  const gndOk = liveSources.some(s => s.minus === info.gndNode);

  // Reachable from live V sources (forward)
  const fromSupply = new Set<number>();
  const qSup: number[] = [];
  for (const s of liveSources) {
    if (s.plus !== 0 && !fromSupply.has(s.plus)) {
      fromSupply.add(s.plus);
      qSup.push(s.plus);
    }
  }
  while (qSup.length > 0) {
    const cur = qSup.pop()!;
    for (const nxt of [...(adj.get(cur) ?? []), ...(dirFwd.get(cur) ?? [])]) {
      if (!fromSupply.has(nxt)) {
        fromSupply.add(nxt);
        qSup.push(nxt);
      }
    }
  }

  // Reachable backwards from each MCU power entry pin (input pins + main rail)
  const entryTargets: { name: string; node: number }[] = [];
  for (const ip of info.inputPins) {
    if (ip.node !== null && ip.node !== 0) entryTargets.push({ name: ip.name, node: ip.node });
  }
  if (info.mainNode !== 0) entryTargets.push({ name: info.mainPin, node: info.mainNode });

  const reachEntry = (targetNode: number): Set<number> => {
    const seen = new Set<number>([targetNode]);
    const q = [targetNode];
    while (q.length > 0) {
      const cur = q.pop()!;
      for (const nxt of [...(adj.get(cur) ?? []), ...(dirRev.get(cur) ?? [])]) {
        if (!seen.has(nxt)) {
          seen.add(nxt);
          q.push(nxt);
        }
      }
    }
    return seen;
  };

  // 1. Check if closing a single open switch really connects a live supply to an MCU power pin
  if (gndOk && openSwitches.length > 0) {
    for (const tgt of entryTargets) {
      const toTarget = reachEntry(tgt.node);
      for (const sw of openSwitches) {
        const bridges =
          (fromSupply.has(sw.a) && toTarget.has(sw.b)) || (fromSupply.has(sw.b) && toTarget.has(sw.a));
        if (bridges) {
          const pinV = vAt(tgt.node);
          return { title, detail: `${tgt.name} is at ${pinV.toFixed(1)} V. ${sw.verb}.` };
        }
      }
    }
  }

  // 2. Input pin has some voltage (> 0.3 V), but too little for the onboard regulator
  for (const ip of info.inputPins) {
    if (ip.node === null) continue;
    const vin = vAt(ip.node);
    if (vin > 0.3) {
      const needed = ip.outVolts + ip.drop;
      return {
        title,
        detail: `${ip.name} gets ${vin.toFixed(1)} V. It needs about ${fmtNeededVolts(needed)} or more.`,
      };
    }
  }

  // 3. Main rail pin gets some voltage (> 0.3 V) directly, but below brown-out
  if (mainV > 0.3) {
    return {
      title,
      detail: `${info.mainPin} gets ${mainV.toFixed(1)} V. It needs at least ${info.spec.minV.toFixed(1)} V.`,
    };
  }

  // 4. Supply reaches an MCU power pin relative to node 0, but MCU GND is not wired to ground
  if (info.gndNode !== 0) {
    const anyAbs =
      (volts[info.mainNode] ?? 0) > 0.3 || info.inputPins.some(ip => ip.node !== null && (volts[ip.node] ?? 0) > 0.3);
    if (anyAbs) {
      return { title, detail: 'GND is not wired to the supply ground.' };
    }
  }

  // 5. Nothing feeds the board's power pins
  const firstIn = info.inputPins[0]?.name;
  if (firstIn && firstIn !== info.mainPin) {
    return { title, detail: `Nothing feeds ${firstIn} or ${info.mainPin}.` };
  }
  return { title, detail: `Nothing feeds ${info.mainPin}.` };
}
