# Desk weather clock (7 x 9 cm)

A small desk clock that shows the time, the room climate and a temperature trend on an OLED, with an 8-light bar that shows the temperature (blue when cool, red when warm).
When it runs: big time with a growing seconds line and the date; Next shows temperature, humidity and pressure; Next again shows the last two minutes of temperature as a graph. The dots in the corner say which page you are on.
Buttons: Back and Next change the page. A light sensor dims the screen and the light bar in a dark room.
Parts: ESP32-S3 SuperMini, 0.96 in SSD1306 OLED, BME280 climate sensor (6-pin GY-BME280 board, about 15 x 11.5 mm), Adafruit DS3231 clock with its own coin cell (on the back; the shelf marks its size as not measured), 8-light WS2812B strip on a 3-pin header, two 6 mm buttons, light sensor, two resistors.
Modules sit on 2.5 mm header spacers so they can cover joints on the other face. Board: double-sided, plated through.
Code: main.py (MicroPython). Copy the ssd1306, bme280 (float version) and ds1307 drivers to the board too; the DS3231 keeps time in the same registers as the DS1307.
Rebuild the board file with `bash build.sh`.
