# Launch console (12 x 18 cm, 68 x 45 holes, about 177 x 118 mm)

A desk mission-control panel with four toggle switches and status lamps, Launch and Abort push buttons with lamps, a throttle knob, two 8-light telemetry bars (thrust and fuel), a 4-digit countdown and altitude display, a flight OLED and a passive beeper.

## How to use it
1. Starts in CHECK with all status lamps off and the screen listing which switches are still off.
2. Flip Fuel, Power, Guidance and Arm on; each switch lights its lamp, then READY appears and the Launch lamp blinks.
3. Press Launch to start the countdown (5 seconds with `FAST = True` at the top of `main.py`; set `FAST = False` for the full 10-second countdown).
4. Flipping Arm off or pressing Abort during the countdown plays a falling tone and ends in ABORT.
5. At zero, lift-off plays a rising tone and flight begins: turn Throttle to control thrust and climb rate while fuel drains; reach 200 km for ORBIT and a short tune, run out of fuel for NO FUEL, or press Abort to end flight.
6. After any ending, switch Arm off and on again to reset to CHECK. Leave the console untouched for about 8 seconds after start to watch the self-running lamp and display demo; any switch or button leaves the demo at once.

## Parts (29 total)
- 1 x Raspberry Pi Pico (mounted on the back, USB facing left)
- 1 x 0.96 in SSD1306 I2C OLED (on 2.5 mm header)
- 1 x TM1637 4-digit 7-segment display (on 2.5 mm header)
- 2 x 8-light WS2812B LED strips (Thrust bar and Fuel bar, on 2.5 mm headers)
- 1 x RV09 9 mm potentiometer (Throttle)
- 1 x 12 mm passive beeper
- 4 x SPDT 3-pin toggle switches (Fuel, Power, Guidance, Arm)
- 2 x 12 mm tactile push buttons (Launch, Abort)
- 4 x 5 mm LEDs (Fuel yellow, Power green, Guidance yellow, Arm red)
- 2 x 8 mm LEDs (Launch green, Abort red)
- 6 x 220 ohm 1/4 W axial resistors (one per LED)
- 2 x 330 ohm 1/4 W axial resistors (WS2812B data lines)
- 1 x 100 uF electrolytic bulk capacitor on 5 V (height unmeasured on the shelf)
- 1 x 100 nF ceramic decoupling capacitor on 3.3 V

## Simulated vs not simulated
- Simulated in Try it: Raspberry Pi Pico running MicroPython, all four click-flippable toggle switches, both push buttons, the throttle potentiometer, all six LEDs with current-limiting resistors, both WS2812B light bars, the TM1637 4-digit display, the SSD1306 OLED, the passive beeper tones and USB serial event lines.
- Not simulated: physical switch detents or spring feel, real audio speaker acoustics beyond tone frequency/duration, and actual rocket propulsion.

Board: double-sided, plated through (68 x 45 holes, 176.72 x 118.3 mm). This hole count is for a typical 12 x 18 cm board; real boards vary by maker, so count the holes on your own board and adjust if needed. Code: `main.py` (MicroPython; copy `ssd1306.py` and `tm1637.py` to a real Pico alongside `main.py`).
Rebuild the board file with `bash build.sh`.
