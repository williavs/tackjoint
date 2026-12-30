# Message marquee (custom 54 x 28 holes, about 137 x 71 mm)

A long sign: four 8x8 red light matrices side by side make one 32 x 8 display that scrolls messages.
When it runs: "HELLO, MAKER" scrolls across all four matrices, with a beep each time the message wraps.
Controls: the knob sets the speed; Next message moves to the next text with a chirp; Mode switches between scrolling text, rain and bouncing bars.
Parts: Raspberry Pi Pico (on the back, USB at the board edge), four MAX7219 8x8 matrix modules on 2.5 mm header spacers, RV09 9 mm knob, two 6 mm buttons, 12 mm passive beeper, 100 uF capacitor on the 5 V line.
Each matrix has its own select line and they share clock and data, so the modules are not chained.
Board: double-sided, plated through. Code: main.py (MicroPython; copy the max7219 driver to the Pico too).
Rebuild the board file with `bash build.sh`.
