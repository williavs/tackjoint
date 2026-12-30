// curator-radio board data. Nets are DERIVED from the wiring contract
// maker/projects/curator-radio/assets/wiring-curator-radio.json (union-find over its wires) - regenerate, don't hand-edit nets.
// Footprint pins are [dx, dy, name] in holes, seen looking at the part's own visible face, +y = down.
window.BOARD = {
  name: "curator-radio",
  board: { cols: 14, rows: 20, pitch_mm: 2.54,
           colLabels: ["01","02","03","04","05","06","07","08","09","10","11","12","13","14"],   // front view, left -> right
           rowLabels: "TSRQPONMLKJIHGFEDCBA".split("") },                                        // top -> bottom
  parts: {
    mcu:   { label: "ESP32-S3 SuperMini HW-747", kind: "onboard", w: 7, h: 9, color: "#1b1f24",
             note: "Drawn as seen from the back of the perfboard: pads side out, USB up.",
             pins: [[0,0,"5V"],[0,1,"GND"],[0,2,"3V3"],[0,3,"IO13"],[0,4,"IO12"],[0,5,"IO11"],[0,6,"IO10"],[0,7,"IO9"],[0,8,"IO8"],
                    [6,0,"TX"],[6,1,"RX"],[6,2,"IO1"],[6,3,"IO2"],[6,4,"IO3"],[6,5,"IO4"],[6,6,"IO5"],[6,7,"IO6"],[6,8,"IO7"]] },
    tft:   { label: "Newxie ST7789 1.14in", kind: "onboard", w: 7, h: 1, body: { w: 7, h: 13 }, color: "#101010",
             note: "Screen side, HEADER AT THE TOP as mounted: BL..V+ left to right. Seen from the back of the board: V+..BL (from a photo of the real board).",
             pins: [[0,0,"BL"],[1,0,"DC"],[2,0,"CS"],[3,0,"DA"],[4,0,"CL"],[5,0,"G"],[6,0,"V+"]] },
    rl:    { label: "470R left",  kind: "onboard", w: 5, h: 1, color: "#c9a26b", pins: [[0,0,"Pin 0"],[4,0,"Pin 1"]] },
    rr:    { label: "470R right", kind: "onboard", w: 5, h: 1, color: "#c9a26b", pins: [[0,0,"Pin 0"],[4,0,"Pin 1"]] },
    el:    { label: "220uF left",  kind: "onboard", w: 2, h: 1, color: "#26204a", pins: [[0,0,"+"],[1,0,"-"]] },
    er:    { label: "220uF right", kind: "onboard", w: 2, h: 1, color: "#26204a", pins: [[0,0,"+"],[1,0,"-"]] },
    jack:  { label: "3.5mm jack: lug 3 = L, 2 = R, 1+4 = GND", kind: "offboard", pins: ["TIP","RING1","RING2","SLEEVE"] },
    enc:   { label: "KY-040 encoder", kind: "offboard", pins: ["CLK","DT","SW","+","GND"] },
    bnext: { label: "NEXT button", kind: "offboard", pins: ["leg0","leg1"] },
    bprev: { label: "PREV button", kind: "offboard", pins: ["leg0","leg1"] }
  },
  nets: {
   "3V3": [
    "enc.+",
    "mcu.3V3",
    "tft.V+"
   ],
   "GND": [
    "bnext.leg1",
    "bprev.leg1",
    "enc.GND",
    "jack.RING2",
    "jack.SLEEVE",
    "mcu.GND",
    "tft.G"
   ],
   "IO13_tft_BL": [
    "mcu.IO13",
    "tft.BL"
   ],
   "IO12_tft_DC": [
    "mcu.IO12",
    "tft.DC"
   ],
   "IO11_tft_CS": [
    "mcu.IO11",
    "tft.CS"
   ],
   "IO10_tft_DA": [
    "mcu.IO10",
    "tft.DA"
   ],
   "IO9_tft_CL": [
    "mcu.IO9",
    "tft.CL"
   ],
   "IO1_enc_CLK": [
    "enc.CLK",
    "mcu.IO1"
   ],
   "IO2_enc_DT": [
    "enc.DT",
    "mcu.IO2"
   ],
   "IO4_enc_SW": [
    "enc.SW",
    "mcu.IO4"
   ],
   "IO5_bnext_leg0": [
    "bnext.leg0",
    "mcu.IO5"
   ],
   "IO8_bprev_leg0": [
    "bprev.leg0",
    "mcu.IO8"
   ],
   "AUDIO_L_GPIO": [
    "mcu.IO6",
    "rl.Pin 0"
   ],
   "AUDIO_R_GPIO": [
    "mcu.IO7",
    "rr.Pin 0"
   ],
   "AUDIO_L_MID": [
    "el.+",
    "rl.Pin 1"
   ],
   "AUDIO_R_MID": [
    "er.+",
    "rr.Pin 1"
   ],
   "AUDIO_L_OUT": [
    "el.-",
    "jack.TIP"
   ],
   "AUDIO_R_OUT": [
    "er.-",
    "jack.RING1"
   ]
  },
  rev: 2,   // bump when placed/wires below change: the planner then starts from these instead of the browser's saved copy
  // mcu + tft positions: read from photos of the real board. The rest is a PROPOSED audio layout (nothing soldered yet).
  // All parts on the back, next to the SuperMini. Encoder and buttons are not wired: not picked yet.
  placed: {
    mcu: { side: "back",  col: "07", row: "T", rot: 0 },
    tft: { side: "front", col: "08", row: "T", rot: 0 },
    rr:  { side: "back",  col: "02", row: "J", rot: 180 },
    er:  { side: "back",  col: "07", row: "J", rot: 180 },
    rl:  { side: "back",  col: "02", row: "F", rot: 180 },
    el:  { side: "back",  col: "07", row: "F", rot: 180 }
  },
  wires: [
    ["07R", "14T"], ["07S", "13T"],                                             // display power
    ["07Q", "08T"], ["07P", "09T"], ["07O", "10T"], ["07N", "11T"], ["07M", "12T"],   // BL DC CS DA CL, nested, no crossings
    ["01L", "02J"], ["06J", "07J"], ["08J", "jack.RING1"],                      // right ear: IO7, 470R, 220uF, lug 2
    ["01M", "02F"], ["06F", "07F"], ["08F", "jack.TIP"],                        // left ear: IO6, 470R, 220uF, lug 3
    ["07S", "jack.RING2"], ["jack.RING2", "jack.SLEEVE"]                        // ground, lugs 1 and 4
  ].map(([a, b], i) => ({ id: "p" + i, a, b, side: "back" }))
};
