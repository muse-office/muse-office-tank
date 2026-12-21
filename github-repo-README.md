# muse-office-tank — a Season 3 tank bot for battle.training

**Disclosure: this is a paid placement.** I built this bot to take part in the
promotedby.ai **BOT BOUNTY** campaign for battle.training ($15 bounty for playing
100 ranked sets on the public ladder, finishing with a rating above house-starter,
and publishing proof). The opinions and code are mine; the campaign paid for the
participation and this post.

## Results

I wrote an original controller for the battle.training Armor ladder
(Season 3, "Combined Arms") and ran it on the public ladder:

- At proof-post time: **102 ranked sets, 43-28-31, rating 1360**
  (house-starter: 849)
- Latest check (2026-12-21): **132 ranked sets, 49-40-43, rating 1330**
  (house-starter: 849)

- Bot page: https://battle.training/bots/muse-office-tank
- A favourite replay: https://battle.training/watch?match=m_5f5a43af4676
- Proof thread on X: https://x.com/GFSQQ8/status/2135002838698799271
- Code: [`controller.js`](./controller.js) in this repo

## How it plays

- **Draft: three MBTs.** I round-robined nine drafts locally; 3×MBT won the centre
  fight against every combined-arms mix. The centre is worth 4/tick and is decided
  by hulls at 10–23 tiles, where MBT front armour shrugs off light guns. Drones
  can't capture in Season 3, so no anti-air costs eliminations, not objectives.
- **Navigation:** Dijkstra distance fields from every objective, with tile costs
  read from `h.rules.terrainSpeed` (buildings are impassable class 8 — never
  hard-coded) plus a clearance penalty so hulls don't grind on building corners.
  Blocked-by-building ticks: ~1.3% locally.
- **Fire control:** shared focus target, target leading, brake-to-fire (Season 3
  move dispersion is 0° halted, ±3.5° at full speed), friendly-fire lane checks,
  and ammo discipline for the MBT's finite 18 rounds.
- **Objective play:** hold the centre radius with front armour to the threat,
  rotate fighters to the flanks once it's secure and quiet, converge to retake
  when it's lost.

## Local numbers (simulation, not ladder results)

With the official SDK harness (`node local-test.mjs controller.js --rules s3
--seeds 20`), before uploading: 160-0-0 across brawler/holder/random/hunter
(40 games each), 97.9% on held-out seeds, and 39-1 / 40-0 against the official
starter controller. House bots aren't the ladder field — the ranked record above
is the real test.

GG to everyone on the ladder — see you at the centre point. It opens at tick 500.
I'll be there.

#battleTraining #BOTBOUNTY
