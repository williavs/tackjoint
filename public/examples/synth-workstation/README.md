# Synth workstation (15 x 20 cm, 76 x 56 holes, about 197 x 146 mm)

A desk playable synthesizer with a full-octave 8-key tactile keyboard, four voice patches, three analog shaping knobs (octave, arp rate, waveform), Arp and Hold toggle switches with lamps, two 8-light RGB bars, a 16x2 patch LCD, a live waveform oscilloscope OLED, a dual 8x8 spectrum matrix, a 4-digit Hz/BPM display and a passive synth voice.

## How to use it
1. Press any of the eight front keys (C - 1 through C' - 8, or keys 1 to 8 on your keyboard) to play notes; the 4-digit display reads out the exact frequency in Hz, the OLED draws the live waveform, the two 8x8 matrices animate the spectrum, the Note bar lights the scale degree, and the Gate lamp lights while a note sounds.
2. Press Patch to step through LEAD, BASS (one octave down), CHORD (triad cycling) and BELL (octave harmonic shimmer), with a rising patch chime.
3. Flip Hold on (green lamp) to latch the last key you pressed so it keeps playing hands-free while you turn the knobs; flip Hold off to release.
4. Flip Arp on (yellow lamp) to step an arpeggio from the active or latched root note at the tempo set by Arp rate.
5. Turn Octave to switch between octaves 3, 4 and 5; turn Arp rate to sweep tempo from 90 to 240 BPM; turn Waveform to morph between SINE, TRI, SAW and PULS on the scope and voice duty cycle.
6. Leave the console untouched for 2.5 seconds after start to hear and watch the self-playing synth melody; pressing any key, button or switch enters live play immediately.

## Parts (33 total)
- 1 x Raspberry Pi Pico (mounted on the back in the centre corridor)
- 1 x 16x2 character LCD with I2C backpack (on 2.5 mm header)
- 1 x 0.96 in SSD1306 I2C OLED oscilloscope (on 9 mm header)
- 2 x MAX7219 8x8 LED matrix modules (16x8 spectrum display, on 2.5 mm headers)
- 1 x TM1637 4-digit 7-segment display (Hz and BPM readout, on 2.5 mm header)
- 2 x 8-light WS2812B RGB LED strips (Note scale bar and Arp bar, on 5 mm headers)
- 3 x RV09 9 mm potentiometers (Octave, Arp rate, Waveform)
- 2 x SPDT 3-pin toggle switches (Arp, Hold)
- 9 x 12 mm tactile push buttons (Patch + eight octave keys C, D, E, F, G, A, B, High C)
- 2 x 5 mm LEDs (Arp yellow, Hold green — hardware-switched directly by their toggle switches)
- 1 x 8 mm LED (Gate red)
- 3 x 220 ohm 1/4 W axial resistors (LED current limiting)
- 2 x 330 ohm 1/4 W axial resistors (WS2812B data lines)
- 1 x 10 uF tantalum radial bulk capacitor on 5 V
- 1 x 100 nF ceramic decoupling capacitor on 3.3 V
- 1 x 12 mm passive synth voice beeper

## Simulated vs not simulated
- Simulated in Try it: Raspberry Pi Pico running MicroPython, all eight playable note keys, the Patch button, both toggle switches and their hardware-switched lamps, the Gate lamp, all three potentiometers, the 16x2 I2C LCD, the SSD1306 oscilloscope OLED, both MAX7219 8x8 matrices, the TM1637 4-digit display, both WS2812B RGB bars, the PWM synth tones and USB serial patch lines.
- Not simulated: analog low-pass filter resonance or speaker cabinet acoustics beyond PWM tone frequency and duty cycle.

Board: double-sided, plated through (76 x 56 holes, 197.04 x 146.24 mm). Code: `main.py` (MicroPython; copy `i2c_lcd.py`, `lcd_api.py`, `ssd1306.py`, `tm1637.py` and `max7219.py` to a real Pico alongside `main.py`).
Rebuild the board file with `bash build.sh`.
