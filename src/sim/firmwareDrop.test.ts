import assert from 'node:assert/strict';
import {
  MAX_SCAN_DEPTH,
  appOnlyGuidanceMessage,
  classifyFirmwareName,
  findFirmwareBuilds,
  formatFirmwareSize,
  shouldSkipScanDir,
} from './firmwareDrop.ts';

// 1. Filename classifier matches only expected ESP32 firmware names
assert.equal(classifyFirmwareName('sketch.ino.merged.bin'), 'merged');
assert.equal(classifyFirmwareName('firmware.factory.bin'), 'merged');
assert.equal(classifyFirmwareName('bootloader.bin'), 'bootloader');
assert.equal(classifyFirmwareName('sketch.ino.bootloader.bin'), 'bootloader');
assert.equal(classifyFirmwareName('partitions.bin'), 'partitions');
assert.equal(classifyFirmwareName('sketch.ino.partitions.bin'), 'partitions');
assert.equal(classifyFirmwareName('boot_app0.bin'), 'boot_app0');
assert.equal(classifyFirmwareName('firmware.bin'), 'app');
assert.equal(classifyFirmwareName('sketch.ino.bin'), 'app');
assert.equal(classifyFirmwareName('secrets.h'), null);
assert.equal(classifyFirmwareName('wifi_creds.cpp'), null);
assert.equal(classifyFirmwareName('random.bin'), null);

// 2. Skip dirs: node_modules, .git, .pio/libdeps, src, and excessive depth
assert.equal(shouldSkipScanDir(['proj', 'node_modules']), true);
assert.equal(shouldSkipScanDir(['proj', '.git']), true);
assert.equal(shouldSkipScanDir(['proj', 'src']), true);
assert.equal(shouldSkipScanDir(['proj', '.pio', 'libdeps']), true);
assert.equal(shouldSkipScanDir(['proj', '.pio', 'build']), false);
assert.equal(shouldSkipScanDir(['a', 'b', 'c', 'd', 'e']), true);
assert.equal(MAX_SCAN_DEPTH, 5);

// 3. Whole PlatformIO project folder with multiple envs + sensitive files + skipped dirs
{
  const paths = [
    'my-radio/src/main.cpp',
    'my-radio/src/secrets.h',
    'my-radio/src/firmware.bin', // inside src -> must be skipped
    'my-radio/.git/config',
    'my-radio/.git/firmware.bin',
    'my-radio/node_modules/pkg/firmware.bin',
    'my-radio/.pio/libdeps/c3/lib/firmware.bin',
    'my-radio/.pio/build/c3/bootloader.bin',
    'my-radio/.pio/build/c3/partitions.bin',
    'my-radio/.pio/build/c3/firmware.bin',
    'my-radio/.pio/build/c3/firmware.elf', // ignored
    'my-radio/.pio/build/s3/bootloader.bin',
    'my-radio/.pio/build/s3/partitions.bin',
    'my-radio/.pio/build/s3/firmware.bin',
    'my-radio/.pio/build/s3/firmware.factory.bin', // merged preferred for s3
    'my-radio/other/deep/firmware.bin', // outside allowed folders -> ignored
  ];
  const builds = findFirmwareBuilds(paths);
  assert.equal(builds.length, 2, `expected 2 envs, got ${JSON.stringify(builds)}`);
  // Merged build sorts first (s3), then 3-file parts build (c3)
  assert.equal(builds[0].envName, 's3');
  assert.equal(builds[0].kind, 'merged');
  assert.deepEqual(builds[0].paths, ['my-radio/.pio/build/s3/firmware.factory.bin']);

  assert.equal(builds[1].envName, 'c3');
  assert.equal(builds[1].kind, 'parts');
  assert.deepEqual(builds[1].paths, [
    'my-radio/.pio/build/c3/bootloader.bin',
    'my-radio/.pio/build/c3/partitions.bin',
    'my-radio/.pio/build/c3/firmware.bin',
  ]);
}

// 4. Dropped single <env>/ build folder directly
{
  const builds = findFirmwareBuilds([
    'esp32c3/bootloader.bin',
    'esp32c3/partitions.bin',
    'esp32c3/firmware.bin',
    'esp32c3/idedata.json',
  ]);
  assert.equal(builds.length, 1);
  assert.equal(builds[0].envName, 'esp32c3');
  assert.equal(builds[0].kind, 'parts');
  assert.equal(builds[0].paths.length, 3);
}

// 5. Arduino IDE Export Compiled Binary folder: build/<board>/ and <sketch>/build/<board>/
{
  const builds = findFirmwareBuilds([
    'blink/blink.ino',
    'blink/secrets.h',
    'blink/build/esp32.esp32.esp32c3/blink.ino.merged.bin',
    'blink/build/esp32.esp32.esp32c3/blink.ino.bin',
    'blink/build/esp32.esp32.esp32c3/blink.ino.bootloader.bin',
    'blink/build/esp32.esp32.esp32c3/blink.ino.partitions.bin',
  ]);
  assert.equal(builds.length, 1);
  assert.equal(builds[0].envName, 'esp32.esp32.esp32c3');
  assert.equal(builds[0].kind, 'merged');
  assert.deepEqual(builds[0].paths, ['blink/build/esp32.esp32.esp32c3/blink.ino.merged.bin']);
}

// 6. Top-level dropped files: 3-file set, custom-named merged .bin, and lone app-only firmware.bin
{
  const set3 = findFirmwareBuilds(['bootloader.bin', 'partitions.bin', 'firmware.bin']);
  assert.equal(set3.length, 1);
  assert.equal(set3[0].kind, 'parts');

  const singleCustom = findFirmwareBuilds(['proof2-c3-js.bin']);
  assert.equal(singleCustom.length, 1);
  assert.equal(singleCustom[0].kind, 'single');

  const appOnly = findFirmwareBuilds(['firmware.bin']);
  assert.equal(appOnly.length, 1);
  assert.equal(appOnly[0].kind, 'app-only');
}

// 7. Thousands of library files listed before the build must not hide it
{
  const libs = Array.from({ length: 3000 }, (_, i) => `proj/.pio/libdeps/c3/Lib/f${i}.h`);
  const build = ['bootloader', 'partitions', 'firmware'].map(n => `proj/.pio/build/c3/${n}.bin`);
  const found = findFirmwareBuilds([...libs, ...build]);
  assert.equal(found.length, 1);
  assert.equal(found[0].displayName, 'c3');
  assert.equal(findFirmwareBuilds(build, { maxEntries: 2 })[0].kind, 'incomplete');
}

// 8. Formatting & guidance helpers
assert.equal(formatFirmwareSize(350_000), '342 KB');
assert.equal(formatFirmwareSize(1_153_434), '1.1 MB');
assert.ok(appOnlyGuidanceMessage('c3').includes('.pio/build/c3'));
assert.ok(appOnlyGuidanceMessage().includes('Sketch > Export Compiled Binary'));
assert.ok(appOnlyGuidanceMessage().includes('.merged.bin'));

console.log('firmwareDrop folder search tests ok');
