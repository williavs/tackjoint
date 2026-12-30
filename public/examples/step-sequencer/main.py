# Step sequencer: 8-step, 3-track drum machine for Raspberry Pi Pico (MicroPython).
# Top light bar = moving playhead. Bottom light bar = active track's 8-step pattern.
# OLED = 3x8 pattern grid + active track name. 4-digit display = tempo in BPM (60-240).
# Controls: Play/Stop pauses, Track cycles Kick / Snare / Hat, Step 1..8 toggle steps,
# Tempo knob sets BPM. Copy the ssd1306 and tm1637 drivers to the Pico alongside main.py.
from machine import Pin, I2C, ADC, PWM
import neopixel, ssd1306, tm1637, time

i2c = I2C(0, scl=Pin(9), sda=Pin(12), freq=400000)
oled = ssd1306.SSD1306_I2C(128, 64, i2c)
digits = tm1637.TM1637(clk=Pin(11), dio=Pin(10))
head_bar = neopixel.NeoPixel(Pin(14), 8)
pat_bar = neopixel.NeoPixel(Pin(15), 8)
knob = ADC(26)
beeper = PWM(Pin(13))
beeper.duty_u16(0)

play_btn = Pin(1, Pin.IN, Pin.PULL_UP)
track_btn = Pin(28, Pin.IN, Pin.PULL_UP)
step_btns = [Pin(p, Pin.IN, Pin.PULL_UP) for p in (27, 22, 21, 20, 19, 18, 17, 16)]

TRACKS = ("KICK", "SNARE", "HAT")
COLOURS = ((220, 45, 30), (25, 190, 230), (235, 190, 20))
VOICES = ((130, 60), (340, 50), (1250, 40))  # (frequency Hz, length ms) per track

# Built-in 8-step demo beat so the board is alive the moment Run is pressed
pattern = [
    [1, 0, 0, 0, 1, 1, 0, 0],  # Kick
    [0, 0, 1, 0, 0, 0, 1, 0],  # Snare
    [0, 1, 0, 1, 0, 1, 0, 1],  # Hat
]

playing = True
track = 0
step = 0
shown_bpm = -1
beep_until = 0


def read_bpm():
    return 60 + round(180 * knob.read_u16() / 65535)


def trigger_step(s):
    global beep_until
    # Play the highest-priority active drum voice on this step
    for t in (0, 1, 2):
        if pattern[t][s]:
            freq, ms = VOICES[t]
            beeper.freq(freq)
            beeper.duty_u16(20000)
            beep_until = time.ticks_add(time.ticks_ms(), ms)
            return
    beeper.duty_u16(0)
    beep_until = 0


def draw_bars():
    r, g, b = COLOURS[track]
    hit = bool(pattern[track][step])
    for i in range(8):
        if i == step:
            head_bar[i] = (255, 255, 255) if playing else (80, 80, 120)
        else:
            head_bar[i] = (0, 0, 0)
        if pattern[track][i]:
            if i == step and playing and hit:
                pat_bar[i] = (min(255, r + 90), min(255, g + 90), min(255, b + 90))
            else:
                pat_bar[i] = (r, g, b)
        else:
            pat_bar[i] = (0, 0, 0)
    head_bar.write()
    pat_bar.write()


def draw_oled(bpm):
    oled.fill(0)
    state = "PLAY" if playing else "STOP"
    oled.text(TRACKS[track], 0, 0)
    oled.text("%s %d" % (state, bpm), 52, 0)
    oled.hline(0, 10, 128, 1)
    # 3-row x 8-step grid with the playhead column framed
    for t in range(3):
        y = 16 + t * 15
        tag = ">" + TRACKS[t][0] if t == track else " " + TRACKS[t][0]
        oled.text(tag, 0, y + 3)
        for s in range(8):
            x = 22 + s * 13
            if pattern[t][s]:
                oled.fill_rect(x + 2, y + 2, 7, 9, 1)
            else:
                oled.rect(x + 4, y + 5, 3, 3, 1)
    oled.rect(22 + step * 13, 14, 11, 47, 1)
    oled.show()


def startup_sweep():
    for i in range(8):
        head_bar.fill((0, 0, 0))
        pat_bar.fill((0, 0, 0))
        head_bar[i] = (180, 220, 255)
        pat_bar[i] = COLOURS[i % 3]
        head_bar.write()
        pat_bar.write()
        time.sleep_ms(18)
    head_bar.fill((0, 0, 0))
    pat_bar.fill((0, 0, 0))


startup_sweep()
bpm = read_bpm()
shown_bpm = bpm
digits.number(bpm)
trigger_step(step)
draw_bars()
draw_oled(bpm)

last_step = time.ticks_ms()
was_play = was_track = 1
was_steps = [1] * 8

while True:
    now = time.ticks_ms()
    dirty = False

    if beep_until and time.ticks_diff(now, beep_until) >= 0:
        beeper.duty_u16(0)
        beep_until = 0

    bpm = read_bpm()
    if abs(bpm - shown_bpm) >= 2:
        shown_bpm = bpm
        digits.number(bpm)
        dirty = True

    p = play_btn.value()
    if was_play and not p:
        playing = not playing
        if not playing:
            beeper.duty_u16(0)
            beep_until = 0
        else:
            last_step = now
        dirty = True
    was_play = p

    tr = track_btn.value()
    if was_track and not tr:
        track = (track + 1) % 3
        dirty = True
    was_track = tr

    for i, btn in enumerate(step_btns):
        v = btn.value()
        if was_steps[i] and not v:
            pattern[track][i] ^= 1
            dirty = True
        was_steps[i] = v

    # Eighth-note step interval (two steps per beat)
    step_ms = 30000 // shown_bpm
    if playing and time.ticks_diff(now, last_step) >= step_ms:
        last_step = now
        step = (step + 1) % 8
        trigger_step(step)
        dirty = True

    if dirty:
        draw_bars()
        draw_oled(shown_bpm)

    time.sleep_ms(10)
