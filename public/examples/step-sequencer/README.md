# Step sequencer (custom 56 x 34 holes, about 146 x 90 mm)

An eight-step, three-track drum machine with two parallel 8-light bars over a row of eight step buttons, a pattern OLED, a 4-digit tempo display, a tempo knob and a passive beeper.
When it runs: a short light sweep runs across both bars, then a built-in kick, snare and hat beat starts playing immediately. The top light bar sweeps the moving playhead in white, the bottom light bar shows the active track's steps in that track's colour (red for kick, cyan for snare, gold for hat), the 4-digit display shows tempo in BPM, the OLED draws the full 3 x 8 pattern grid with the playhead column framed, and the beeper plays a distinct tone per drum voice.
Controls: Step 1 to Step 8 toggle steps on the active track; Track cycles Kick, Snare and Hat; Play/Stop pauses and resumes; the Tempo knob sets 60 to 240 BPM.
Parts: Raspberry Pi Pico (on the back, USB at the left board edge), 0.96 in SSD1306 I2C OLED, TM1637 4-digit display, two 8-light WS2812B strips (on 2.5 mm headers; sizes marked as unmeasured on the shelf), RV09 9 mm potentiometer, 12 mm passive beeper, ten 6 mm tactile buttons, two 330 ohm data-line resistors, 100 uF bulk capacitor on 5 V (height unmeasured on the shelf) and 100 nF ceramic decoupling capacitor on 3.3 V.
Board: double-sided, plated through (56 x 34 holes, standard 9 x 15 cm perfboard footprint in landscape). Code: main.py (MicroPython; copy the ssd1306 and tm1637 drivers to the Pico too).
Rebuild the board file with `bash build.sh`.
