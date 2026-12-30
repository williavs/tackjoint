# Launch console: mission control panel for Raspberry Pi Pico (MicroPython).
# Flip Fuel, Power, Guidance and Arm on, then press Launch; throttle sets thrust in flight.
# Copy ssd1306.py and tm1637.py to the Pico alongside main.py.
from machine import Pin, I2C, ADC, PWM
import neopixel, ssd1306, tm1637, time

FAST = True  # True = 5 s demo countdown; set False for full 10 s countdown
TARGET_ALT, DEMO_AFTER_MS = 200.0, 8000

oled = ssd1306.SSD1306_I2C(128, 64, I2C(0, scl=Pin(9), sda=Pin(8), freq=400000))
digits = tm1637.TM1637(clk=Pin(11), dio=Pin(10))
thrust_bar = neopixel.NeoPixel(Pin(14), 8)
fuel_bar = neopixel.NeoPixel(Pin(15), 8)
throttle = ADC(26)
beeper = PWM(Pin(13))
beeper.duty_u16(0)

SW_NAMES = ("FUEL", "PWR", "GUID", "ARM")
sw_pins = [Pin(p, Pin.IN, Pin.PULL_UP) for p in (28, 27, 22, 21)]
launch_btn, abort_btn = Pin(20, Pin.IN, Pin.PULL_UP), Pin(19, Pin.IN, Pin.PULL_UP)
sw_leds = [Pin(p, Pin.OUT, value=0) for p in (2, 3, 4, 16)]
go_led, abort_led = Pin(18, Pin.OUT, value=0), Pin(17, Pin.OUT, value=0)

CHECK, READY, COUNT, FLIGHT, ORBIT, NOFUEL, ABORT, DEMO = range(8)
STARS = ((72, 16), (86, 26), (114, 19), (78, 42), (108, 36), (96, 52), (120, 48))
T_LIFTOFF = ((440, 80), (660, 80), (880, 90), (1175, 130))
T_ABORT = ((420, 100), (300, 100), (200, 110), (130, 160))
T_ORBIT = ((523, 90), (659, 90), (784, 90), (1047, 180))

state = CHECK
t_start = last_sim = last_anim = last_blink = time.ticks_ms()
had_input = blink_on = arm_cleared = False
count_sec = next_tick = last_rumble = star_off = demo_step = 0
alt, fuel, shown_txt = 0.0, 100.0, ""
tone_q, tone_end = [], 0


def play(seq):
    global tone_q, tone_end
    tone_q, tone_end = list(seq), 0

def step_audio(now):
    global tone_end
    if tone_end and time.ticks_diff(now, tone_end) < 0: return
    if tone_q:
        hz, ms = tone_q.pop(0)
        if hz > 0: beeper.freq(hz); beeper.duty_u16(20000)
        else: beeper.duty_u16(0)
        tone_end = time.ticks_add(now, ms)
    elif tone_end:
        beeper.duty_u16(0); tone_end = 0

def set_digits(txt):
    global shown_txt
    if txt != shown_txt:
        shown_txt = txt
        digits.show(txt)

def thr_col(i): return (30, 210, 60) if i < 3 else ((235, 175, 20) if i < 6 else (235, 45, 25))
def fuel_col(n): return (235, 45, 25) if n <= 2 else ((235, 175, 20) if n <= 4 else (25, 185, 235))

def fill_bar(bar, fn):
    for i in range(8): bar[i] = fn(i)
    bar.write()

def update_bars(sw, thr):
    nf = min(8, int((fuel / 100.0) * 8 + 0.99)) if fuel > 0 else 0
    if state == DEMO:
        p = demo_step % 8
        fill_bar(thrust_bar, lambda i: thr_col(i) if i == p else (0, 0, 0))
        fill_bar(fuel_bar, lambda i: (25, 185, 235) if i == 7 - p else (0, 0, 0))
    elif state == FLIGHT:
        nt = max(1, min(8, int(thr * 7.99) + 1)) if thr >= 0.04 else 0
        fill_bar(thrust_bar, lambda i: thr_col(i) if i < nt else (0, 0, 0))
        fill_bar(fuel_bar, lambda i: fuel_col(nf) if i < nf else (0, 0, 0))
    else:
        fill_bar(thrust_bar, lambda i: (0, 0, 0))
        if state == ORBIT: fill_bar(fuel_bar, lambda i: fuel_col(nf) if i < nf else (0, 0, 0))
        else: fill_bar(fuel_bar, lambda i: (25, 185, 235) if sw[0] else (0, 0, 0))

def draw_rocket(cx, cy, flame):
    oled.line(cx, cy - 11, cx - 4, cy - 4, 1); oled.line(cx, cy - 11, cx + 4, cy - 4, 1)
    oled.rect(cx - 4, cy - 4, 9, 13, 1); oled.fill_rect(cx - 1, cy - 1, 3, 3, 1)
    oled.line(cx - 4, cy + 5, cx - 8, cy + 10, 1); oled.line(cx + 4, cy + 5, cx + 8, cy + 10, 1)
    if flame > 0:
        oled.line(cx - 2, cy + 9, cx, cy + 9 + flame, 1)
        oled.line(cx + 2, cy + 9, cx, cy + 9 + flame, 1)
        oled.vline(cx, cy + 9, max(1, flame - 2), 1)

def draw_pad(flame=0):
    oled.hline(74, 58, 44, 1); oled.vline(78, 22, 36, 1)
    draw_rocket(98, 46, flame)

def draw_oled(sw, thr):
    oled.fill(0)
    if state == DEMO:
        oled.text("LAUNCH", 2, 6); oled.text("CONSOLE", 2, 18); oled.text("DEMO", 2, 38)
        oled.hline(0, 56, 128, 1); draw_rocket(96, 38, 4 + (demo_step % 3) * 3)
        oled.show(); return
    hdr = ("CHECK", "READY", "T-%02d" % count_sec, "FLIGHT", "ORBIT", "NO FUEL", "ABORT")[state]
    oled.text(hdr, 0, 0); oled.hline(0, 10, 128, 1)
    if state == CHECK:
        y = 14
        for i, name in enumerate(SW_NAMES):
            if not sw[i]: oled.text("-" + name, 0, y); y += 11
        draw_pad()
    elif state in (READY, COUNT):
        oled.text("PRESS" if state == READY else "COUNT", 0, 24)
        oled.text("LAUNCH" if state == READY else "DOWN", 0, 36)
        draw_pad(3 if state == COUNT and count_sec <= 2 else 0)
    elif state == FLIGHT:
        oled.text("%3dkm" % int(alt), 80, 0)
        oled.text("THR%3d" % int(thr * 100), 0, 22); oled.text("FUL%3d" % int(fuel), 0, 36)
        for sx, sy in STARS: oled.pixel(sx, 12 + ((sy + star_off) % 50), 1)
        draw_rocket(96, 32, 3 + int(thr * 13))
    elif state == ORBIT:
        oled.text("200 km", 0, 20); oled.text("ARM RST", 0, 42)
        oled.ellipse(98, 72, 36, 24, 1)
        for sx, sy in STARS[:5]: oled.pixel(sx, sy, 1)
        oled.fill_rect(94, 28, 8, 4, 1); oled.hline(90, 30, 16, 1)
    else:
        oled.text("ARM RST", 0, 32)
        oled.line(82, 22, 114, 54, 1); oled.line(114, 22, 82, 54, 1)
    oled.show()

def update_lamps(sw):
    if state == DEMO:
        k = demo_step % 6
        for i, led in enumerate(sw_leds): led.value(1 if i == k else 0)
        go_led.value(1 if k == 4 else 0); abort_led.value(1 if k == 5 else 0)
        return
    for i, led in enumerate(sw_leds): led.value(sw[i])
    go_led.value(1 if (state == READY and blink_on) or state in (COUNT, FLIGHT, ORBIT) else 0)
    abort_led.value(1 if state in (ABORT, NOFUEL) else 0)

def end_state(new_st, txt, tune, msg, arm_on):
    global state, arm_cleared
    state, arm_cleared = new_st, not arm_on
    set_digits(txt); play(tune); print(msg)


sw = [0 if p.value() else 1 for p in sw_pins]
thr = throttle.read_u16() / 65535.0
set_digits("chck")
update_lamps(sw)
update_bars(sw, thr)
draw_oled(sw, thr)
prev_sw, was_l, was_a = list(sw), 1, 1

while True:
    now = time.ticks_ms()
    step_audio(now)
    sw = [0 if p.value() else 1 for p in sw_pins]
    thr = throttle.read_u16() / 65535.0
    lv, av = launch_btn.value(), abort_btn.value()
    l_edge, a_edge = was_l and not lv, was_a and not av
    was_l, was_a = lv, av

    sw_chg = sw != prev_sw
    if sw_chg or l_edge or a_edge:
        had_input = True
        if state == DEMO:
            state = CHECK
            set_digits("chck")
    prev_sw = list(sw)
    dirty = sw_chg

    if state == CHECK:
        if all(sw):
            state, blink_on, last_blink = READY, True, now
            set_digits("rdy ")
            print("ready")
            dirty = True
        elif not had_input and time.ticks_diff(now, t_start) >= DEMO_AFTER_MS:
            state, demo_step, last_anim, dirty = DEMO, 0, now, True
    elif state == DEMO:
        if time.ticks_diff(now, last_anim) >= 220:
            last_anim, demo_step, dirty = now, demo_step + 1, True
            set_digits("%4d" % (demo_step % 1000))
    elif state == READY:
        if not all(sw):
            state, dirty = CHECK, True
            set_digits("chck")
        elif l_edge:
            state, count_sec = COUNT, 5 if FAST else 10
            next_tick = time.ticks_add(now, 1000)
            set_digits("t-%02d" % count_sec)
            play(((880, 70),))
            print("T-%d" % count_sec)
            dirty = True
        elif time.ticks_diff(now, last_blink) >= 300:
            last_blink, blink_on = now, not blink_on
            update_lamps(sw)
    elif state == COUNT:
        if a_edge or not sw[3]:
            end_state(ABORT, "abrt", T_ABORT, "abort", bool(sw[3]))
            dirty = True
        elif time.ticks_diff(now, next_tick) >= 0:
            count_sec -= 1
            next_tick = time.ticks_add(next_tick, 1000)
            if count_sec > 0:
                set_digits("t-%02d" % count_sec)
                play(((880, 70),))
                print("T-%d" % count_sec)
            else:
                state, alt, fuel, last_sim = FLIGHT, 0.0, 100.0, now
                last_rumble = time.ticks_add(now, 420)
                set_digits("   0")
                play(T_LIFTOFF)
                print("lift-off")
            dirty = True
    elif state == FLIGHT:
        if a_edge:
            end_state(ABORT, "abrt", T_ABORT, "abort", bool(sw[3]))
            dirty = True
        elif time.ticks_diff(now, last_sim) >= 120:
            dt = time.ticks_diff(now, last_sim) / 1000.0
            last_sim = now
            alt += max(0.0, 100.0 * thr - 15.0) * dt
            fuel = max(0.0, fuel - (8.0 + 16.0 * thr) * dt)
            star_off = (star_off + 2 + int(thr * 4)) % 50
            if alt >= TARGET_ALT:
                alt = TARGET_ALT
                end_state(ORBIT, "orbt", T_ORBIT, "orbit", bool(sw[3]))
            elif fuel <= 0.0:
                end_state(NOFUEL, "fuel", T_ABORT, "no fuel", bool(sw[3]))
            else:
                set_digits("%4d" % int(alt))
                if not tone_q and time.ticks_diff(now, last_rumble) >= 220:
                    last_rumble = now
                    play(((90 + int(thr * 60), 85),))
            dirty = True
    else:
        if not sw[3]:
            arm_cleared = True
        elif arm_cleared and sw[3]:
            state, arm_cleared, dirty = CHECK, False, True
            set_digits("chck")

    if dirty:
        update_lamps(sw)
        update_bars(sw, thr)
        draw_oled(sw, thr)
    time.sleep_ms(20)
