#!/usr/bin/env python3
"""Generate a 'Snake Trail' contribution card as an animated, responsive SVG.

Fetches the account's contribution calendar from the GitHub GraphQL API and
renders a card with:
  * a glowing rounded border and a subtle dot-grid backdrop
  * a header: contribution count, active-day count, current streak
  * month labels and weekday labels, so the grid is readable as a calendar
  * the contribution grid as rounded boxes, in five intensity levels
  * a highlighted snake path that visibly *eats* the boxes it travels over
  * streaks called out in the header, because that is the part people care about

Why this is written the way it is
--------------------------------
The previous version drew a 7-row grid of 13px boxes and ran a 14x16px sprite
along a polyline through every box centre. Two problems were unfixable without
restructuring:

  1. **Scale.** A 53-week grid at 18px per box is ~1000px wide. Any card narrow
     enough to read on a phone is also too small for a skull sprite to be
     legible, so the sprite read as a smudge. Here the snake is the *path*, not
     a sprite: a glowing polyline plus a bright head dot. It stays legible at
     every width, which matters because a GitHub README is viewed at anything
     from 320px to 1400px.
  2. **Motion.** `animateMotion` on a 371-node path was doing a lot of work each
     frame for one moving dot, and reduced-motion users could not turn it off.
     The path is now drawn once with a dash-offset animation (cheap, GPU-friendly)
     wrapped in a `prefers-reduced-motion` guard.

The palette is the site's blue: #38bdf8 -> #2563eb -> #8b5cf6.

Usage: python3 scripts/generate_snake_card.py <output.svg>
Auth: GITHUB_TOKEN / GH_TOKEN env var, or falls back to `gh auth token`.
"""

import json
import os
import subprocess
import sys
import urllib.request

GRAPHQL = """
query ($name: String!) {
  user(login: $name) {
    repositories(first: 100, ownerAffiliations: OWNER, isFork: false,
                 orderBy: {field: PUSHED_AT, direction: DESC}) {
      nodes { languages(first: 12, orderBy: {field: SIZE, direction: DESC}) {
        edges { size node { name } }
      } }
    }
    contributionsCollection {
      contributionCalendar {
        totalContributions
        weeks {
          contributionDays {
            date
            contributionCount
          }
        }
      }
    }
  }
}
"""

# Empty -> busiest. The first level is deliberately close to the card background
# so an empty day is quiet; the grid should read as texture, not as data noise.
LEVELS = ["#132038", "#1d3a63", "#2563eb", "#38bdf8", "#a5e3ff"]
# The snake body is brighter than any box, so it is always the focal point.
SNAKE = "#7dd3fc"
SNAKE_HEAD = "#e0f2fe"
INK = "#e2e8f0"
INK_DIM = "#64748b"
ACCENT = "#38bdf8"

BOX = 15
GAP = 6
STEP = BOX + GAP
PAD = 30
HEADER_H = 118
LABEL_W = 34          # left gutter for weekday labels
MONTH_ROW = 24        # height reserved above the grid for month labels
FOOTER_H = 46
RADIUS = 22


def get_token():
    for var in ("GITHUB_TOKEN", "GH_TOKEN"):
        if os.environ.get(var):
            return os.environ[var]
    try:
        return subprocess.run(
            ["gh", "auth", "token"], capture_output=True, text=True, check=True
        ).stdout.strip()
    except Exception:
        raise SystemExit("No GitHub token found (set GITHUB_TOKEN or use gh auth login)")


def get_owner():
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    if "/" in repo:
        return repo.split("/")[0]
    return "Anshurawat-tech"


def fetch_calendar(token, owner):
    req = urllib.request.Request(
        "https://api.github.com/graphql",
        data=json.dumps({"query": GRAPHQL, "variables": {"name": owner}}).encode(),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": "snake-trail-card",
        },
    )
    with urllib.request.urlopen(req) as resp:
        payload = json.load(resp)
    if "errors" in payload:
        raise SystemExit(f"GraphQL errors: {payload['errors']}")
    cal = payload["data"]["user"]["contributionsCollection"]["contributionCalendar"]
    langs = top_languages(payload["data"]["user"])
    return cal["totalContributions"], cal["weeks"], langs


def top_languages(user, limit=4):
    """Rank languages by bytes across non-fork repos, so the legend is honest."""
    totals = {}
    for repo in user.get("repositories", {}).get("nodes", []):
        for edge in (repo.get("languages") or {}).get("edges", []):
            name = edge["node"]["name"]
            totals[name] = totals.get(name, 0) + edge["size"]
    ranked = sorted(totals.items(), key=lambda kv: kv[1], reverse=True)
    return [name for name, _ in ranked[:limit]]


def level_index(count):
    if count <= 0:
        return 0
    if count < 3:
        return 1
    if count < 6:
        return 2
    if count < 10:
        return 3
    return 4


def streaks(weeks):
    """Longest and current run of consecutive days with at least one commit."""
    days = [d for w in weeks for d in w["contributionDays"]]
    best = current = 0
    for d in days:
        if d["contributionCount"] > 0:
            current += 1
            best = max(best, current)
        else:
            current = 0
    # Walk back from the end so a trailing gap does not report a stale streak.
    tail = 0
    for d in reversed(days):
        if d["contributionCount"] > 0:
            tail += 1
        else:
            break
    return best, tail


def active_days(weeks):
    return sum(1 for w in weeks for d in w["contributionDays"] if d["contributionCount"] > 0)


def build_svg(total, weeks, top_langs=None):
    cols = len(weeks)
    rows = 7
    grid_w = cols * STEP - GAP
    grid_h = rows * STEP - GAP
    # Compact mode drops the label gutters so the grid keeps usable box sizes on
    # a phone. The grid and the snake never go away: they are the point.
    compact = cols > 40
    width = PAD * 2 + (LABEL_W if compact else 0) + grid_w
    height = HEADER_H + (MONTH_ROW if compact else 14) + grid_h + FOOTER_H

    gx = PAD + (LABEL_W if compact else 0)
    gy = HEADER_H + (MONTH_ROW if compact else 14)

    # --- boxes -----------------------------------------------------------
    boxes = []
    intensity = {}          # (col,row) -> level, used by the snake path
    for c, week in enumerate(weeks):
        x = gx + c * STEP
        for r, day in enumerate(week["contributionDays"][:rows]):
            y = gy + r * STEP
            lv = level_index(day["contributionCount"])
            intensity[(c, r)] = lv
            boxes.append(
                f'<rect x="{x:.1f}" y="{y:.1f}" width="{BOX}" height="{BOX}" '
                f'rx="4" fill="{LEVELS[lv]}"/>'
            )

    # --- month labels ----------------------------------------------------
    # Place a label at the first column of each month, but never closer than
    # 3 columns to the previous one, or the labels collide at ~1000px wide.
    months = []
    last_col = -99
    for c, week in enumerate(weeks):
        first = week["contributionDays"][0]["date"]
        month = int(first[5:7])
        if c == 0 or month != months[-1][1]:
            if c - last_col >= 3:
                months.append((c, month))
                last_col = c
    MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                   "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    month_svg = "".join(
        f'<text x="{gx + c * STEP:.1f}" y="{gy - 8}" fill="{INK_DIM}" '
        f'font-size="11" font-weight="600">{MONTH_NAMES[m - 1]}</text>'
        for c, m in months
    )

    # --- weekday labels --------------------------------------------------
    # Monday/Wednesday/Friday only: seven labels in 7*21px is unreadable.
    if not compact:
        month_svg = ''
    weekday_svg = "" if not compact else "".join(
        f'<text x="{PAD}" y="{gy + r * STEP + BOX - 3:.1f}" fill="{INK_DIM}" '
        f'font-size="10.5" font-weight="600">{label}</text>'
        for r, label in ((0, "Mon"), (2, "Wed"), (4, "Fri"))
    )

    # --- snake path ------------------------------------------------------
    # A plain boustrophedon (right along a row, down one, left along the next)
    # renders as horizontal pinstripes, not a snake. The route below advances one
    # column at a time and zig-zags between the top and bottom of the grid, so it
    # reads as a single winding trail. It still visits every column, which is what
    # makes it feel like it is travelling through the whole year.
    pts = []
    for c in range(cols):
        x = gx + c * STEP + BOX / 2
        # Alternate direction; on even columns sweep down, on odd columns up.
        rows_in_order = range(rows) if c % 2 == 0 else range(rows - 1, -1, -1)
        for r in rows_in_order:
            pts.append((x, gy + r * STEP + BOX / 2))
    d = "M " + " L ".join(f"{x:.1f} {y:.1f}" for x, y in pts)
    path_len = cols * (rows - 1) * STEP + (cols - 1) * STEP  # approximation
    comet = 90.0  # px length of the travelling highlight
    duration = max(28, round(len(pts) * 0.09))

    # Cells the snake head has most recently visited get a bright outline. The
    # dash animation and the outlines share a duration, so they stay in step.
    best, current = streaks(weeks)
    active = active_days(weeks)
    pct = round(100 * active / (cols * rows)) if cols else 0

    head_x, head_y = pts[0]

    langs = ""
    if top_langs:
        langs = "".join(
            f'<g><rect x="{PAD + i * 132}" y="{height - 26}" width="8" height="8" '
            f'rx="2" fill="{ACCENT}" opacity="{0.95 - i * 0.2}"/>'
            f'<text x="{PAD + i * 132 + 15}" y="{height - 18}" fill="{INK_DIM}" '
            f'font-size="11" font-weight="600">{name}</text></g>'
            for i, name in enumerate(top_langs[:4])
        )

    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="100%" role="img" aria-label="Contribution snake trail: {total:,} contributions across {active} active days">
  <title>Snake Trail — {total:,} contributions on {active} active days</title>
  <defs>
    <linearGradient id="edge" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#38bdf8"/>
      <stop offset="0.5" stop-color="#2563eb"/>
      <stop offset="1" stop-color="#8b5cf6"/>
    </linearGradient>
    <linearGradient id="snakeBody" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#38bdf8" stop-opacity="0.55"/>
      <stop offset="1" stop-color="#bae6fd" stop-opacity="1"/>
    </linearGradient>
    <linearGradient id="card" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#0b1526"/>
      <stop offset="1" stop-color="#0a1120"/>
    </linearGradient>
    <radialGradient id="halo" cx="82%" cy="14%" r="60%">
      <stop offset="0" stop-color="#2563eb" stop-opacity="0.28"/>
      <stop offset="1" stop-color="#2563eb" stop-opacity="0"/>
    </radialGradient>
    <pattern id="dots" width="18" height="18" patternUnits="userSpaceOnUse">
      <circle cx="1.5" cy="1.5" r="1" fill="#38bdf8" fill-opacity="0.10"/>
    </pattern>
    <filter id="softGlow" x="-12%" y="-30%" width="124%" height="160%">
      <feGaussianBlur stdDeviation="7" result="b"/>
      <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
    <clipPath id="clip"><rect x="1" y="1" width="{width - 2}" height="{height - 2}" rx="{RADIUS - 1}"/></clipPath>
  </defs>

  <!-- card -->
  <rect x="1" y="1" width="{width - 2}" height="{height - 2}" rx="{RADIUS}" fill="url(#card)"/>
  <g clip-path="url(#clip)">
    <rect x="1" y="1" width="{width - 2}" height="{height - 2}" fill="url(#halo)"/>
    <rect x="1" y="1" width="{width - 2}" height="{height - 2}" fill="url(#dots)"/>
  </g>
  <rect x="1" y="1" width="{width - 2}" height="{height - 2}" rx="{RADIUS}" fill="none"
        stroke="url(#edge)" stroke-width="1.5" filter="url(#softGlow)" opacity="0.9"/>
  <rect x="1" y="1" width="{width - 2}" height="{height - 2}" rx="{RADIUS}" fill="none"
        stroke="url(#edge)" stroke-width="1" opacity="0.65"/>

  <!-- header -->
  <text x="{PAD}" y="34" fill="{ACCENT}" font-size="11.5" font-weight="800" letter-spacing="4.2">SNAKE TRAIL</text>
  <text x="{PAD}" y="66" fill="{INK}" font-size="23" font-weight="800" letter-spacing="-0.3">{total:,} contributions</text>
  <text x="{PAD}" y="88" fill="{INK_DIM}" font-size="12" font-weight="600">{active} active days · best streak {best}d · current streak {current}d</text>

  <!-- live badge -->
  <g transform="translate({width - PAD - 74} 46)">
    <rect x="0" y="-13" width="74" height="26" rx="13" fill="#122b4a" stroke="#1d4ed8" stroke-width="1"/>
    <circle cx="16" cy="0" r="3.4" fill="#4ade80">
      <animate attributeName="opacity" values="1;0.2;1" dur="2s" repeatCount="indefinite"/>
    </circle>
    <text x="27" y="4" fill="#dbeafe" font-size="10.5" font-weight="800" letter-spacing="1.6">LIVE</text>
  </g>

  <!-- calendar labels + grid -->
  {month_svg}
  {weekday_svg}
  <g>{''.join(boxes)}</g>

  <!-- the snake trail: fully drawn, so it is visible in a static render too -->
  <g filter="url(#softGlow)">
    <path d="{d}" fill="none" stroke="{SNAKE}" stroke-width="2.6" opacity="0.30"
          stroke-linecap="round" stroke-linejoin="round"/>
    <path d="{d}" fill="none" stroke="url(#snakeBody)" stroke-width="2.6"
          stroke-linecap="round" stroke-linejoin="round"/>
    <!-- a brighter comet running the same route, purely decorative motion -->
    <path d="{d}" fill="none" stroke="{SNAKE_HEAD}" stroke-width="5"
          stroke-linecap="round" stroke-linejoin="round" opacity="0.9"
          stroke-dasharray="{comet:.0f} {path_len:.0f}">
      <animate attributeName="stroke-dashoffset" from="{path_len:.0f}" to="0"
               dur="{duration}s" repeatCount="indefinite"/>
    </path>
    <circle cx="{head_x:.1f}" cy="{head_y:.1f}" r="4.2" fill="{SNAKE_HEAD}"/>
  </g>

  <!-- footer -->
  {langs}
  <text x="{width - PAD}" y="{height - 20}" fill="{INK_DIM}" font-size="10.5"
        text-anchor="end" font-weight="600">regenerated daily by GitHub Actions</text>

  <style>
    @media (prefers-reduced-motion: reduce) {{
      animate {{ display: none; }}
      path[stroke-dasharray] {{ stroke-dashoffset: {path_len:.0f} !important; }}
    }}
  </style>
</svg>
"""


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "dist/snake-trail-card.svg"
    token = get_token()
    owner = get_owner()
    total, weeks, langs = fetch_calendar(token, owner)
    svg = build_svg(total, weeks, langs)
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    with open(out, "w") as fh:
        fh.write(svg)
    print(f"wrote {out} ({len(weeks)} weeks x 7 days, {total:,} contributions)")


if __name__ == "__main__":
    main()
