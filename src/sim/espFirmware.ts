// Pure ESP32 firmware detection, validation, partition parsing, boot_app0 synthesis, and flash image merging.

export type EspChipId =
  | 'esp32'
  | 'esp32s2'
  | 'esp32c3'
  | 'esp32s3'
  | 'esp32c2'
  | 'esp32c6'
  | 'esp32h2'
  | 'esp32p4'
  | 'esp32c5'
  | 'esp32c61'
  | 'esp32s31'
  | 'esp8266';

export type SupportedEspChip = 'esp32' | 'esp32c3' | 'esp32c5' | 'esp32c6' | 'esp32h2' | 'esp32p4' | 'esp32s3' | 'esp32s31';

export const SUPPORTED_ESP_CHIPS: ReadonlySet<EspChipId> = new Set<SupportedEspChip>([
  'esp32',
  'esp32c3',
  'esp32c5',
  'esp32c6',
  'esp32h2',
  'esp32p4',
  'esp32s3',
  'esp32s31',
]);

export const MAX_ESP_FLASH_BYTES = 16 * 1024 * 1024;
export const PARTITION_TABLE_OFFSET = 0x8000;
export const ESP_IMAGE_MAGIC = 0xe9;
export const ESP_APP_DESC_MAGIC = 0xabcd5432;

export const CHIP_DISPLAY_NAME: Readonly<Record<EspChipId, string>> = {
  esp32: 'ESP32',
  esp32s2: 'ESP32-S2',
  esp32c3: 'ESP32-C3',
  esp32s3: 'ESP32-S3',
  esp32c2: 'ESP32-C2',
  esp32c6: 'ESP32-C6',
  esp32h2: 'ESP32-H2',
  esp32p4: 'ESP32-P4',
  esp32c5: 'ESP32-C5',
  esp32c61: 'ESP32-C61',
  esp32s31: 'ESP32-S31',
  esp8266: 'ESP8266',
};

/** ESP-IDF esp_chip_id_t values stored at bytes 12..13 (LE) of esp_image_header_t. */
export const ESP_HEADER_CHIP_IDS: Readonly<Record<number, EspChipId>> = {
  0x0000: 'esp32',
  0x0002: 'esp32s2',
  0x0005: 'esp32c3',
  0x0009: 'esp32s3',
  0x000c: 'esp32c2',
  0x000d: 'esp32c6',
  0x0010: 'esp32h2',
  0x0012: 'esp32p4',
  0x0014: 'esp32c61',
  0x0017: 'esp32c5',
  0x001c: 'esp32s31',
};

export interface EspBoardChipInfo {
  chip: EspChipId;
  /** Default external PSRAM size in bytes (undefined = keep emulator default; 0 = none). */
  psramBytes?: number;
}

/**
 * Board-id to ESP chip table keyed by Perfwright boards.mjs IDs and our public/shelf.json IDs.
 * IDs with a `pw-` shelf prefix are also resolved by stripping `pw-`.
 */
export const BOARD_ESP_CHIP_TABLE: Readonly<Record<string, EspBoardChipInfo>> = {
  // Perfwright boards.mjs IDs
  'esp32-devkitc': { chip: 'esp32', psramBytes: 4 * 1024 * 1024 },
  'esp32-devkit-v1': { chip: 'esp32', psramBytes: 4 * 1024 * 1024 },
  'esp32-cam': { chip: 'esp32', psramBytes: 4 * 1024 * 1024 },
  'esp32-s2-devkitm-1': { chip: 'esp32s2' },
  'esp32-s3-devkitc-1': { chip: 'esp32s3', psramBytes: 8 * 1024 * 1024 },
  'esp32-s3-devkitm-1': { chip: 'esp32s3', psramBytes: 8 * 1024 * 1024 },
  'esp32-c2-devkitm-1': { chip: 'esp32c2' },
  'esp32-c3-devkitm-1': { chip: 'esp32c3', psramBytes: 0 },
  'esp32-c3-devkitc-02': { chip: 'esp32c3', psramBytes: 0 },
  'esp32-c5-devkitc-1': { chip: 'esp32c5', psramBytes: 8 * 1024 * 1024 },
  'esp32-c6-devkitc-1': { chip: 'esp32c6', psramBytes: 0 },
  'esp32-c6-devkitm-1': { chip: 'esp32c6', psramBytes: 0 },
  'esp32-c61-devkitc-1': { chip: 'esp32c61' },
  'esp32-h2-devkitm-1': { chip: 'esp32h2', psramBytes: 0 },
  'esp32-p4-function-ev': { chip: 'esp32p4', psramBytes: 16 * 1024 * 1024 },
  'seeed-xiao-esp32c3': { chip: 'esp32c3', psramBytes: 0 },
  'seeed-xiao-esp32s3': { chip: 'esp32s3', psramBytes: 8 * 1024 * 1024 },
  'seeed-xiao-esp32c6': { chip: 'esp32c6', psramBytes: 0 },
  'nodemcu-devkit-1.0': { chip: 'esp8266' },
  'nodemcu-devkit-1-0': { chip: 'esp8266' },
  'wemos-d1-mini': { chip: 'esp8266' },

  // Custom & shelf board IDs
  'real-esp32-s3-supermini-hw747': { chip: 'esp32s3', psramBytes: 2 * 1024 * 1024 },
  'ds-esp32-c3-supermini': { chip: 'esp32c3', psramBytes: 0 },
  'af-adafruit-esp32-feathe': { chip: 'esp32', psramBytes: 4 * 1024 * 1024 },
  'af-adafruit-esp32-s3-fea': { chip: 'esp32s3', psramBytes: 8 * 1024 * 1024 },
  'af-adafruit-esp32-s3-rev': { chip: 'esp32s3', psramBytes: 2 * 1024 * 1024 },
  'af-adafruit-esp32-s3-tft': { chip: 'esp32s3', psramBytes: 2 * 1024 * 1024 },
  'af-adafruit-esp32-s2-tft': { chip: 'esp32s2' },
  'af-adafruit-qt-py-esp32': { chip: 'esp32' },
  'fz-huzzah-esp8266': { chip: 'esp8266' },
  'fz-esp8266-module': { chip: 'esp8266' },
  'fz-esp8266-thing-dev': { chip: 'esp8266' },
};

/** Resolve an ESP chip & PSRAM spec from a board/shelf ID (or a list of candidate IDs, e.g. [part.source, matchedId]). */
export function espBoardInfoOf(...ids: Array<string | null | undefined>): EspBoardChipInfo | null {
  for (const raw of ids) {
    if (!raw) continue;
    const key = raw.trim().toLowerCase();
    if (key in BOARD_ESP_CHIP_TABLE) return BOARD_ESP_CHIP_TABLE[key];
    if (key.startsWith('pw-')) {
      const stripped = key.slice(3);
      if (stripped in BOARD_ESP_CHIP_TABLE) return BOARD_ESP_CHIP_TABLE[stripped];
    }
  }
  return null;
}

export function isSupportedEspChip(chip: EspChipId): chip is SupportedEspChip {
  return SUPPORTED_ESP_CHIPS.has(chip);
}

export function unsupportedChipMessage(chip: EspChipId): string {
  const name = CHIP_DISPLAY_NAME[chip] ?? chip.toUpperCase();
  return `${name} firmware cannot run yet. Supported chips: ESP32, ESP32-C3, ESP32-C5, ESP32-C6, ESP32-H2, ESP32-P4, ESP32-S3.`;
}

/** Bootloader flash offset by chip (matches esptool / ESP-IDF). */
export function bootloaderOffsetForChip(chip: EspChipId): number {
  if (chip === 'esp32' || chip === 'esp32s2') return 0x1000;
  if (chip === 'esp32c5' || chip === 'esp32p4') return 0x2000;
  return 0x0;
}

export interface EspImageHeader {
  offset: number;
  segmentCount: number;
  chipId: number;
  chip: EspChipId | null;
  hasAppDesc: boolean;
}

export interface EspPartitionEntry {
  type: number;
  subtype: number;
  offset: number;
  size: number;
  name: string;
}

export interface NamedFirmwareFile {
  name: string;
  bytes: Uint8Array;
}

export interface PreparedEspFirmware {
  chip: SupportedEspChip;
  flashImage: Uint8Array;
  appOffset: number;
  bootloaderOffset: number;
  mergedFromFiles: boolean;
}

function readU16LE(buf: Uint8Array, off: number): number {
  return buf[off] | (buf[off + 1] << 8);
}

function readU32LE(buf: Uint8Array, off: number): number {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

/** Parse an ESP-IDF image header at `offset` in `buf`, or return null if invalid. */
export function parseEspImageHeader(buf: Uint8Array, offset = 0): EspImageHeader | null {
  if (offset < 0 || offset + 24 > buf.length) return null;
  if (buf[offset] !== ESP_IMAGE_MAGIC) return null;
  const segmentCount = buf[offset + 1];
  if (segmentCount === 0 || segmentCount > 16) return null;
  const chipId = readU16LE(buf, offset + 12);
  const chip = ESP_HEADER_CHIP_IDS[chipId] ?? null;
  const hasAppDesc = offset + 0x24 <= buf.length && readU32LE(buf, offset + 0x20) === ESP_APP_DESC_MAGIC;
  return { offset, segmentCount, chipId, chip, hasAppDesc };
}

/** Parse an ESP-IDF binary partition table starting at `offset` (default 0). */
export function parsePartitionTable(buf: Uint8Array, offset = 0): EspPartitionEntry[] {
  const entries: EspPartitionEntry[] = [];
  const limit = Math.min(buf.length, offset + 0xc00);
  for (let pos = offset; pos + 32 <= limit; pos += 32) {
    const m0 = buf[pos];
    const m1 = buf[pos + 1];
    if (m0 === 0xeb && m1 === 0xeb) break; // MD5 checksum block marks end of table
    if (m0 === 0xff && m1 === 0xff) break; // Erased flash marks end of table
    if (m0 !== 0xaa || m1 !== 0x50) break; // Not a valid partition entry
    const type = buf[pos + 2];
    const subtype = buf[pos + 3];
    const partOffset = readU32LE(buf, pos + 4);
    const size = readU32LE(buf, pos + 8);
    let end = pos + 12;
    while (end < pos + 28 && buf[end] !== 0 && buf[end] !== 0xff) end++;
    const name = new TextDecoder().decode(buf.subarray(pos + 12, end));
    entries.push({ type, subtype, offset: partOffset, size, name });
  }
  return entries;
}

/** Pick the bootable app partition offset from a parsed partition table (factory preferred, else ota_0, else first app). */
export function findAppPartition(entries: readonly EspPartitionEntry[]): EspPartitionEntry | null {
  const apps = entries.filter(e => e.type === 0x00 && e.offset > 0 && e.size > 0);
  if (!apps.length) return null;
  return apps.find(e => e.subtype === 0x00) ?? apps.find(e => e.subtype === 0x10) ?? apps[0];
}

export function findOtaDataPartition(entries: readonly EspPartitionEntry[]): EspPartitionEntry | null {
  return entries.find(e => e.type === 0x01 && e.subtype === 0x00 && e.offset > 0 && e.size >= 0x2000) ?? null;
}

/**
 * ESP ROM CRC32 (IEEE 802.3 reflected, `esp_rom_crc32_le(UINT32_MAX, data, len)`).
 */
function espRomCrc32Le(bytes: Uint8Array): number {
  let crc = 0; // ~0xFFFFFFFF
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Generate an 8192-byte Arduino/ESP-IDF boot_app0.bin (otadata partition with sequence 1 on slot 0).
 * Byte-for-byte identical to Arduino-ESP32's `tools/partitions/boot_app0.bin`.
 */
export function generateBootApp0(): Uint8Array {
  const out = new Uint8Array(0x2000);
  out.fill(0xff);
  const seq = new Uint8Array([1, 0, 0, 0]);
  out.set(seq, 0);
  const crc = espRomCrc32Le(seq);
  out[0x1c] = crc & 0xff;
  out[0x1d] = (crc >>> 8) & 0xff;
  out[0x1e] = (crc >>> 16) & 0xff;
  out[0x1f] = (crc >>> 24) & 0xff;
  // Second 4 KiB sector starts with 4 zero bytes in Arduino's boot_app0.bin
  out[0x1000] = 0;
  out[0x1001] = 0;
  out[0x1002] = 0;
  out[0x1003] = 0;
  return out;
}

/** Merge flash segments into a single 0xFF-filled buffer (same output as `esptool merge_bin`). */
export function mergeFlashSegments(segments: ReadonlyArray<{ offset: number; data: Uint8Array }>): Uint8Array {
  let total = 0;
  for (const seg of segments) {
    if (seg.offset < 0 || !Number.isFinite(seg.offset)) {
      throw new Error(`Invalid flash offset: ${seg.offset}.`);
    }
    const end = seg.offset + seg.data.length;
    if (end > MAX_ESP_FLASH_BYTES) {
      throw new Error('This firmware image is larger than 16 MB.');
    }
    if (end > total) total = end;
  }
  const out = new Uint8Array(total);
  out.fill(0xff);
  for (const seg of segments) {
    out.set(seg.data, seg.offset);
  }
  return out;
}

/** Inspect a single binary buffer to determine whether it is a merged flash image, an app-only image, a bootloader, or invalid. */
export function inspectSingleEspBinary(bytes: Uint8Array): {
  kind: 'merged' | 'app-only' | 'bootloader-only' | 'partitions-only' | 'invalid';
  chip: EspChipId | null;
  bootloaderOffset?: number;
  appOffset?: number;
  error?: string;
} {
  if (!bytes || bytes.length === 0) {
    return { kind: 'invalid', chip: null, error: 'This firmware file is empty.' };
  }
  if (bytes.length > MAX_ESP_FLASH_BYTES) {
    return { kind: 'invalid', chip: null, error: 'This firmware file is larger than 16 MB.' };
  }

  // Standalone partition table file (starts with 0xAA 0x50)
  if (bytes.length <= 0x8000 && bytes[0] === 0xaa && bytes[1] === 0x50 && parsePartitionTable(bytes, 0).length > 0) {
    return { kind: 'partitions-only', chip: null };
  }

  // Check for a partition table at 0x8000 -> merged flash image candidate
  if (bytes.length > PARTITION_TABLE_OFFSET + 32) {
    const parts = parsePartitionTable(bytes, PARTITION_TABLE_OFFSET);
    if (parts.length > 0) {
      const appPart = findAppPartition(parts);
      // Find bootloader at 0x0, 0x1000, or 0x2000
      let bootHdr: EspImageHeader | null = null;
      for (const off of [0x0, 0x1000, 0x2000]) {
        const h = parseEspImageHeader(bytes, off);
        if (h && !h.hasAppDesc) {
          bootHdr = h;
          break;
        }
      }
      const appOff = appPart?.offset ?? 0x10000;
      const appHdr = parseEspImageHeader(bytes, appOff);
      const chip = bootHdr?.chip ?? appHdr?.chip ?? null;
      if (bootHdr && appHdr && chip) {
        const expectedBootOff = bootloaderOffsetForChip(chip);
        if (bootHdr.offset !== expectedBootOff) {
          return {
            kind: 'invalid',
            chip,
            error: `This merged image has its bootloader at 0x${bootHdr.offset.toString(16)}, but ${CHIP_DISPLAY_NAME[chip]} expects it at 0x${expectedBootOff.toString(16)}.`,
          };
        }
        return { kind: 'merged', chip, bootloaderOffset: bootHdr.offset, appOffset: appOff };
      }
      if (!bootHdr && appHdr) {
        return {
          kind: 'app-only',
          chip: appHdr.chip,
          error: 'This image is missing its bootloader. Add bootloader.bin from your build folder, or export a merged .bin image.',
        };
      }
      if (bootHdr && !appHdr) {
        return {
          kind: 'invalid',
          chip: bootHdr.chip,
          error: `This image has a partition table (app at 0x${appOff.toString(16)}), but no valid application image was found there.`,
        };
      }
    }
  }

  // Standalone ESP image at offset 0 (app-only or bootloader-only)
  const h0 = parseEspImageHeader(bytes, 0);
  if (h0) {
    if (h0.hasAppDesc || bytes.length > 0x10000) {
      return {
        kind: 'app-only',
        chip: h0.chip,
        error:
          'This is an app-only firmware.bin and cannot boot by itself. Missing: bootloader.bin and partitions.bin (from your PlatformIO or Arduino build folder), or use a merged .bin image.',
      };
    }
    return {
      kind: 'bootloader-only',
      chip: h0.chip,
      error:
        'This file is only a bootloader. Missing: partitions.bin and firmware.bin (from your build folder), or use a merged .bin image.',
    };
  }

  // Check if someone passed an image padded to 0x1000 or 0x2000 with no partition table
  for (const off of [0x1000, 0x2000]) {
    const h = parseEspImageHeader(bytes, off);
    if (h) {
      return {
        kind: 'invalid',
        chip: h.chip,
        error: 'This firmware image is missing its partition table at 0x8000. Export a merged .bin image or add partitions.bin and firmware.bin.',
      };
    }
  }

  return {
    kind: 'invalid',
    chip: null,
    error: 'This is not a valid ESP32 .bin firmware file (missing 0xE9 image header).',
  };
}

type FileRole = 'merged' | 'bootloader' | 'partitions' | 'boot_app0' | 'app' | 'unknown';

function classifyFirmwareFile(file: NamedFirmwareFile): FileRole {
  const base = file.name.trim().toLowerCase().replace(/^.*[/\\]/, '');
  if (base.endsWith('.merged.bin') || base.endsWith('.factory.bin') || base.includes('merged')) return 'merged';
  if (base === 'bootloader.bin' || base.endsWith('.bootloader.bin')) return 'bootloader';
  if (base === 'partitions.bin' || base.endsWith('.partitions.bin')) return 'partitions';
  if (base === 'boot_app0.bin' || base === 'otadata.bin') return 'boot_app0';
  if (base === 'firmware.bin' || base.endsWith('.ino.bin') || base.endsWith('.app.bin')) return 'app';

  // Fallback to inspecting content if filename is generic
  const info = inspectSingleEspBinary(file.bytes);
  if (info.kind === 'merged') return 'merged';
  if (info.kind === 'partitions-only') return 'partitions';
  if (info.kind === 'bootloader-only') return 'bootloader';
  if (info.kind === 'app-only') return 'app';
  if (file.bytes.length === 0x2000 && readU32LE(file.bytes, 0) === 1 && readU32LE(file.bytes, 0x1c) === espRomCrc32Le(new Uint8Array([1, 0, 0, 0]))) {
    return 'boot_app0';
  }
  return 'unknown';
}

function assertChipMatchesBoard(detectedChip: EspChipId | null, targetChip: EspChipId | null): SupportedEspChip {
  if (targetChip && !isSupportedEspChip(targetChip)) {
    throw new Error(unsupportedChipMessage(targetChip));
  }
  if (!detectedChip) {
    throw new Error('Could not detect which ESP32 chip this firmware was compiled for.');
  }
  if (targetChip && detectedChip !== targetChip) {
    throw new Error(
      `This firmware is for the ${CHIP_DISPLAY_NAME[detectedChip]}. Your board has an ${CHIP_DISPLAY_NAME[targetChip]}.`,
    );
  }
  if (!isSupportedEspChip(detectedChip)) {
    throw new Error(unsupportedChipMessage(detectedChip));
  }
  return detectedChip;
}

/**
 * Validate and prepare ESP32 firmware from either a single .bin or a set of build-folder files.
 * Throws plain-English errors for missing files, wrong chip, unsupported chip, corrupt headers, or >16 MB images.
 */
export function prepareEspFirmware(
  input: { bytes?: Uint8Array; name?: string; files?: readonly NamedFirmwareFile[] },
  targetChip: EspChipId | null = null,
): PreparedEspFirmware {
  // Check target board support first when known
  if (targetChip && !isSupportedEspChip(targetChip)) {
    throw new Error(unsupportedChipMessage(targetChip));
  }

  // Case 1: multiple files from a build folder
  if (input.files && input.files.length > 0) {
    if (input.files.length === 1) {
      return prepareEspFirmware({ name: input.files[0].name, bytes: input.files[0].bytes }, targetChip);
    }

    let merged: NamedFirmwareFile | null = null;
    let bootloader: NamedFirmwareFile | null = null;
    let partitions: NamedFirmwareFile | null = null;
    let bootApp0: NamedFirmwareFile | null = null;
    let app: NamedFirmwareFile | null = null;

    for (const f of input.files) {
      if (f.bytes.length > MAX_ESP_FLASH_BYTES) {
        throw new Error(`${f.name} is larger than 16 MB.`);
      }
      const role = classifyFirmwareFile(f);
      if (role === 'merged') merged = f;
      else if (role === 'bootloader') bootloader = f;
      else if (role === 'partitions') partitions = f;
      else if (role === 'boot_app0') bootApp0 = f;
      else if (role === 'app') app = f;
    }

    // If a merged file was provided alongside others, prefer it directly
    if (merged) {
      return prepareEspFirmware({ name: merged.name, bytes: merged.bytes }, targetChip);
    }

    const missing: string[] = [];
    if (!bootloader) missing.push('bootloader.bin');
    if (!partitions) missing.push('partitions.bin');
    if (!app) missing.push('firmware.bin');
    if (missing.length > 0) {
      throw new Error(
        `Incomplete ESP32 build files. Missing: ${missing.join(', ')}. Include bootloader, partitions and firmware .bin files, or use a merged .bin image.`,
      );
    }

    const bootHdr = parseEspImageHeader(bootloader!.bytes, 0);
    if (!bootHdr) {
      throw new Error(`${bootloader!.name} is not a valid ESP32 bootloader image (missing 0xE9 header).`);
    }
    const appHdr = parseEspImageHeader(app!.bytes, 0);
    if (!appHdr) {
      throw new Error(`${app!.name} is not a valid ESP32 application image (missing 0xE9 header).`);
    }
    if (bootHdr.chip && appHdr.chip && bootHdr.chip !== appHdr.chip) {
      throw new Error(
        `${bootloader!.name} is for ${CHIP_DISPLAY_NAME[bootHdr.chip]}, but ${app!.name} is for ${CHIP_DISPLAY_NAME[appHdr.chip]}.`,
      );
    }
    const chip = assertChipMatchesBoard(appHdr.chip ?? bootHdr.chip, targetChip);

    const parts = parsePartitionTable(partitions!.bytes, 0);
    if (parts.length === 0) {
      throw new Error(`${partitions!.name} is not a valid ESP32 partition table (missing 0xAA 0x50 entries).`);
    }
    const appPart = findAppPartition(parts);
    if (!appPart) {
      throw new Error(`${partitions!.name} has no application partition.`);
    }
    if (app!.bytes.length > appPart.size) {
      throw new Error(
        `${app!.name} (${app!.bytes.length} bytes) does not fit in partition "${appPart.name}" (${appPart.size} bytes).`,
      );
    }

    const bootOffset = bootloaderOffsetForChip(chip);
    if (bootOffset + bootloader!.bytes.length > PARTITION_TABLE_OFFSET) {
      throw new Error(`${bootloader!.name} overlaps the partition table at 0x8000.`);
    }

    const segments: Array<{ offset: number; data: Uint8Array }> = [
      { offset: bootOffset, data: bootloader!.bytes },
      { offset: PARTITION_TABLE_OFFSET, data: partitions!.bytes },
    ];

    const otaData = findOtaDataPartition(parts);
    if (otaData) {
      const otaBytes = bootApp0 ? bootApp0.bytes : generateBootApp0();
      if (otaBytes.length > otaData.size) {
        throw new Error(`boot_app0 (${otaBytes.length} bytes) does not fit in otadata partition (${otaData.size} bytes).`);
      }
      segments.push({ offset: otaData.offset, data: otaBytes });
    } else if (bootApp0) {
      segments.push({ offset: 0xe000, data: bootApp0.bytes });
    }

    segments.push({ offset: appPart.offset, data: app!.bytes });
    const flashImage = mergeFlashSegments(segments);
    return {
      chip,
      flashImage,
      appOffset: appPart.offset,
      bootloaderOffset: bootOffset,
      mergedFromFiles: true,
    };
  }

  // Case 2: single file bytes
  const bytes = input.bytes;
  if (!bytes || bytes.length === 0) {
    throw new Error('This firmware file is empty.');
  }
  const info = inspectSingleEspBinary(bytes);
  if (info.kind === 'merged') {
    const chip = assertChipMatchesBoard(info.chip, targetChip);
    return {
      chip,
      flashImage: bytes,
      appOffset: info.appOffset ?? 0x10000,
      bootloaderOffset: info.bootloaderOffset ?? bootloaderOffsetForChip(chip),
      mergedFromFiles: false,
    };
  }
  // If chip mismatch is also evident on an app-only or bootloader-only file, check chip first if wrong chip?
  // Wait: if someone drops an app-only file for the RIGHT chip, say it's app-only and what's missing;
  // if someone drops an app-only file for the WRONG chip, tell them it's for the wrong chip OR app-only.
  if (info.kind === 'app-only' || info.kind === 'bootloader-only') {
    if (info.chip && targetChip && info.chip !== targetChip) {
      throw new Error(
        `This firmware is for the ${CHIP_DISPLAY_NAME[info.chip]}. Your board has an ${CHIP_DISPLAY_NAME[targetChip]}.`,
      );
    }
    throw new Error(
      info.error ??
        'This file cannot boot by itself. Add bootloader.bin and partitions.bin from your build folder, or use a merged .bin image.',
    );
  }
  if (info.kind === 'partitions-only') {
    throw new Error(
      'This file is only a partition table. Missing: bootloader.bin and firmware.bin (from your build folder), or use a merged .bin image.',
    );
  }
  throw new Error(info.error ?? 'This is not a valid ESP32 .bin firmware file.');
}

// Register layout per chip, used by the emulator bridge (espBoard.ts); kept here so the pin check needs no emulator.
export interface ChipRegLayout {
  pinCount: number;
  missingGpios: ReadonlySet<number>;
  validAdc: ReadonlySet<number>;
  /** Base address of GPIO_PIN0_REG (stride 4 bytes; bit 2 = PAD_DRIVER open-drain). */
  gpioPin0Addr: number;
  /** IO_MUX register offset table (classic ESP32) or sequential base address for GPIO0 (stride 4; bit 8=WPU, bit 7=WPD). */
  ioMuxBase: number;
  ioMuxOffsets?: Readonly<Record<number, number>>;
  /** Base address of GPIO_FUNC0_IN_SEL_CFG_REG (stride 4 bytes). */
  funcInBase: number;
  funcInPinMask: number;
  funcInSelBit: number;
  /** [sclSig, sdaSig] per I2C port (0, 1). */
  i2cSignals: ReadonlyArray<readonly [number, number]>;
  /** Base of GPIO_FUNC0_OUT_SEL_CFG_REG (stride 4), output signal mask, and [dout, bclk, ws] per I2S TX port. */
  funcOutBase: number; funcOutMask: number; i2sOutSignals: ReadonlyArray<readonly [number, number, number]>;
  /** USB_SERIAL_JTAG_INT_ENA_REG address (0 if chip has no USB Serial/JTAG). */
  usbJtagIntEnaAddr: number;
  /** Default UART0 [txPin, rxPin] pads for dual UART0 + USB-JTAG console capture. */
  uart0Pins?: readonly [number, number];
}

// Classic ESP32 IO_MUX pin offsets from 0x3FF49000 (ESP32 TRM Table 4-3)
const ESP32_IOMUX_OFFSETS: Readonly<Record<number, number>> = {
  0: 0x44, 1: 0x88, 2: 0x40, 3: 0x84, 4: 0x48, 5: 0x6c, 6: 0x60, 7: 0x64,
  8: 0x68, 9: 0x54, 10: 0x58, 11: 0x5c, 12: 0x34, 13: 0x38, 14: 0x30, 15: 0x3c,
  16: 0x4c, 17: 0x50, 18: 0x70, 19: 0x74, 20: 0x78, 21: 0x7c, 22: 0x80, 23: 0x8c,
  25: 0x24, 26: 0x28, 27: 0x2c, 32: 0x1c, 33: 0x20, 34: 0x14, 35: 0x18, 36: 0x04,
  37: 0x08, 38: 0x0c, 39: 0x10,
};

export const CHIP_REGS: Readonly<Record<SupportedEspChip, ChipRegLayout>> = {
  esp32: {
    pinCount: 40,
    missingGpios: new Set([24, 28, 29, 30, 31]),
    validAdc: new Set([0, 2, 4, 12, 13, 14, 15, 25, 26, 27, 32, 33, 34, 35, 36, 37, 38, 39]),
    gpioPin0Addr: 0x3ff44088,
    ioMuxBase: 0x3ff49000,
    ioMuxOffsets: ESP32_IOMUX_OFFSETS,
    funcInBase: 0x3ff44130,
    funcInPinMask: 0x3f,
    funcInSelBit: 1 << 7,
    i2cSignals: [[29, 30], [95, 96]],
    funcOutBase: 0x3ff44530, funcOutMask: 0x1ff, i2sOutSignals: [[163, 23, 25], [189, 24, 26]],
    usbJtagIntEnaAddr: 0,
  },
  esp32c3: {
    pinCount: 22,
    missingGpios: new Set(),
    validAdc: new Set([0, 1, 2, 3, 4, 5]),
    gpioPin0Addr: 0x60004074,
    ioMuxBase: 0x60009004,
    funcInBase: 0x60004154,
    funcInPinMask: 0x1f,
    funcInSelBit: 1 << 6,
    i2cSignals: [[53, 54]],
    funcOutBase: 0x60004554, funcOutMask: 0xff, i2sOutSignals: [[15, 13, 14]],
    usbJtagIntEnaAddr: 0x60043010,
    uart0Pins: [21, 20],
  },
  esp32s3: {
    pinCount: 49,
    missingGpios: new Set([22, 23, 24, 25]),
    validAdc: new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]),
    gpioPin0Addr: 0x60004074,
    ioMuxBase: 0x60009004,
    funcInBase: 0x60004154,
    funcInPinMask: 0x3f,
    funcInSelBit: 1 << 7,
    i2cSignals: [[89, 90], [91, 92]],
    funcOutBase: 0x60004554, funcOutMask: 0x1ff, i2sOutSignals: [[25, 22, 24], [30, 28, 29]],
    usbJtagIntEnaAddr: 0x60038010,
    uart0Pins: [43, 44],
  },
  esp32c5: {
    pinCount: 29,
    missingGpios: new Set(),
    validAdc: new Set([1, 2, 3, 4, 5, 6]),
    gpioPin0Addr: 0x60091074,
    ioMuxBase: 0x60090004,
    funcInBase: 0x60091154,
    funcInPinMask: 0x3f,
    funcInSelBit: 1 << 6,
    i2cSignals: [[45, 46]],
    funcOutBase: 0x60091ad4, funcOutMask: 0x1ff, i2sOutSignals: [[15, 13, 14]],
    usbJtagIntEnaAddr: 0x6000f010,
    uart0Pins: [11, 10],
  },
  esp32c6: {
    pinCount: 31,
    missingGpios: new Set(),
    validAdc: new Set([0, 1, 2, 3, 4, 5, 6]),
    gpioPin0Addr: 0x60091074,
    ioMuxBase: 0x60090004,
    funcInBase: 0x60091154,
    funcInPinMask: 0x3f,
    funcInSelBit: 1 << 6,
    i2cSignals: [[45, 46]],
    funcOutBase: 0x60091554, funcOutMask: 0xff, i2sOutSignals: [[15, 13, 14]],
    usbJtagIntEnaAddr: 0x6000f010,
    uart0Pins: [16, 17],
  },
  esp32h2: {
    pinCount: 28,
    missingGpios: new Set(),
    validAdc: new Set([1, 2, 3, 4, 5]),
    gpioPin0Addr: 0x60091074,
    ioMuxBase: 0x60090004,
    funcInBase: 0x60091154,
    funcInPinMask: 0x1f,
    funcInSelBit: 1 << 6,
    i2cSignals: [[45, 46], [47, 48]],
    funcOutBase: 0x60091554, funcOutMask: 0xff, i2sOutSignals: [[15, 13, 14]],
    usbJtagIntEnaAddr: 0x6000f010,
    uart0Pins: [24, 23],
  },
  esp32p4: {
    pinCount: 55,
    missingGpios: new Set(),
    validAdc: new Set([16, 17, 18, 19, 20, 21, 22, 23, 49, 50, 51, 52, 53, 54]),
    gpioPin0Addr: 0x500e0074,
    ioMuxBase: 0x500e1004,
    funcInBase: 0x500e0154,
    funcInPinMask: 0x3f,
    funcInSelBit: 1 << 7,
    i2cSignals: [[70, 71], [72, 73]],
    funcOutBase: 0x500e0558, funcOutMask: 0x1ff, i2sOutSignals: [[28, 25, 27], [34, 31, 33], [40, 37, 39]],
    usbJtagIntEnaAddr: 0x500d2010,
    uart0Pins: [37, 38],
  },
  esp32s31: {
    pinCount: 62,
    missingGpios: new Set([29, 41]),
    validAdc: new Set([42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57]),
    gpioPin0Addr: 0,
    ioMuxBase: 0,
    funcInBase: 0,
    funcInPinMask: 0x3f,
    funcInSelBit: 1 << 7,
    i2cSignals: [],
    funcOutBase: 0, funcOutMask: 0x1ff, i2sOutSignals: [],
    usbJtagIntEnaAddr: 0,
  },
};

export const isValidEspGpio = (chip: string | null | undefined, n: number) => {
  const r = chip ? CHIP_REGS[chip as SupportedEspChip] : undefined;
  return Boolean(r && Number.isInteger(n) && n >= 0 && n < r.pinCount && !r.missingGpios.has(n));
};
