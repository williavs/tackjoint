// Beacon Run - original arcade maze game for the Pocket Arcade handheld
// Hardware: ESP32-S3 SuperMini, 1.8 in ST7735 128x160 SPI display, MAX98357A I2S amp,
//           resistor-ladder D-pad on GPIO1, A (GPIO4), B (GPIO8), status LED (GPIO13).
// Rules:
//   Collect all glowing beacons on the grid to clear each level (3 levels, looping faster).
//   Every beacon collected turns into a bevelled wall block behind you as you step off it.
//   Red watch drones chase you and are blocked by fixed and player-built walls.
//   After 4 s idle on the title screen, Attract Mode plays itself; A starts a game, any other button returns.
// Controls:
//   D-pad : 4-way move  |  A : start / retry / Phase (1 charge)  |  B : Blast walls (1 charge)

#include <Adafruit_GFX.h>
#include <ESP_I2S.h>
#include <SPI.h>

static const int PIN_SCK = 12, PIN_MOSI = 11, PIN_CS = 10, PIN_DC = 9;
static const int PIN_BCLK = 5, PIN_LRC = 6, PIN_DIN = 7;
static const int PIN_PAD = 1, PIN_A = 4, PIN_B = 8, PIN_LED = 13;

// ---------- screen: raw ST7735 over SPI with fast block blitting ----------
class Screen : public Adafruit_GFX {
 public:
  Screen() : Adafruit_GFX(128, 160) {}
  void begin() {
    pinMode(PIN_CS, OUTPUT); pinMode(PIN_DC, OUTPUT); digitalWrite(PIN_CS, HIGH);
    SPI.begin(PIN_SCK, -1, PIN_MOSI, PIN_CS);
    SPI.beginTransaction(SPISettings(27000000, MSBFIRST, SPI_MODE0));
    cmd(0x01); delay(120); cmd(0x11); delay(120);
    cmd(0x3A); data8(0x05); cmd(0x36); data8(0x00); cmd(0x29);
  }
  void drawPixel(int16_t x, int16_t y, uint16_t c) override { fillRect(x, y, 1, 1, c); }
  void fillRect(int16_t x, int16_t y, int16_t w, int16_t h, uint16_t c) override {
    if (x < 0) { w += x; x = 0; } if (y < 0) { h += y; y = 0; }
    if (x + w > 128) w = 128 - x; if (y + h > 160) h = 160 - y;
    if (w <= 0 || h <= 0) return;
    window(x, y, w, h);
    static uint8_t line[256];
    for (int i = 0; i < w; i++) { line[2 * i] = c >> 8; line[2 * i + 1] = c & 255; }
    digitalWrite(PIN_DC, HIGH); digitalWrite(PIN_CS, LOW);
    for (int r = 0; r < h; r++) SPI.writeBytes(line, w * 2);
    digitalWrite(PIN_CS, HIGH);
  }
  void blit(int x, int y, int w, int h, const uint8_t *rgb565be) {
    window(x, y, w, h);
    digitalWrite(PIN_DC, HIGH); digitalWrite(PIN_CS, LOW);
    SPI.writeBytes(rgb565be, (uint32_t)(w * h * 2));
    digitalWrite(PIN_CS, HIGH);
  }
 private:
  void cmd(uint8_t c) { digitalWrite(PIN_DC, LOW); digitalWrite(PIN_CS, LOW); SPI.write(c); digitalWrite(PIN_CS, HIGH); }
  void data8(uint8_t d) { digitalWrite(PIN_DC, HIGH); digitalWrite(PIN_CS, LOW); SPI.write(d); digitalWrite(PIN_CS, HIGH); }
  void data16x2(uint16_t a, uint16_t b) {
    uint8_t p[4] = {uint8_t(a >> 8), uint8_t(a), uint8_t(b >> 8), uint8_t(b)};
    digitalWrite(PIN_DC, HIGH); digitalWrite(PIN_CS, LOW); SPI.writeBytes(p, 4); digitalWrite(PIN_CS, HIGH);
  }
  void window(int x, int y, int w, int h) { cmd(0x2A); data16x2(x, x + w - 1); cmd(0x2B); data16x2(y, y + h - 1); cmd(0x2C); }
};
static Screen tft;

// ---------- sound: tiny square/noise synth in its own FreeRTOS task ----------
struct Note { uint16_t f0, f1, ms; uint8_t noise, vol; };
static I2SClass i2s;
static Note queued[8];
static volatile uint8_t queuedLen = 0;
static volatile uint32_t queuedId = 0;
static portMUX_TYPE soundLock = portMUX_INITIALIZER_UNLOCKED;

static void play(const Note *notes, uint8_t n) {
  portENTER_CRITICAL(&soundLock);
  for (uint8_t i = 0; i < n && i < 8; i++) queued[i] = notes[i];
  queuedLen = n; queuedId++;
  portEXIT_CRITICAL(&soundLock);
}

static void soundTask(void *) {
  static int16_t buf[128 * 2];
  Note seq[8];
  uint8_t len = 0, at = 0;
  uint32_t seen = 0, sample = 0, noise = 0x1234567;
  float phase = 0;
  for (;;) {
    if (queuedId != seen) {
      portENTER_CRITICAL(&soundLock);
      seen = queuedId; len = queuedLen; at = 0; sample = 0;
      for (uint8_t i = 0; i < len; i++) seq[i] = queued[i];
      portEXIT_CRITICAL(&soundLock);
    }
    for (int i = 0; i < 128; i++) {
      int16_t s = 0;
      if (at < len) {
        const Note &n = seq[at];
        uint32_t total = n.ms * 16;
        float t = float(sample) / total, f = n.f0 + (float(n.f1) - n.f0) * t;
        int16_t amp = int16_t(n.vol * 34 * (t < 0.7f ? 1.0f : (1.0f - t) / 0.3f));
        if (n.noise) { noise ^= noise << 13; noise ^= noise >> 17; noise ^= noise << 5; s = (noise & 1) ? amp : -amp; }
        else if (f > 0) { phase += f / 16000.0f; if (phase >= 1.0f) phase -= 1.0f; s = phase < 0.5f ? amp : -amp; }
        if (++sample >= total) { sample = 0; at++; }
      }
      buf[2 * i] = buf[2 * i + 1] = s;
    }
    i2s.write((const uint8_t *)buf, sizeof(buf));
  }
}

static const Note SND_START[] = {{523, 523, 75, 0, 125}, {659, 659, 75, 0, 125}, {784, 784, 75, 0, 125}, {1047, 1047, 150, 0, 130}};
static const Note SND_CLEAR[] = {{523, 523, 95, 0, 125}, {659, 659, 95, 0, 125}, {1047, 1047, 210, 0, 135}};
static const Note SND_THUD[]  = {{135, 62, 85, 0, 110}};
static const Note SND_HURT[]  = {{440, 140, 220, 0, 130}};
static const Note SND_PHASE[] = {{880, 260, 190, 0, 110}};
static const Note SND_BLAST[] = {{0, 0, 180, 1, 125}};
static const Note SND_STEP[]  = {{210, 210, 14, 0, 38}};
static const Note SND_OVER[]  = {{392, 392, 160, 0, 125}, {330, 330, 160, 0, 125}, {262, 262, 160, 0, 125}, {196, 145, 340, 0, 130}};

static void playPickup(int streak) {
  uint16_t f0 = (uint16_t)(520 + (streak > 10 ? 10 : streak) * 70), f1 = (uint16_t)(f0 + f0 / 3);
  Note seq[2] = {{f0, f1, 70, 0, 120}, {f1, f1, 45, 0, 95}};
  play(seq, 2);
}

// ---------- palettes, 8x8 sprites and 4x6 HUD glyphs ----------
static const int W = 16, H = 18, CELL = 8, TOP = 16;
static const uint16_t C_HUD_BG = 0x0864, C_HUD_LN = 0x3A34, C_WHITE = 0xFFFF, C_GOLD = 0xFFE0;
static const uint16_t C_CYAN = 0x07FF, C_CYAN_DK = 0x0412, C_RED = 0xF800, C_HEART = 0xF8A8;
static const uint16_t C_DIM = 0x318A, C_ORANGE = 0xFC60, C_DARK = 0x0822, C_BG = 0x0843;
static const uint16_t C_DRONE = 0xF9C2, C_DRONE_HI = 0xFC84, C_DRONE_DK = 0x7841;

struct Palette {
  uint16_t flrA, flrB, flrDot, fixMid, fixHi, fixLo, fixIn, bldMid, bldHi, bldLo, bldCore;
};
static const Palette LEVEL_PAL[3] = {
  {0x10A5, 0x1907, 0x298B, 0x3A34, 0x74BD, 0x18E8, 0x2970, 0xC420, 0xFFE6, 0x61C0, 0x07FF}, // L1 Deep Vault
  {0x0945, 0x11A7, 0x224A, 0x82A4, 0xCC89, 0x4121, 0x61C2, 0x899B, 0xE4DF, 0x406D, 0x07FF}, // L2 Jade Matrix
  {0x2085, 0x28E7, 0x396B, 0x69AA, 0xB596, 0x30C5, 0x4908, 0x0554, 0x67FF, 0x026A, 0xFFE0}, // L3 Crimson Grid
};

// 8x8 sprites ('.' transparent, '1'..'4' colour index), 2 animation frames each
// Explorer carrying a pulsing lantern (mirrored when facing left)
static const char SPR_PLAYER[2][8][9] = {
  {".1111...", ".1114...", ".2112.4.", ".211123.", ".2112.4.", ".2222...", ".2..2...", ".2..2..."},
  {".1111...", ".1114...", ".2112.3.", ".2111333", ".2112.3.", ".2222...", "..22....", "..2.2..."},
};
// Watch drone: round orange-red body with dark rim, blinking top antenna, large centred eye
static const char SPR_HUNTER[2][8][9] = {
  {"....3...", "..3333..", ".324423.", "31444413", "31444413", "31144113", ".311113.", "..3333.."},
  {"....4...", "..3223..", ".314413.", "31444413", "31444413", "31144113", ".311113.", "..3333.."},
};
static const char SPR_BEACON[2][8][9] = {
  {"...11...", "..1221..", ".123321.", "12333321", "12333321", ".123321.", "..1221..", "...11..."},
  {"........", "..1111..", ".123321.", ".133331.", ".133331.", ".123321.", "..1111..", "........"},
};

// 4x6 HUD font: 0-9, L(10), D(11), E(12), M(13), O(14); plus heart (7x6) & diamond (6x6) icons
static const uint8_t FONT4X6[15][6] = {
  {0x6,0x9,0x9,0x9,0x9,0x6}, {0x2,0x6,0x2,0x2,0x2,0x7}, {0x6,0x9,0x1,0x6,0x8,0xF},
  {0xE,0x1,0x6,0x1,0x9,0x6}, {0x9,0x9,0xF,0x1,0x1,0x1}, {0xF,0x8,0xE,0x1,0x9,0x6},
  {0x6,0x8,0xE,0x9,0x9,0x6}, {0xF,0x1,0x2,0x4,0x4,0x4}, {0x6,0x9,0x6,0x9,0x9,0x6},
  {0x6,0x9,0x7,0x1,0x1,0x6}, {0x8,0x8,0x8,0x8,0x8,0xF}, {0xE,0x9,0x9,0x9,0x9,0xE},
  {0xF,0x8,0xE,0x8,0x8,0xF}, {0x9,0xF,0xF,0x9,0x9,0x9}, {0x6,0x9,0x9,0x9,0x9,0x6},
};
static const uint8_t ICO_HEART[6]   = {0x22,0x77,0x7F,0x3E,0x1C,0x08};
static const uint8_t ICO_DIAMOND[6] = {0x0C,0x1E,0x3F,0x3F,0x1E,0x0C};

// ---------- three level layouts: # wall, * beacon, P player, H hunter ----------
static const char LEVEL_MAPS[3][H][W + 1] = {
  { // Level 1: 2 hunters, 6 beacons
    "##............##", "#..H........H..#", "....##....##....", "....#......#....",
    ".*............*.", "................", "..##..####..##..", "..#..........#..",
    "......*..*......", "................", "..#..........#..", "..##..####..##..",
    "................", ".....P..*.......", "..#..........#..", "..##........##..",
    "#........*.....#", "##............##",
  },
  { // Level 2: 3 hunters, 8 beacons
    "###..........###", "#H.....##.....H#", "#..*........*..#", "....###..###....",
    "....#......#....", "......*..*......", "##............##", "....##.##.##....",
    ".......H........", "..*..........*..", "....##.##.##....", "##............##",
    "................", "....#..*...#....", "....###..###....", "#......P....*..#",
    "#..............#", "###..........###",
  },
  { // Level 3: 4 hunters, 10 beacons
    "##....####....##", "#H.*........*.H#", "....##....##....", "..#..........#..",
    "..#.*......*.#..", ".....##..##.....", ".....#....#.....", ".*....*..*....*.",
    ".....#....#.....", ".....##..##.....", "#H............H#", "..#..........#..",
    "..#..........#..", "....##....##....", "#..*........*..#", "#......P.......#",
    "#..............#", "##....####....##",
  },
};

// ---------- game state ----------
enum Mode : uint8_t { TITLE, ATTRACT, PLAY, CLEAR, OVER };
enum Tile : uint8_t { T_FLOOR = 0, T_FIXED = 1, T_BUILT = 2 };
struct Hunter { int8_t x, y, lx, ly; };

static Mode mode = TITLE;
static uint8_t grid[H][W], beacon[H][W];
static uint16_t dirtyRow[H];
static Hunter hunters[4];
static int hunterCount = 0, px = 5, py = 13, facing = 4, pendX = -1, pendY = -1;
static int level = 0, wave = 0, score = 0, bestScore = 0, lives = 3, charges = 2, beaconsLeft = 0, streak = 0;
static int phaseLeft = 0, hurtLeft = 0, moveWait = 0, clearLeft = 0, thudCd = 0;
static int ticks = 0, modeTicks = 0, lastDir = 0;
static uint32_t titleStartMs = 0, attractStartMs = 0, lastSayMs = 0;
static bool lastA = false, lastB = false;
static uint8_t lastLed = 255;
static int hudScore = -1, hudLevel = -1, hudLives = -1, hudBeacons = -1, hudCharges = -1, hudDemo = -1;

static void sayEvent(const char *msg, uint32_t minGapMs = 500) {
  uint32_t now = millis();
  if (minGapMs && lastSayMs && (now - lastSayMs) < minGapMs) return;
  lastSayMs = now;
  Serial.println(msg);
}

// ---------- tile & HUD rendering ----------
static inline void putPx(uint8_t *buf, int stride, int x, int y, uint16_t c) {
  int i = (y * stride + x) * 2; buf[i] = c >> 8; buf[i + 1] = c & 255;
}
static void fillBuf(uint8_t *buf, int w, int h, uint16_t c) {
  uint8_t hi = c >> 8, lo = c & 255;
  for (int i = 0; i < w * h; i++) { buf[2 * i] = hi; buf[2 * i + 1] = lo; }
}
static void markDirty(int x, int y) {
  if (x >= 0 && x < W && y >= 0 && y < H) dirtyRow[y] |= (uint16_t)(1u << x);
}
static void overlaySprite(uint8_t *buf, int ox, int stride, const char spr[8][9], const uint16_t *cols, bool flipX = false) {
  for (int y = 0; y < CELL; y++)
    for (int x = 0; x < CELL; x++) {
      int sx = flipX ? (CELL - 1 - x) : x;
      if (spr[y][sx] >= '1' && spr[y][sx] <= '4')
        putPx(buf, stride, ox + x, y, cols[spr[y][sx] - '0']);
    }
}
static void overlayHunter(uint8_t *buf, int ox, int stride, int frame, int dx, int dy) {
  const uint16_t cols[5] = {0, C_DRONE, C_DRONE_HI, C_DRONE_DK, C_WHITE};
  overlaySprite(buf, ox, stride, SPR_HUNTER[frame], cols);
  int lx = 0, ly = 0;
  if (abs(dx) >= abs(dy) && dx != 0) lx = dx > 0 ? 1 : -1;
  else if (dy != 0) ly = dy > 0 ? 1 : -1;
  for (int py_ = 3 + ly; py_ <= 4 + ly; py_++)
    for (int px_ = 3 + lx; px_ <= 4 + lx; px_++)
      putPx(buf, stride, ox + px_, py_, C_DARK);
  if (frame) putPx(buf, stride, ox + 3 + lx, 3 + ly, C_GOLD);
}

static void renderTile(int gx, int gy, uint8_t *buf, int ox, int stride, bool flashWalls) {
  const Palette &pal = LEVEL_PAL[level % 3];
  uint8_t t = grid[gy][gx];
  if (t == T_FLOOR) {
    uint16_t base = ((gx + gy) & 1) ? pal.flrA : pal.flrB;
    for (int y = 0; y < CELL; y++)
      for (int x = 0; x < CELL; x++)
        putPx(buf, stride, ox + x, y, (x == 0 && y == 0) ? pal.flrDot : base);
  } else {
    bool built = (t == T_BUILT);
    uint16_t hi = flashWalls ? C_WHITE : (built ? pal.bldHi : pal.fixHi);
    uint16_t lo = built ? pal.bldLo : pal.fixLo, mid = flashWalls ? C_GOLD : (built ? pal.bldMid : pal.fixMid);
    uint16_t inC = built ? pal.bldMid : pal.fixIn;
    for (int y = 0; y < CELL; y++)
      for (int x = 0; x < CELL; x++) {
        uint16_t c = ((y == 0 && x < 7) || (x == 0 && y < 7)) ? hi
                   : ((y == 7 && x > 0) || (x == 7 && y > 0)) ? lo : mid;
        if (x >= 2 && x <= 5 && y >= 2 && y <= 5) {
          c = (built && x >= 3 && x <= 4 && y >= 3 && y <= 4) ? pal.bldCore
            : (!built && (x == 2 || x == 5) && (y == 2 || y == 5)) ? ((x == 2 && y == 2) ? hi : lo) : inC;
        }
        putPx(buf, stride, ox + x, y, c);
      }
  }
  if (gx == pendX && gy == pendY) {
    putPx(buf, stride, ox, 0, pal.bldHi); putPx(buf, stride, ox + 7, 0, pal.bldHi);
    putPx(buf, stride, ox, 7, pal.bldHi); putPx(buf, stride, ox + 7, 7, pal.bldHi);
  }
  if (beacon[gy][gx]) {
    int f = (ticks / 8) & 1;
    const uint16_t cols[5] = {0, f ? (uint16_t)0x05E6 : (uint16_t)0x0458, f ? C_GOLD : C_CYAN, C_WHITE, 0};
    overlaySprite(buf, ox, stride, SPR_BEACON[f], cols);
  }
  for (int i = 0; i < hunterCount; i++) {
    if (hunters[i].x == gx && hunters[i].y == gy) {
      overlayHunter(buf, ox, stride, ((ticks / 7) + i) & 1, px - hunters[i].x, py - hunters[i].y);
      break;
    }
  }
  if (gx == px && gy == py) {
    int f = (ticks / 6) & 1;
    bool ph = phaseLeft > 0, hf = hurtLeft > 0 && ((ticks / 3) & 1);
    uint16_t body = hf ? C_WHITE : (ph ? ((ticks & 2) ? C_CYAN : C_WHITE) : C_GOLD);
    const uint16_t cols[5] = {0, body, hf ? C_RED : (ph ? C_CYAN_DK : C_ORANGE), f ? C_WHITE : C_CYAN, C_DARK};
    overlaySprite(buf, ox, stride, SPR_PLAYER[f], cols, facing == 3);
  }
}

static void drawFullPlayfield(bool flashWalls = false) {
  static uint8_t rowBuf[128 * CELL * 2];
  for (int y = 0; y < H; y++) {
    for (int x = 0; x < W; x++) renderTile(x, y, rowBuf, x * CELL, 128, flashWalls);
    tft.blit(0, TOP + y * CELL, 128, CELL, rowBuf);
    dirtyRow[y] = 0;
  }
}

static void flushDirtyTiles() {
  static uint8_t tileBuf[CELL * CELL * 2];
  for (int y = 0; y < H; y++) {
    uint16_t mask = dirtyRow[y];
    if (!mask) continue;
    dirtyRow[y] = 0;
    for (int x = 0; x < W; x++)
      if (mask & (1u << x)) { renderTile(x, y, tileBuf, 0, CELL, false); tft.blit(x * CELL, TOP + y * CELL, CELL, CELL, tileBuf); }
  }
}

static void drawBits(uint8_t *buf, int stride, int ox, int oy, const uint8_t *rows, int w, int h, uint16_t c) {
  for (int y = 0; y < h; y++)
    for (int x = 0; x < w; x++)
      if (rows[y] & (1u << (w - 1 - x))) putPx(buf, stride, ox + x, oy + y, c);
}

static void drawHudBarFull() {
  tft.fillRect(0, 0, 128, TOP - 2, C_HUD_BG);
  tft.fillRect(0, TOP - 2, 128, 1, C_HUD_LN);
  tft.fillRect(0, TOP - 1, 128, 1, 0x0000);
  hudScore = hudLevel = hudLives = hudBeacons = hudCharges = hudDemo = -1;
}

static void updateHud() {
  static uint8_t hb[30 * 8 * 2];
  int isDemo = (mode == ATTRACT) ? 1 : 0;
  if (score != hudScore || isDemo != hudDemo) {
    hudScore = score; hudDemo = isDemo;
    fillBuf(hb, 28, 8, C_HUD_BG);
    if (isDemo) for (int i = 0; i < 4; i++) drawBits(hb, 28, 2 + i * 6, 1, FONT4X6[11 + i], 4, 6, C_CYAN);
    else { int v = min(score, 99999); for (int i = 4; i >= 0; i--, v /= 10) drawBits(hb, 28, 1 + i * 5, 1, FONT4X6[v % 10], 4, 6, C_WHITE); }
    tft.blit(2, 3, 28, 8, hb);
  }
  int dispLvl = wave * 3 + level + 1;
  if (dispLvl != hudLevel) {
    hudLevel = dispLvl; fillBuf(hb, 12, 8, C_HUD_BG);
    drawBits(hb, 12, 1, 1, FONT4X6[10], 4, 6, C_GOLD); drawBits(hb, 12, 6, 1, FONT4X6[dispLvl % 10], 4, 6, C_GOLD);
    tft.blit(33, 3, 12, 8, hb);
  }
  if (lives != hudLives) {
    hudLives = lives; fillBuf(hb, 24, 8, C_HUD_BG);
    for (int i = 0; i < 3; i++) {
      drawBits(hb, 24, i * 8, 1, ICO_HEART, 7, 6, (i < lives) ? C_HEART : C_DIM);
      if (i < lives) putPx(hb, 24, i * 8 + 1, 2, C_WHITE);
    }
    tft.blit(49, 3, 24, 8, hb);
  }
  if (beaconsLeft != hudBeacons) {
    hudBeacons = beaconsLeft; fillBuf(hb, 22, 8, C_HUD_BG);
    drawBits(hb, 22, 0, 1, ICO_DIAMOND, 6, 6, C_CYAN);
    putPx(hb, 22, 2, 3, C_WHITE); putPx(hb, 22, 3, 3, C_WHITE);
    drawBits(hb, 22, 9, 1, FONT4X6[(beaconsLeft / 10) % 10], 4, 6, C_CYAN);
    drawBits(hb, 22, 15, 1, FONT4X6[beaconsLeft % 10], 4, 6, C_CYAN);
    tft.blit(77, 3, 22, 8, hb);
  }
  if (charges != hudCharges) {
    hudCharges = charges; fillBuf(hb, 20, 8, C_HUD_BG);
    for (int i = 0; i < 3; i++)
      for (int y = 1; y < 7; y++)
        for (int x = 0; x < 4; x++) putPx(hb, 20, 1 + i * 6 + x, y, (i < charges) ? C_CYAN : C_DIM);
    tft.blit(105, 3, 20, 8, hb);
  }
}

// ---------- input, LED & level helpers ----------
static int readPad() {
  int mv = analogReadMilliVolts(PIN_PAD);
  return mv < 300 ? 4 : mv < 820 ? 1 : mv < 1350 ? 2 : mv < 2300 ? 3 : 0;
}
static void setLed(uint8_t duty) { if (duty != lastLed) { lastLed = duty; ledcWrite(PIN_LED, duty); } }
static void updateLed() {
  if (mode == TITLE || mode == ATTRACT) {
    int p = modeTicks % 120, tri = (p < 60) ? p : (120 - p);
    setLed((uint8_t)(12 + (tri * 138) / 60));
  } else if (mode == PLAY) {
    bool danger = false;
    for (int i = 0; i < hunterCount; i++)
      if (abs(hunters[i].x - px) + abs(hunters[i].y - py) <= 2) { danger = true; break; }
    setLed(danger ? (((ticks / 4) & 1) ? 255 : 0) : 255);
  } else if (mode == CLEAR) setLed(((ticks / 4) & 1) ? 255 : 30);
  else setLed(((ticks / 18) & 1) ? 50 : 0);
}
static bool isFree(int x, int y) { return x >= 0 && y >= 0 && x < W && y < H && grid[y][x] == T_FLOOR; }
static bool hasHunterAt(int x, int y, int skip = -1) {
  for (int i = 0; i < hunterCount; i++) if (i != skip && hunters[i].x == x && hunters[i].y == y) return true;
  return false;
}

static void loadLevel(int idx) {
  level = idx % 3;
  memset(grid, 0, sizeof(grid)); memset(beacon, 0, sizeof(beacon)); memset(dirtyRow, 0, sizeof(dirtyRow));
  hunterCount = beaconsLeft = phaseLeft = hurtLeft = moveWait = thudCd = 0; pendX = pendY = -1;
  for (int y = 0; y < H; y++)
    for (int x = 0; x < W; x++) {
      char ch = LEVEL_MAPS[level][y][x];
      if (ch == '#') grid[y][x] = T_FIXED;
      else if (ch == '*') { beacon[y][x] = 1; beaconsLeft++; }
      else if (ch == 'P') { px = x; py = y; }
      else if (ch == 'H' && hunterCount < 4) hunters[hunterCount++] = {(int8_t)x, (int8_t)y, (int8_t)x, (int8_t)y};
    }
  drawHudBarFull(); drawFullPlayfield(false); updateHud();
}

// ---------- screens: title, level clear, game over ----------
static void drawTitleSpr(int sx, int sy, const char spr[8][9], const uint16_t *cols) {
  static uint8_t buf[8 * 8 * 2];
  fillBuf(buf, 8, 8, C_BG); overlaySprite(buf, 0, 8, spr, cols); tft.blit(sx, sy, 8, 8, buf);
}

static void showTitle(bool playTune) {
  mode = TITLE; modeTicks = 0; titleStartMs = millis();
  tft.fillScreen(C_BG); tft.drawRect(3, 3, 122, 154, 0x2169);
  uint32_t s = 2026;
  for (int i = 0; i < 36; i++) {
    s ^= s << 13; s ^= s >> 17; s ^= s << 5;
    tft.fillRect(6 + (s % 116), 6 + ((s >> 8) % 148), 2, 2, (i % 3) ? 0x218A : C_CYAN_DK);
  }
  tft.setTextColor(C_CYAN); tft.setTextSize(3); tft.setCursor(10, 20); tft.print("BEACON");
  tft.setTextColor(C_GOLD); tft.setCursor(37, 48); tft.print("RUN");
  const uint16_t pCol[5] = {0, C_GOLD, C_ORANGE, C_CYAN, C_DARK}, bCol[5] = {0, 0x0458, C_CYAN, C_WHITE, 0};
  drawTitleSpr(28, 79, SPR_PLAYER[0], pCol); drawTitleSpr(50, 79, SPR_BEACON[0], bCol);
  tft.fillRect(72, 79, 8, 8, LEVEL_PAL[0].bldMid);
  tft.drawFastHLine(72, 79, 7, LEVEL_PAL[0].bldHi); tft.drawFastVLine(72, 79, 7, LEVEL_PAL[0].bldHi);
  tft.fillRect(75, 82, 2, 2, C_CYAN);
  static uint8_t hBuf[8 * 8 * 2];
  fillBuf(hBuf, 8, 8, C_BG); overlayHunter(hBuf, 0, 8, 0, -1, 0); tft.blit(94, 79, 8, 8, hBuf);
  tft.setTextSize(1); tft.setTextColor(C_WHITE);
  tft.setCursor(10, 99); tft.print("grab beacons, they");
  tft.setCursor(10, 110); tft.print("become your walls");
  tft.setTextColor(C_ORANGE); tft.setCursor(38, 134); tft.print("PRESS  A");
  if (playTune) play(SND_START, 4);
  sayEvent("Beacon Run ready. Press A.", 0);
}

static void startGame(bool attract) {
  mode = attract ? ATTRACT : PLAY; modeTicks = wave = score = streak = 0; lives = 3; charges = 2; facing = 4;
  if (attract) attractStartMs = millis();
  loadLevel(0);
  if (!attract) play(SND_START, 4);
  sayEvent(attract ? "Demo" : "Level 1", 0);
}

static void showGameOver() {
  mode = OVER; modeTicks = 0; if (score > bestScore) bestScore = score;
  play(SND_OVER, 4);
  tft.fillScreen(C_BG);
  tft.drawRect(6, 12, 116, 136, C_RED); tft.drawRect(8, 14, 112, 132, 0x6000);
  tft.setTextColor(C_RED); tft.setTextSize(2); tft.setCursor(11, 28); tft.print("GAME OVER");
  tft.setTextSize(1);
  tft.setTextColor(C_GOLD);   tft.setCursor(26, 62); tft.print("SCORE  "); tft.setTextColor(C_WHITE); tft.print(score);
  tft.setTextColor(C_CYAN);   tft.setCursor(26, 78); tft.print("LEVEL  "); tft.setTextColor(C_WHITE); tft.print(wave * 3 + level + 1);
  tft.setTextColor(C_ORANGE); tft.setCursor(26, 94); tft.print("BEST   "); tft.setTextColor(C_WHITE); tft.print(bestScore);
  tft.setTextColor(C_GOLD);   tft.setCursor(38, 124); tft.print("PRESS  A");
  char msg[32]; snprintf(msg, sizeof(msg), "Game over. Score %d", score);
  sayEvent(msg, 0);
}

static void startLevelClear() {
  if (mode == ATTRACT) { loadLevel((level + 1) % 3); return; }
  int dispLvl = wave * 3 + level + 1, bonus = 100 * dispLvl;
  score += bonus; updateHud();
  mode = CLEAR; modeTicks = 0; clearLeft = 34;
  play(SND_CLEAR, 3); drawFullPlayfield(true);
  tft.fillRect(12, 68, 104, 34, C_HUD_BG); tft.drawRect(12, 68, 104, 34, C_GOLD);
  tft.setTextSize(1);
  tft.setTextColor(C_GOLD); tft.setCursor(24, 76); tft.print("LEVEL "); tft.print(dispLvl); tft.print(" CLEAR!");
  tft.setTextColor(C_CYAN); tft.setCursor(30, 89); tft.print("BONUS +"); tft.print(bonus);
  char msg[40]; snprintf(msg, sizeof(msg), "Level %d clear, bonus %d", dispLvl, bonus);
  sayEvent(msg, 0);
}

// ---------- AI, hunter chase & main game tick ----------
static const int8_t DX[5] = {0, 0, 0, -1, 1}, DY[5] = {0, -1, 1, 0, 0};

static int pickAttractDir() {
  static uint8_t dist[H][W];
  static uint16_t q[W * H];
  memset(dist, 0xFF, sizeof(dist));
  int head = 0, tail = 0;
  for (int y = 0; y < H; y++)
    for (int x = 0; x < W; x++) if (beacon[y][x]) { dist[y][x] = 0; q[tail++] = (uint16_t)(y * W + x); }
  while (head < tail) {
    int cur = q[head++], cx = cur % W, cy = cur / W;
    for (int d = 1; d <= 4; d++) {
      int nx = cx + DX[d], ny = cy + DY[d];
      if (!isFree(nx, ny) || dist[ny][nx] != 0xFF || hasHunterAt(nx, ny)) continue;
      dist[ny][nx] = dist[cy][cx] + 1; q[tail++] = (uint16_t)(ny * W + nx);
    }
  }
  int bestDir = 0, bestScore = 9999;
  for (int d = 1; d <= 4; d++) {
    int nx = px + DX[d], ny = py + DY[d];
    if (!isFree(nx, ny) || hasHunterAt(nx, ny)) continue;
    int s = (dist[ny][nx] == 0xFF) ? 500 : (int)dist[ny][nx] * 4;
    for (int i = 0; i < hunterCount; i++) {
      int hd = abs(hunters[i].x - nx) + abs(hunters[i].y - ny);
      if (hd <= 1) s += 80; else if (hd == 2) s += 16;
    }
    if (s < bestScore) { bestScore = s; bestDir = d; }
  }
  return bestDir;
}

static void stepHunters(bool sfx) {
  bool blocked = false;
  for (int i = 0; i < hunterCount; i++) {
    Hunter &h = hunters[i];
    int dx = px - h.x, dy = py - h.y;
    int pri = (abs(dx) >= abs(dy)) ? (dx > 0 ? 4 : (dx < 0 ? 3 : 0)) : (dy > 0 ? 2 : (dy < 0 ? 1 : 0));
    int sec = (abs(dx) >= abs(dy)) ? (dy > 0 ? 2 : (dy < 0 ? 1 : 0)) : (dx > 0 ? 4 : (dx < 0 ? 3 : 0));
    if (pri && !isFree(h.x + DX[pri], h.y + DY[pri])) blocked = true;
    int order[4] = {pri, sec, 0, 0}, k = 2;
    for (int d = 1; d <= 4; d++) if (d != pri && d != sec && k < 4) order[k++] = d;
    int chosen = 0;
    for (int pass = 0; pass < 2 && !chosen; pass++)
      for (int j = 0; j < 4; j++) {
        int d = order[j], nx = h.x + DX[d], ny = h.y + DY[d];
        if (!d || !isFree(nx, ny) || hasHunterAt(nx, ny, i)) continue;
        if (pass == 0 && nx == h.lx && ny == h.ly) continue;
        chosen = d; break;
      }
    if (chosen) { markDirty(h.x, h.y); h.lx = h.x; h.ly = h.y; h.x += DX[chosen]; h.y += DY[chosen]; markDirty(h.x, h.y); }
    else blocked = true;
  }
  if (blocked && sfx && thudCd == 0) { play(SND_THUD, 1); thudCd = 16; }
}

static void tick() {
  ticks++; modeTicks++;
  bool a = !digitalRead(PIN_A), b = !digitalRead(PIN_B);
  bool aNow = a && !lastA, bNow = b && !lastB;
  lastA = a; lastB = b;
  int pad = readPad();

  if (mode == TITLE) { updateLed(); if (aNow) startGame(false); else if (millis() - titleStartMs >= 4000) startGame(true); return; }
  if (mode == OVER)  { updateLed(); if (aNow) startGame(false); return; }
  if (mode == CLEAR) {
    updateLed();
    if (--clearLeft <= 0) {
      if (level == 2) wave++;
      mode = PLAY; modeTicks = 0; loadLevel((level + 1) % 3);
      char msg[24]; snprintf(msg, sizeof(msg), "Level %d", wave * 3 + level + 1);
      sayEvent(msg, 0);
    }
    return;
  }

  bool isAttract = (mode == ATTRACT);
  if (isAttract) {
    if (aNow) { startGame(false); return; }
    if (bNow || pad != 0 || millis() - attractStartMs >= 20000) { showTitle(false); return; }
  }

  if (!isAttract && aNow && charges > 0 && !phaseLeft) { charges--; phaseLeft = 75; play(SND_PHASE, 1); markDirty(px, py); }
  if (!isAttract && bNow && charges > 0) {
    charges--;
    for (int y = py - 2; y <= py + 2; y++)
      for (int x = px - 2; x <= px + 2; x++)
        if (x >= 0 && y >= 0 && x < W && y < H && grid[y][x] != T_FLOOR) { grid[y][x] = T_FLOOR; markDirty(x, y); }
    play(SND_BLAST, 1);
  }
  if (phaseLeft > 0) { phaseLeft--; markDirty(px, py); }
  if (hurtLeft > 0)  { hurtLeft--;  markDirty(px, py); }
  if (thudCd > 0) thudCd--;

  int dir = isAttract ? pickAttractDir() : pad;
  if (!isAttract && dir != lastDir) moveWait = 0;
  lastDir = dir;
  if (dir && moveWait-- <= 0) {
    moveWait = isAttract ? 6 : 5; facing = dir;
    int nx = px + DX[dir], ny = py + DY[dir];
    if (nx >= 0 && ny >= 0 && nx < W && ny < H && (grid[ny][nx] == T_FLOOR || phaseLeft > 0)) {
      if (pendX == px && pendY == py) {
        grid[py][px] = T_BUILT; pendX = pendY = -1;
        if (!isAttract) sayEvent("Wall built", 500);
      }
      markDirty(px, py); px = nx; py = ny; markDirty(px, py);
      if (!isAttract) play(SND_STEP, 1);
    }
  }

  if (beacon[py][px]) {
    beacon[py][px] = 0; beaconsLeft--; streak++; score += 10 * streak;
    if (streak % 3 == 0 && charges < 3) charges++;
    pendX = px; pendY = py; markDirty(px, py);
    if (beaconsLeft <= 0) { grid[py][px] = T_BUILT; pendX = pendY = -1; startLevelClear(); return; }
    if (!isAttract) {
      playPickup(streak);
      char msg[32]; snprintf(msg, sizeof(msg), "Beacon! %d points", score);
      sayEvent(msg, 350);
    }
  }

  if (ticks % max(6, 12 - level * 2 - wave) == 0) stepHunters(!isAttract);

  if (!phaseLeft && !hurtLeft && hasHunterAt(px, py)) {
    lives--; streak = 0; hurtLeft = 55; markDirty(px, py);
    if (lives <= 0) { if (isAttract) showTitle(false); else showGameOver(); return; }
    if (!isAttract) {
      play(SND_HURT, 1);
      char msg[32]; snprintf(msg, sizeof(msg), "Caught. %d %s left", lives, lives == 1 ? "life" : "lives");
      sayEvent(msg, 0);
    }
  }

  if ((ticks % 6) == 0 || (ticks % 7) == 0 || (ticks % 8) == 0) {
    markDirty(px, py);
    for (int i = 0; i < hunterCount; i++) markDirty(hunters[i].x, hunters[i].y);
    for (int y = 0; y < H; y++) for (int x = 0; x < W; x++) if (beacon[y][x]) markDirty(x, y);
  }

  flushDirtyTiles(); updateHud(); updateLed();
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_A, INPUT_PULLUP); pinMode(PIN_B, INPUT_PULLUP);
  ledcAttach(PIN_LED, 1000, 8);
  analogReadResolution(12); analogSetAttenuation(ADC_11db);
  tft.begin();
  i2s.setPins(PIN_BCLK, PIN_LRC, PIN_DIN);
  i2s.begin(I2S_MODE_STD, 16000, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO);
  xTaskCreate(soundTask, "sound", 4096, nullptr, 2, nullptr);
  showTitle(true);
}

void loop() {
  static uint32_t next = 0;
  uint32_t now = millis();
  if ((int32_t)(now - next) < 0) { delay(1); return; }
  next = now + 20;
  tick();
}
