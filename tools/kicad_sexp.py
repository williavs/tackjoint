"""KiCad S-expression parser and 2.54 mm grid-fit helpers for tools/shelf.py."""
from __future__ import annotations

import math
import re
from pathlib import Path

PITCH = 2.54
TOL = 0.15


def tokenize_sexp(text: str):
    """Yield tokens: '(', ')', or atom/string."""
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c in " \t\r\n":
            i += 1
        elif c == "(" or c == ")":
            yield c
            i += 1
        elif c == '"':
            j = i + 1
            out = []
            while j < n:
                ch = text[j]
                if ch == "\\" and j + 1 < n:
                    out.append(text[j + 1])
                    j += 2
                elif ch == '"':
                    break
                else:
                    out.append(ch)
                    j += 1
            yield "".join(out)
            i = j + 1
        else:
            j = i
            while j < n and text[j] not in " \t\r\n()":
                j += 1
            yield text[i:j]
            i = j


def parse_sexp(text: str):
    stack = [[]]
    for tok in tokenize_sexp(text):
        if tok == "(":
            lst = []
            stack[-1].append(lst)
            stack.append(lst)
        elif tok == ")":
            if len(stack) > 1:
                stack.pop()
        else:
            stack[-1].append(tok)
    return stack[0][0] if stack[0] else []


def norm_model_key(path: str) -> str:
    """Normalize KiCad model path like '${KICAD10_3DMODEL_DIR}/LED_THT.3dshapes/LED_D5.0mm.step' -> 'LED_THT.3dshapes/LED_D5.0mm'."""
    p = path.replace("\\", "/")
    p = re.sub(r"^\$\{[^}]+\}/", "", p)
    p = p.lstrip("./")
    p = re.sub(r"\.(step|stp|wrl)$", "", p, flags=re.I)
    return p


def parse_footprint(fp_path: Path):
    text = fp_path.read_text(encoding="utf-8", errors="replace")
    tree = parse_sexp(text)
    if not tree or tree[0] not in ("footprint", "module"):
        return None
    family = fp_path.parent.name
    if family.endswith(".pretty"):
        family = family[:-7]
    name = fp_path.stem
    attrs = []
    descr = ""
    tags = ""
    pads = []
    models = []

    for node in tree[1:]:
        if not isinstance(node, list) or not node:
            continue
        head = node[0]
        if head == "attr":
            attrs.extend(x for x in node[1:] if isinstance(x, str))
        elif head == "descr" and len(node) > 1:
            descr = str(node[1])
        elif head == "tags" and len(node) > 1:
            tags = str(node[1])
        elif head == "pad" and len(node) >= 4:
            pnum = str(node[1])
            ptype = str(node[2])
            pshape = str(node[3])
            px = py = prot = 0.0
            drill = None
            for sub in node[4:]:
                if isinstance(sub, list) and sub:
                    if sub[0] == "at" and len(sub) >= 3:
                        px = float(sub[1])
                        py = float(sub[2])
                        if len(sub) >= 4:
                            try:
                                prot = float(sub[3])
                            except ValueError:
                                pass
                    elif sub[0] == "drill":
                        for tok in sub[1:]:
                            if isinstance(tok, str):
                                try:
                                    drill = float(tok)
                                    break
                                except ValueError:
                                    pass
            pads.append({
                "num": pnum, "type": ptype, "shape": pshape,
                "x": px, "y": py, "rot": prot, "drill": drill,
            })
        elif head == "model" and len(node) >= 2:
            raw = str(node[1])
            offset = [0.0, 0.0, 0.0]
            rotate = [0.0, 0.0, 0.0]
            scale = [1.0, 1.0, 1.0]
            for sub in node[2:]:
                if isinstance(sub, list) and len(sub) >= 2:
                    if sub[0] in ("offset", "at") and isinstance(sub[1], list) and sub[1][0] == "xyz":
                        offset = [float(v) for v in sub[1][1:4]]
                    elif sub[0] == "rotate" and isinstance(sub[1], list) and sub[1][0] == "xyz":
                        rotate = [float(v) for v in sub[1][1:4]]
                    elif sub[0] == "scale" and isinstance(sub[1], list) and sub[1][0] == "xyz":
                        scale = [float(v) for v in sub[1][1:4]]
            models.append({
                "raw": raw, "norm": norm_model_key(raw),
                "offset": offset, "rotate": rotate, "scale": scale,
            })

    return {
        "family": family,
        "name": name,
        "relpath": f"{family}.pretty/{name}.kicad_mod",
        "attrs": attrs,
        "descr": descr,
        "tags": tags,
        "pads": pads,
        "models": models,
    }


def min_1d_grid_error(vals, pitch=PITCH):
    """Minimum possible max-distance to a shifted 1D grid {o + k*pitch} for all vals."""
    if not vals:
        return 0.0, 0.0
    mods = sorted(((v % pitch) + pitch) % pitch for v in vals)
    if len(mods) == 1:
        return 0.0, mods[0]
    max_gap = -1.0
    gap_after_idx = 0
    for i in range(len(mods)):
        nxt = mods[(i + 1) % len(mods)]
        gap = (nxt - mods[i]) if i + 1 < len(mods) else (nxt + pitch - mods[i])
        if gap > max_gap:
            max_gap = gap
            gap_after_idx = i
    span = pitch - max_gap
    err = span / 2.0
    start = mods[(gap_after_idx + 1) % len(mods)]
    opt_o = (start + span / 2.0) % pitch
    return err, opt_o


def check_grid(tht_pads, tol=TOL):
    """Check if all thru_hole pads fit on a 2.54mm grid within tol.
    Returns (fits_linf, fits_l2, err_linf, err_l2, ox, oy).
    """
    if not tht_pads:
        return False, False, 999.0, 999.0, 0.0, 0.0
    xs = [p["x"] for p in tht_pads]
    ys = [p["y"] for p in tht_pads]
    ex, ox = min_1d_grid_error(xs)
    ey, oy = min_1d_grid_error(ys)
    err_linf = max(ex, ey)
    max_l2 = 0.0
    for p in tht_pads:
        dx = ((p["x"] - ox + PITCH / 2) % PITCH) - PITCH / 2
        dy = ((p["y"] - oy + PITCH / 2) % PITCH) - PITCH / 2
        max_l2 = max(max_l2, math.hypot(dx, dy))
    return (err_linf <= tol + 1e-9), (max_l2 <= tol + 1e-9), err_linf, max_l2, ox, oy
