# Profile README update

Two files to copy into **`Anshurawat-tech/Anshurawat-tech`**, plus a preview.

I could not push these myself: this session's GitHub connection can **read** that
repo but is denied **write** on it (403 on `git push` and on the Contents API).
Writes to `DeviceTracker` work fine, so the restriction is per-repository.

| File here | Goes to | Action |
| --- | --- | --- |
| `README.md` | `README.md` | replace |
| `generate_snake_card.py` | `scripts/generate_snake_card.py` | replace |
| `preview-snake-trail-card.png` | — | preview only, do not commit |

## Apply it

```bash
git clone https://github.com/Anshurawat-tech/Anshurawat-tech.git
cd Anshurawat-tech
cp /path/to/profile-update/README.md .
cp /path/to/profile-update/generate_snake_card.py scripts/
git add README.md scripts/generate_snake_card.py
git commit -m "Add shipped projects to the profile, and rebuild the snake trail card"
git push
```

The push triggers the workflow, which regenerates the card on the `output`
branch. To force it immediately: **Actions → generate snake trail card → Run
workflow**. The README reads the card from
`raw.githubusercontent.com/.../output/snake-trail-card.svg`, so give it a minute
after the run finishes.

## What changed in the README

- **Added** FamilyCircle (`DeviceTracker`) and PhishGuard as the two shipped,
  deployed projects, each with what it actually does and a live-site link.
- **Removed** the `acm1` entry — that repo returns 404, so the profile was
  linking to a dead page.
- Moved DSA-PRACTISE and this profile into "Practice & foundations", so shipped
  work and practice no longer read as the same thing.
- Added Flask, PostgreSQL, GitHub Actions and Vercel to the tech list.
- Moved the snake card below the projects instead of between them.

## What was wrong with the snake card

The card looked blank in the middle because of a real bug, not just styling:

- **`stroke-dashoffset` started at the full path length**, which draws *zero*
  stroke. In a browser the dash animation starts immediately, so it looked fine
  live — but any static render (GitHub's image proxy, a screenshot, a
  reduced-motion client) showed an empty grid with no snake at all.
- The **skull sprite was 14×16px** on a ~1000px-wide card. It read as a smudge.
- `animateMotion` ran a dot along a **371-node path**, which was a lot of
  per-frame work for very little payoff.
- A row-by-row route rendered as **horizontal pinstripes**, not a snake.

Fixed by: drawing the trail unconditionally (only a comet highlight animates),
replacing the sprite with the trail itself plus a head dot, swapping
`animateMotion` for a cheap dash-offset animation behind a
`prefers-reduced-motion` guard, and routing the path column-by-column so it
actually winds.

Also added: month labels, Mon/Wed/Fri labels, active days and streak counts, a
language legend by byte share, and responsive sizing that drops the label
gutters below 40 columns so the grid stays usable on a phone.

## Verify the script before you commit

It is the exact script the workflow runs, so this is the real check:

```bash
GITHUB_TOKEN=$(gh auth token) python3 scripts/generate_snake_card.py /tmp/card.svg
```

It should print one line like:

```
wrote /tmp/card.svg (53 weeks x 7 days, 96 contributions)
```
