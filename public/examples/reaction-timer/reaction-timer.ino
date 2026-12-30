// Reaction timer for Arduino Nano on stripboard.
// Press Start to launch the 3-step red countdown, wait for the green Go lamp, then press Stop.
// Turn Pace to adjust the countdown speed (fast to slow).

#include <TM1637Display.h>

const int PIN_LED[5] = { 2, 3, 4, 5, 6 }; // Ready 1, Ready 2, Ready 3, Go, Best
const int PIN_BUZZ   = 7;
const int PIN_CLK    = 8;
const int PIN_DIO    = 9;
const int PIN_START  = 10;
const int PIN_STOP   = 11;
const int PIN_PACE   = A0;

TM1637Display digits(PIN_CLK, PIN_DIO);

const uint8_t SEG_DASH[4] = { SEG_G, SEG_G, SEG_G, SEG_G };
const uint8_t SEG_FOUL[4] = {
  SEG_A | SEG_E | SEG_F | SEG_G,                         // F
  SEG_A | SEG_B | SEG_C | SEG_D | SEG_E | SEG_F,         // 0
  SEG_B | SEG_C | SEG_D | SEG_E | SEG_F,                 // U
  SEG_D | SEG_E | SEG_F                                  // L
};

const int ST_IDLE   = 0;
const int ST_ARMED  = 1;
const int ST_GO     = 2;
const int ST_RESULT = 3;
const int ST_FOUL   = 4;

int state = ST_IDLE;
unsigned long stateAt = 0;
unsigned long lastTick = 0;
unsigned long stepMs = 200;
unsigned long holdExtra = 0;
int armedStep = 0;
int idleIdx = 0;
int lastShownPace = -1;
int lastResultMs = 0;
int bestMs = 9999;
bool prevStart = false;
bool prevStop = false;

void setLeds(int mask) {
  for (int i = 0; i < 5; i++) {
    digitalWrite(PIN_LED[i], (mask & (1 << i)) ? HIGH : LOW);
  }
}

int readStepMs() {
  int raw = analogRead(PIN_PACE);
  return 120 + (raw * 200L) / 1023; // 120..320 ms per countdown step
}

void beginRound(unsigned long now) {
  state = ST_ARMED;
  stateAt = now;
  stepMs = readStepMs();
  holdExtra = (now % 5) * 12; // 0..48 ms jitter
  armedStep = 1;
  setLeds(1 << 0);
  digits.setSegments(SEG_DASH);
  tone(PIN_BUZZ, 440, 70);
  Serial.println("start");
}

void setup() {
  Serial.begin(9600);
  for (int i = 0; i < 5; i++) {
    pinMode(PIN_LED[i], OUTPUT);
    digitalWrite(PIN_LED[i], LOW);
  }
  pinMode(PIN_BUZZ, OUTPUT);
  pinMode(PIN_START, INPUT_PULLUP);
  pinMode(PIN_STOP, INPUT_PULLUP);
  digits.setBrightness(6);

  int ms = readStepMs();
  lastShownPace = ms * 3;
  digits.showNumberDec(lastShownPace, true);
  setLeds(1 << 0);
  tone(PIN_BUZZ, 660, 70);
  delay(80);
  tone(PIN_BUZZ, 880, 90);
  lastTick = millis();
  Serial.println("ready");
}

void loop() {
  unsigned long now = millis();
  bool startDown = (digitalRead(PIN_START) == LOW);
  bool stopDown  = (digitalRead(PIN_STOP)  == LOW);
  bool startEdge = startDown && !prevStart;
  bool stopEdge  = stopDown  && !prevStop;
  prevStart = startDown;
  prevStop  = stopDown;

  if (state == ST_IDLE) {
    if (startEdge) {
      beginRound(now);
      return;
    }
    int totalWait = readStepMs() * 3;
    if (totalWait != lastShownPace) {
      lastShownPace = totalWait;
      digits.showNumberDec(totalWait, true);
    }
    if (now - lastTick >= 220) {
      lastTick = now;
      idleIdx = (idleIdx + 1) % 5;
      setLeds(1 << idleIdx);
    }
    return;
  }

  if (state == ST_ARMED) {
    if (stopEdge) {
      state = ST_FOUL;
      stateAt = now;
      setLeds((1 << 0) | (1 << 1) | (1 << 2) | (1 << 4));
      digits.setSegments(SEG_FOUL);
      tone(PIN_BUZZ, 220, 120);
      delay(130);
      tone(PIN_BUZZ, 140, 180);
      Serial.println("foul");
      return;
    }
    unsigned long elapsed = now - stateAt;
    if (armedStep == 1 && elapsed >= stepMs) {
      armedStep = 2;
      setLeds((1 << 0) | (1 << 1));
      tone(PIN_BUZZ, 440, 70);
    } else if (armedStep == 2 && elapsed >= stepMs * 2) {
      armedStep = 3;
      setLeds((1 << 0) | (1 << 1) | (1 << 2));
      tone(PIN_BUZZ, 523, 70);
    } else if (armedStep == 3 && elapsed >= stepMs * 3 + holdExtra) {
      state = ST_GO;
      stateAt = now;
      lastTick = now;
      setLeds(1 << 3);
      digits.showNumberDec(0, true);
      tone(PIN_BUZZ, 1047, 110);
      Serial.println("go");
    }
    return;
  }

  if (state == ST_GO) {
    unsigned long react = now - stateAt;
    if (react > 9999) react = 9999;
    if (stopEdge) {
      state = ST_RESULT;
      stateAt = now;
      lastResultMs = (int)react;
      digits.showNumberDec(lastResultMs, true);
      bool isBest = lastResultMs < bestMs;
      if (isBest) bestMs = lastResultMs;
      setLeds((1 << 3) | (isBest ? (1 << 4) : 0));
      Serial.print("time:");
      Serial.println(lastResultMs);
      if (isBest) {
        Serial.print("best:");
        Serial.println(bestMs);
        tone(PIN_BUZZ, 880, 70);
        delay(80);
        tone(PIN_BUZZ, 1175, 70);
        delay(80);
        tone(PIN_BUZZ, 1568, 120);
      } else {
        tone(PIN_BUZZ, 784, 110);
      }
      return;
    }
    if (now - lastTick >= 40) {
      lastTick = now;
      digits.showNumberDec((int)react, true);
    }
    return;
  }

  // ST_RESULT or ST_FOUL: press Start to play again
  if (startEdge) {
    beginRound(now);
  }
}
