# Reaction timer (7 x 10 cm stripboard, 40 x 27 holes, about 106 x 73 mm)

A desk reaction-time game laid out for single-sided horizontal copper stripboard. An Arduino Nano drives a 5-LED traffic-light bar (three red countdown lamps, green Go lamp, yellow Best/Foul lamp), a TM1637 4-digit millisecond readout, a passive piezo beeper, Start and Stop buttons, and a Pace knob that adjusts countdown speed.

## How to use it
1. On power-up the beeper plays a two-note startup chirp, the five LEDs sweep in idle, and the 4-digit display shows the current countdown window in milliseconds (controlled by the Pace knob).
2. Press **Start** (or `S` on the keyboard) to begin a round. The display shows `----` and the three red Ready LEDs light one by one with countdown pips.
3. Wait for the green **Go** lamp and high beep, then press **Stop** (or `T` on the keyboard) as fast as you can. The display freezes your reaction time in milliseconds; beating your best lights the yellow **Best** lamp and plays a rising fanfare.
4. Pressing **Stop** before the green lamp lights triggers a false start: the display shows `F0UL`, the red and yellow lamps light, and the beeper plays a low falling buzz.
5. Turn **Pace** to shorten or lengthen the countdown (about 360 to 960 ms). Press **Start** after any result or foul to play again.

## Parts (17 total)
- 1 x Arduino Nano (straddling center track cuts on the left)
- 1 x TM1637 4-digit 7-segment display (on 2.5 mm header; CLK and DIO share strips T and U directly with D8 and D9)
- 5 x 5 mm LEDs (3 red Ready, 1 green Go, 1 yellow Best; cathodes share the GND strip on row M)
- 5 x 220 ohm 1/4 W axial resistors (straddling strips vertically into each LED anode on row N)
- 2 x 12 mm tactile push buttons (Start, Stop; ground pins share strip C)
- 1 x RV09 9 mm 10 kOhm potentiometer (Pace)
- 1 x 12 mm passive piezo buzzer (Beeper)
- 1 x 100 nF ceramic decoupling capacitor (straddling 5 V and GND beside the display)

## Simulated vs not simulated
- Simulated in Try it: Arduino Nano running `reaction-timer.ino`, both buttons, the Pace potentiometer, all five LEDs with resistor current limiting, the TM1637 4-digit display, piezo tones, and USB serial events (`ready`, `start`, `go`, `time:<ms>`, `best:<ms>`, `foul`).
- Not simulated: acoustic resonance of the piezo housing or physical button bounce.

Board: single-sided horizontal copper stripboard (40 x 27 holes, 105.6 x 72.58 mm), 28 track cuts, 13 top-side jumper wires. Code: `reaction-timer.ino` (Arduino; install the `TM1637Display` library when flashing a real Nano).
Rebuild the board file with `bash build.sh`.
