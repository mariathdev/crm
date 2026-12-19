#!/usr/bin/env python3
"""Build a task's evidence sheet for QA with no judgment: `evidence-sheet.py <root> <task-id> [--title T] [--mobile]`.

Takes the newest run of each flow in <root>/e2e/evidence/<task-id> (the `red` run left out) and its
`tester: true` shots (shots.json, written by the harness's `shot`). When a `before` run exists, a shot
of the same name in the newest run of that flow is its "After" and the before shot its "Before", side
by side under the shot's `scenario` heading with its `expected` once below it. Each card: the shot with
its own `mark` boxes, and its `label` below it, crossed
on the Before and checked on the After, or both marked unchanged when either shot has `same: true`. A shot
whose flow has no before run is a plain card: `expected` as title, `label` as caption, no tag or verdict.
Cards in a row share its height, status pinned to the bottom; drawn at 2x density. Shots taken below 768px wide are left out unless --mobile. Writes <task>/evidence-sheet.png and prints its path;
send it without opening it.
Warns about shots only older runs of a shown flow took (a case the sheet left out).
Fails, writing nothing, when a before shot has no after (or the other way round) or a pair has the same label without `same: true`.
"""
import json
import sys
from datetime import date
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, features

U = 2  # pixel density: every size below is in 1x units and drawn at U times, so cropped prints stay sharp when zoomed


def u(v):
    return round(v * U)


CELL_WIDTH = 1000
MAX_IMAGE_HEIGHT = 900
MIN_SCALE = 0.6  # below this (as seen at 1x) a print's text is hard to read on the sheet
MARGIN = 32  # outer margin, also the gutter between Before and After
PAD = 20  # card padding: sides, and clear space under the accent bar above the pill
BOTTOM = 18  # last status baseline to the card's bottom edge: with the shadow it reads as PAD
RADIUS = 12

# Follow Leadz brand (the CRM's padrão appearance): blue, navy, amber. Red, green and grey stay for ✗, ✓, = and the marks.
PRIMARY = "#2463F4"
PRIMARY_DARK = "#0F1B3D"
ACCENT = "#E8A33D"
RED = "#E0242E"
GREEN = "#00875A"
INK = "#1E2B3C"
MUTED = "#5B6B7F"
EDGE = "#DCE3F2"
HAIRLINE = "#E9EEF8"
WHITE = "#FFFFFF"

NOTO = "/usr/share/fonts/noto/NotoSans{}.ttf"
LOGO = Path(__file__).with_name("company-logo.png")
LIBERATION = "/usr/share/fonts/liberation/LiberationSans{}.ttf"


def font(weight, size):
    for path in (NOTO.format(weight), LIBERATION.format("-Bold" if "Bold" in weight or "Medium" in weight else "-Regular")):
        if Path(path).is_file():
            return ImageFont.truetype(path, u(size))
    return ImageFont.load_default(u(size))


# One type scale: 36 sheet title, 26 scenario title, 20 expected result, 17 status and meta, 14 small labels.
FONTS = {
    "title": font("-Bold", 36),
    "scenario": font("-Bold", 26),
    "code": font("Mono-Medium", 17),
    "verdict": font("-Medium", 20),
    "goal": font("-Regular", 20),
    "status": font("-Regular", 17),
    "meta": font("-Regular", 17),
    "small": font("-Bold", 14),
}
LINE = {"title": 46, "scenario": 36, "goal": 28, "status": 26, "meta": 26, "small": 20}
TNUM = {"features": ["tnum"]} if features.check("raqm") else {}  # tabular numerals: dates and counts don't jitter


def text(draw, xy, value, key, fill, **kw):
    draw.text((u(xy[0]), u(xy[1])), value, font=FONTS[key], fill=fill, **TNUM, **kw)


def length(value, key):
    return FONTS[key].getlength(value, **TNUM) / U


def cap(key):
    """Cap height of a font, 1x units: centring on it puts things level with the capitals, not the line box."""
    return -FONTS[key].getbbox("H", anchor="ls")[1] / U


def wrap(value, key, width, indent=0):
    """Lines of value fitting width (1x units); the first line starts `indent` in."""
    lines, line = [], ""
    for word in value.split():
        candidate = f"{line} {word}".strip()
        if line and length(candidate, key) > width - (0 if lines else indent):
            lines.append(line)
            line = word
        else:
            line = candidate
    return lines + ([line] if line else [])


def box(draw, rect, **kw):
    draw.rounded_rectangle(tuple(u(v) for v in rect), **{k: (u(v) if k in ("radius", "width") else v) for k, v in kw.items()})


def trim(image, marks):
    """Cut the flat margin at the bottom and right (page background under a short page), never into a mark."""
    corner = image.getpixel((image.width - 1, image.height - 1))
    bbox = ImageChops.difference(image, Image.new("RGB", image.size, corner)).convert("L").point(lambda v: 255 if v > 8 else 0).getbbox()
    if not bbox:
        return image
    right = max([bbox[2]] + [x + w for x, _, w, _ in marks])
    bottom = max([bbox[3]] + [y + h for _, y, _, h in marks])
    return image.crop((0, 0, min(image.width, right + 4), min(image.height, bottom + 4)))  # no frame now: a wide margin would read as extra gap


shrunk = []


def footer_cut(image, marks):
    """Height without an app's small-print footer line: a band of at most 80px at the bottom, nearly all background,
    right under a solid edge (the page's last block). Unreadable on the sheet, it only adds a grey strip above the status.
    The cut then moves up to the lowest plain row of that block, so a floating widget across the edge isn't left halved
    and the row can be stretched to pad the print (see fit)."""
    bg = image.getpixel((image.width - 1, image.height - 1))
    ink = ImageChops.difference(image, Image.new("RGB", image.size, bg)).convert("L").point(lambda v: 255 if v > 24 else 0)
    rows = list(ink.resize((1, image.height), Image.BOX).tobytes())  # share of non-background pixels per row, 0-255
    y = image.height - 1
    while y > max(0, image.height - 80) and rows[y] < 0.25 * 255:  # a centred line of small print covers well under a quarter
        y -= 1
    if y == image.height - 1 or rows[y] < 0.5 * 255:
        return image.height
    top = max(0, y - 240)
    block = image.crop((0, top, image.width, y + 1))
    fill = max(block.getcolors(1 << 24), key=lambda c: c[0])[1]
    off = ImageChops.difference(block, Image.new("RGB", block.size, fill)).convert("L").point(lambda v: 255 if v > 1 else 0)
    counts = [off.crop((0, i, off.width, i + 1)).histogram()[255] for i in range(block.height)]  # off-colour pixels per row
    run = len(counts) - 1  # climb only through rows holding at most a small widget, never past real content
    while run > 0 and counts[run - 1] <= 0.05 * image.width:
        run -= 1
    lowest = min(counts[run:])
    if lowest > 0.01 * image.width:  # no plain row to end on (content runs to the edge): keep the footer, pad with white
        return image.height
    cut = top + max(i for i in range(run, len(counts)) if counts[i] == lowest) + 1
    return cut if all(my + mh <= cut for _, my, _, mh in marks) else image.height


def load(path, marks):
    """The shot trimmed of its flat margin and app footer, and the marks that fall inside it."""
    original = Image.open(path).convert("RGB")
    marks = [m for m in marks if m[0] < original.width and m[1] < original.height]
    original = trim(original, marks)
    original = original.crop((0, 0, original.width, footer_cut(original, marks)))
    return original, marks


def fit(path, original, marks, width, ratio):
    """The shot scaled to `width` (1x units) at U density, marks boxed. A print that fills the width is padded at the
    bottom to `ratio` (its last row stretched when plain, else white) (height/width), so every print on the sheet has one shape."""
    scale = min(u(width) / original.width, u(MAX_IMAGE_HEIGHT) / original.height, U)  # a small print keeps its own size
    image = original.resize((round(original.width * scale), round(original.height * scale)), Image.LANCZOS)
    if scale / U < MIN_SCALE:
        shrunk.append(f"{path.name} ({scale / U:.2f}x)")
    box_marks(image, marks, scale)
    target = round(image.width * ratio)
    if original.width >= width and image.height < target:
        last = image.crop((0, image.height - 1, image.width, image.height))
        mode = max(last.getcolors(1 << 24), key=lambda c: c[0])
        padded = Image.new("RGB", (image.width, target), WHITE)
        padded.paste(image, (0, 0))
        edge = u(12)  # the trim margin and a scrollbar gutter at the sides don't make a row busy
        off = [x for x in range(image.width) if max(abs(a - b) for a, b in zip(last.getpixel((x, 0)), mode[1])) > 6]
        if all(x < edge or x >= image.width - edge for x in off):  # a plain last row extends seamlessly; a busy one would streak
            padded.paste(last.resize((image.width, target - image.height)), (0, image.height))
        image = padded
    return image


def box_marks(image, marks, scale):
    """Each mark boxed in red.
    The box stays inside the image (PIL draws the outline inward), so a mark touching an edge shows all four sides."""
    draw = ImageDraw.Draw(image)
    for x, y, w, h in marks:
        rect = (
            max(0, x * scale - u(6)),
            max(0, y * scale - u(6)),
            min(image.width - 1, (x + w) * scale + u(6)),
            min(image.height - 1, (y + h) * scale + u(6)),
        )
        draw.rounded_rectangle(rect, radius=u(6), outline=RED, width=u(3))


def icon(draw, x, y, size, verdict):
    """A filled circle with a check (pass), a cross (fail) or an equals sign (same), drawn so no font needs the glyph. 1x units."""
    colour = {"pass": GREEN, "fail": RED, "same": MUTED}[verdict]
    x, y, size = u(x), u(y), u(size)
    draw.ellipse((x, y, x + size, y + size), fill=colour)
    s = size / 28
    if verdict == "pass":
        draw.line([(x + 7 * s, y + 14.5 * s), (x + 12 * s, y + 19.5 * s), (x + 21 * s, y + 9 * s)], fill=WHITE, width=round(3.2 * s), joint="curve")
    elif verdict == "fail":
        for a, b in (((9, 9), (19, 19)), ((19, 9), (9, 19))):
            draw.line([(x + a[0] * s, y + a[1] * s), (x + b[0] * s, y + b[1] * s)], fill=WHITE, width=round(3.2 * s))
    else:
        for row in (11, 17):
            draw.line([(x + 8 * s, y + row * s), (x + 20 * s, y + row * s)], fill=WHITE, width=round(3.2 * s))


PILL = 28  # BEFORE/AFTER pill height
STATUS_GAP = 14  # print to the hairline above the status row, and hairline to the status capitals
ICON = 18  # status icon, about 1em of the status text


class Card:
    """tag: BEFORE/AFTER or None (no before run); verdict: pass/fail/same or None (a plain caption); title: `expected` on a card with no pair.
    All sizes in 1x units."""

    def __init__(self, path, label, tag, verdict, marks, title=None):
        self.tag, self.verdict = tag, verdict
        self.colour = {"BEFORE": ACCENT, "AFTER": PRIMARY}.get(tag, PRIMARY)
        self.path, self.inner = path, CELL_WIDTH - 2 * PAD
        self.title = wrap(title, "goal", self.inner) if title else []
        self.original, self.marks = load(path, marks)
        self.caption = wrap(label, "status", self.inner - (ICON + 10 if verdict else 0))
        self.head = (PILL + 14 if tag else 0) + (len(self.title) * LINE["goal"] + 14 if self.title else 0)
        self.footer = STATUS_GAP + cap("status") + (len(self.caption) - 1) * LINE["status"]  # ends on the last baseline

    def aspect(self):
        """height/width when the print fills the card width, else None (a small print keeps its own size)."""
        return self.original.height / self.original.width if self.original.width >= self.inner else None

    def fit(self, ratio):
        self.image = fit(self.path, self.original, self.marks, self.inner, ratio)
        self.height = 3 + PAD + self.head + self.image.height / U + STATUS_GAP + 1 + self.footer + BOTTOM

    def draw(self, sheet, draw, x, y, height):
        """Drawn `height` tall (its row's), the status row pinned to the bottom so every card's padding matches."""
        box(draw, (x, y, x + CELL_WIDTH, y + height), radius=RADIUS, fill=WHITE, outline=EDGE, width=1)
        # accent: the card's own top 3px in its colour, so it runs edge to edge and follows both corners the same way
        shape = Image.new("L", (u(CELL_WIDTH) + 1, u(height) + 1), 0)
        ImageDraw.Draw(shape).rounded_rectangle((0, 0, u(CELL_WIDTH), u(height)), radius=u(RADIUS), fill=255)
        shape = shape.crop((0, 0, shape.width, u(3)))
        sheet.paste(Image.new("RGB", shape.size, self.colour), (u(x), u(y)), shape)
        cx, cy = x + PAD, y + 3 + PAD  # PAD clear below the 3px accent
        if self.tag:
            width = length(self.tag, "small") + 24
            box(draw, (cx, cy, cx + width, cy + PILL), radius=PILL / 2, fill=self.colour)
            text(draw, (cx + 12, cy + PILL / 2), self.tag, "small", WHITE, anchor="lm")
            cy += PILL + 14
        for line in self.title:
            text(draw, (cx, cy), line, "goal", INK)
            cy += LINE["goal"]
        cy += 14 if self.title else 0
        mask = Image.new("L", self.image.size, 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, *self.image.size), radius=u(6), fill=255)
        sheet.paste(self.image, (u(cx), u(cy)), mask)
        rule = y + height - BOTTOM - self.footer
        draw.line((u(cx), u(rule), u(x + CELL_WIDTH - PAD), u(rule)), fill=HAIRLINE, width=U)
        baseline = rule + STATUS_GAP + cap("status")
        tx = cx
        if self.verdict:
            icon(draw, cx, baseline - cap("status") / 2 - ICON / 2, ICON, self.verdict)
            tx += ICON + 10
        for line in self.caption:
            text(draw, (tx, baseline), line, "status", INK, anchor="ls")
            baseline += LINE["status"]


GOAL_LABEL = "RESULTADO ESPERADO"
GAP_Y = 48  # header to the first scenario, each side of the rule between scenarios, last card to the bottom edge
RESULT_ICON = 20  # the scenario result's icon, about the title's cap height


def heading_layout(heading, goal):
    """Baselines (from the heading's top) of the title lines, the RESULTADO ESPERADO label and the expected lines,
    and the block's height. 8px from title to label, 4px from label to sentence, so the three read as one header."""
    titles = [(LINE["scenario"] + cap("scenario")) / 2 + i * LINE["scenario"] for i in range(len(heading))]
    descent = 7  # below a baseline, room for descenders
    label, goals, end = None, [], titles[-1] + descent
    if goal:
        # Spaced like CSS line boxes: title (1.4) + 8 + label (1.4) + 4 + sentence lines (1.4), half-leading included,
        # which leaves ~17 clear under the title's descenders and ~13 between the label and the sentence.
        label = titles[-1] + 23 + cap("small")
        line = LINE["goal"]  # 28: 1.4 x 20
        first = label + 8 + (line + cap("goal")) / 2
        goals = [first + i * line for i in range(len(goal))]
        end = goals[-1] + descent
    return titles, label, goals, end


def render(title, task_id, out, rows):
    """rows: (scenario or None, expected shown under the heading or None, [Card args, up to 2]). Layout in 1x units, drawn at U."""
    columns = 1 if len(rows) == 1 and len(rows[0][2]) == 1 else 2
    width = columns * CELL_WIDTH + (columns - 1) * MARGIN + 2 * MARGIN
    inner = width - 2 * MARGIN

    logo = Image.open(LOGO).convert("RGBA") if LOGO.is_file() else None
    if logo:
        logo.thumbnail((10_000, u(56)), Image.LANCZOS)
    logo_w, logo_h = (logo.width / U, logo.height / U) if logo else (0, 0)
    built = [(scenario, expected, [Card(*item) for item in items]) for scenario, expected, items in rows]
    aspects = [a for _, _, cards in built for a in (c.aspect() for c in cards) if a]
    ratio = min(max(aspects, default=0), MAX_IMAGE_HEIGHT / (CELL_WIDTH - 2 * PAD))
    for _, _, cards in built:
        for card in cards:
            card.fit(ratio)

    def passed(cards):
        return bool({c.verdict for c in cards} & {"pass", "same"})  # a pair whose After shows the expected screen

    prints = sum(len(cards) for _, _, cards in built)
    scenarios = sum(1 for scenario, _, _ in built if scenario)
    paired = [cards for scenario, _, cards in built if scenario and any(c.verdict for c in cards)]
    approved = f"{sum(passed(cs) for cs in paired)}/{len(paired)} aprovados" if paired else ""
    rest = " · ".join(filter(None, [
        "" if paired else (f"{scenarios} cenário{'s' if scenarios != 1 else ''}" if scenarios else ""),
        f"{prints} print{'s' if prints != 1 else ''}",
    ]))
    summary = f"{approved} · {rest}" if approved else rest
    meta = [date.today().strftime("%d/%m/%Y"), summary]
    meta_width = max(length(m, "meta") for m in meta)
    text_x = MARGIN + (logo_w + 2 * 28 if logo else 0)
    title_lines = wrap(title or task_id, "title", width - MARGIN - text_x - meta_width - 40)
    block = LINE["small"] + 6 + len(title_lines) * LINE["title"]
    header_body = max(logo_h, block, 2 * LINE["meta"]) + 2 * 32
    strip = 2
    header = header_body + strip

    laid = []
    number = 0
    for scenario, expected, cards in built:
        number += bool(scenario)
        code = f"CT{number:02d}"
        code_w = length(code, "code") + 20
        result = ("Aprovado", GREEN, "pass") if passed(cards) else None
        result_w = RESULT_ICON + 8 + length(result[0], "verdict") + 40 if result else 0  # titles stop well short of it
        heading = wrap(scenario, "scenario", inner - code_w - 12 - result_w) if scenario else []
        goal = wrap(expected, "goal", inner) if (scenario and expected) else []
        laid.append((code, code_w, heading, goal, cards, result))

    def heading_height(heading, goal):
        return heading_layout(heading, goal)[3] if heading else 0

    def row_height(cards):
        return max(c.height for c in cards)

    TOP, BELOW_HEADING, BETWEEN = GAP_Y, 24, GAP_Y  # rule to the first scenario; heading to its cards; each side of the rule
    body = sum(heading_height(h, g) + (BELOW_HEADING if h else 0) + row_height(cs) for _, _, h, g, cs, _ in laid)
    body += (len(laid) - 1) * (2 * BETWEEN + 1)
    total = header + TOP + body + GAP_Y
    sheet = Image.new("RGB", (u(width), u(total)), WHITE)

    # A very faint, tight shadow under each card: crisp in print and PDF, no haze in the gutter.
    shadows = Image.new("RGBA", sheet.size, (0, 0, 0, 0))
    shadow_draw = ImageDraw.Draw(shadows)
    y = header + TOP
    for index, (_, _, heading, goal, cards, _) in enumerate(laid):
        y += (2 * BETWEEN + 1 if index else 0) + heading_height(heading, goal) + (BELOW_HEADING if heading else 0)
        for column in range(len(cards)):
            x = MARGIN + column * (CELL_WIDTH + MARGIN)
            box(shadow_draw, (x, y + 2, x + CELL_WIDTH, y + row_height(cards) + 2), radius=RADIUS, fill=(30, 43, 60, 18))
        y += row_height(cards)
    blurred = shadows.filter(ImageFilter.GaussianBlur(u(3)))
    sheet.paste(blurred, (0, 0), blurred)

    draw = ImageDraw.Draw(sheet)
    draw.rectangle((u(MARGIN), u(header_body), u(width - MARGIN), u(header)), fill=PRIMARY)
    if logo:
        sheet.paste(logo, (u(MARGIN), u((header_body - logo_h) / 2)), logo)
        divider = MARGIN + logo_w + 28
        draw.line((u(divider), u(32), u(divider), u(header_body - 32)), fill=EDGE, width=U)
    ty = (header_body - block) / 2
    text(draw, (text_x, ty), "EVIDÊNCIAS DE TESTE", "small", ACCENT)
    ty += LINE["small"] + 6
    for line in title_lines:
        text(draw, (text_x, ty), line, "title", PRIMARY_DARK)
        ty += LINE["title"]
    my = (header_body - 2 * LINE["meta"]) / 2
    text(draw, (width - MARGIN, my), meta[0], "meta", MUTED, anchor="ra")
    my += LINE["meta"]
    text(draw, (width - MARGIN, my), summary, "meta", MUTED, anchor="ra")

    y = header + TOP
    for index, (code, code_w, heading, goal, cards, result) in enumerate(laid):
        if index:
            y += BETWEEN
            draw.line((u(MARGIN), u(y), u(width - MARGIN), u(y)), fill=EDGE, width=U)
            y += 1 + BETWEEN
        if heading:
            titles, label_bl, goals, height = heading_layout(heading, goal)
            middle = y + titles[0] - cap("scenario") / 2  # the pill, the result and the title's capitals share this centre
            box(draw, (MARGIN, middle - 15, MARGIN + code_w, middle + 15), radius=6, fill=PRIMARY)
            text(draw, (MARGIN + code_w / 2, middle + cap("code") / 2), code, "code", WHITE, anchor="ms")
            for line, bl in zip(heading, titles):
                text(draw, (MARGIN + code_w + 12, y + bl), line, "scenario", PRIMARY_DARK, anchor="ls")
            if result:
                label, colour, verdict = result
                right = width - MARGIN
                text(draw, (right, middle + cap("verdict") / 2), label, "verdict", colour, anchor="rs")
                icon(draw, right - length(label, "verdict") - 8 - RESULT_ICON, middle - RESULT_ICON / 2, RESULT_ICON, verdict)
            if goal:
                text(draw, (MARGIN, y + label_bl), GOAL_LABEL, "small", MUTED, anchor="ls")
                for line, bl in zip(goal, goals):
                    text(draw, (MARGIN, y + bl), line, "goal", MUTED, anchor="ls")
            y += height + BELOW_HEADING
        rh = row_height(cards)
        for column, card in enumerate(cards):
            card.draw(sheet, draw, MARGIN + column * (CELL_WIDTH + MARGIN), y, rh)
        y += rh

    sheet.save(out, dpi=(72 * U, 72 * U))


def parse_args(argv):
    """(root, task-id, title, mobile) from the command line, or exit with the usage."""
    args = [a for a in argv if a != "--mobile"]
    title = None
    if "--title" in args:
        i = args.index("--title")
        title = args[i + 1]
        del args[i : i + 2]
    if len(args) != 2:
        sys.exit(__doc__.strip())
    return args[0], args[1], title, "--mobile" in argv


class Task:
    """A task's evidence folder: its runs, which run is the before and the red one, and each run's QA shots."""

    def __init__(self, folder, mobile):
        self.folder, self.mobile = folder, mobile
        self.red, self.before = self.link("red"), self.link("before")
        self.newest, self.runs_of = {}, {}  # flow -> its newest run other than before; flow -> all its runs
        for run in sorted(p for p in folder.iterdir() if p.is_dir() and not p.is_symlink() and (p / "summary.json").is_file()):
            if run == self.red:
                continue
            self.runs_of.setdefault(flow_of(run), []).append(run)
            if run != self.before:
                self.newest[flow_of(run)] = run
        self.before_flow = flow_of(self.before) if self.before else None

    def link(self, name):
        link = self.folder / name
        return link.resolve() if link.is_symlink() else None

    def shots(self, run):
        manifest = run / "shots.json"
        if manifest.is_file():
            rows = json.loads(manifest.read_text())
        else:  # runs from before the manifest: every numbered shot, unlabelled
            rows = [{"file": p.name, "name": p.stem.split("-", 1)[-1], "label": None, "tester": True, "width": None} for p in sorted(run.glob("[0-9][0-9]-*.png"))]
        return [r for r in rows if r["tester"] and (self.mobile or not r["width"] or r["width"] >= 768) and (run / r["file"]).is_file()]


def flow_of(run):
    summary = run / "summary.json"
    return json.loads(summary.read_text()).get("flow") if summary.is_file() else run.name.rsplit("-", 2)[0]


def pick(key, *rows):
    return next((r.get(key) for r in rows if r.get(key)), None)


class Sheet:
    """The sheet's rows, built from a Task, and what to warn or fail about."""

    def __init__(self):
        self.rows, self.singles = [], []
        self.unlabelled, self.unexpected, self.errors = [], [], []

    def caption(self, row):
        if not row["label"]:
            self.unlabelled.append(row["file"])
        return row["label"] or row["name"].replace("-", " ")

    def expected(self, *rows):
        expected = pick("expected", *rows)
        if not expected:
            self.unexpected.append(rows[0]["file"])
        return expected

    def flush(self):
        """Shots with no pair and no scenario share a row two by two."""
        for i in range(0, len(self.singles), 2):
            self.rows.append((None, None, self.singles[i : i + 2]))
        self.singles.clear()

    def add_plain(self, run, shots):
        """A flow with no before run: each shot is a plain card."""
        for row in shots:
            item = (run / row["file"], self.caption(row), None, None, row.get("marks") or [], self.expected(row))
            if row.get("scenario"):
                self.flush()
                self.rows.append((row["scenario"], None, [item]))
            else:
                self.singles.append(item)

    def add_pairs(self, before, run, before_shots, after_shots):
        """The before run's flow: each before shot side by side with the after shot of its name."""
        by_name = {r["name"]: r for r in after_shots}
        for b in before_shots:
            a = by_name.pop(b["name"], None)
            if not a:
                self.errors.append(f"before shot {b['name']} has no after shot of the same name in {run.name}")
                continue
            same = bool(a.get("same") or b.get("same"))
            if not same and self.caption(b).strip().lower() == self.caption(a).strip().lower():
                self.errors.append(f"{b['name']}: Before and After have the same label; each says what its print shows (`same: true` when the screen should not change)")
            expected = self.expected(a, b)
            self.flush()
            self.rows.append((
                pick("scenario", a, b) or "Cenário",
                expected,
                [
                    (before / b["file"], self.caption(b), "BEFORE", "same" if same else "fail", b.get("marks") or []),
                    (run / a["file"], self.caption(a), "AFTER", "same" if same else "pass", a.get("marks") or []),
                ],
            ))
        for a in by_name.values():
            self.errors.append(f"after shot {a['name']} has no before shot: add it to the flow and run it again with --before")


def build(task):
    sheet = Sheet()
    if task.before and task.before_flow not in task.newest:
        sheet.errors.append(f"the before run's flow {task.before_flow} has no after run: run it on the changed code")
    for flow, run in task.newest.items():
        if task.before and flow == task.before_flow:
            sheet.add_pairs(task.before, run, task.shots(task.before), task.shots(run))
        else:
            sheet.add_plain(run, task.shots(run))
    sheet.flush()
    return sheet


def dropped_cases(task):
    """Shots only older runs of a shown flow took.

    A flow run once per case (an argument picks it) keeps only its newest run here, silently dropping the other
    cases (bug 62691): name every shot an older run of a shown flow took that no shown run has.
    """
    dropped = []
    for flow, run in task.newest.items():
        shown = {r["name"] for r in task.shots(run)} | ({r["name"] for r in task.shots(task.before)} if task.before and flow == task.before_flow else set())
        for old in task.runs_of.get(flow, []):
            if old not in (run, task.before):
                dropped += [f"{r['name']} ({old.name})" for r in task.shots(old) if r["name"] not in shown]
    return list(dict.fromkeys(dropped))


def main():
    root, task_id, title, mobile = parse_args(sys.argv[1:])
    folder = Path(root).expanduser() / "e2e" / "evidence" / task_id
    if not folder.is_dir():
        sys.exit(f"no evidence folder {folder}")
    task = Task(folder, mobile)
    sheet = build(task)
    dropped = dropped_cases(task)
    if sheet.errors:
        sys.exit("evidence sheet not built:\n- " + "\n- ".join(sheet.errors))
    if not sheet.rows:
        sys.exit(f"no tester shots in {folder}: add `tester: true, label: '…'` shots to the flow and run it")
    out = folder / "evidence-sheet.png"
    render(title, task_id, out, sheet.rows)
    print(out)
    warnings = (
        (sheet.unlabelled, "no label (captioned by shot name; give the shot a `label`)"),
        (sheet.unexpected, "no expected (give the shot a `expected`, one sentence)"),
        (dropped, "left out, taken only by older runs of the same flow (run every case in one run, before and after)"),
        (shrunk, f"shrunk below {MIN_SCALE}x, hard to read (next time shoot a `focus` element or a smaller viewport)"),
    )
    for items, message in warnings:
        if items:
            print(f"{message}: {', '.join(items)}", file=sys.stderr)


if __name__ == "__main__":
    main()
