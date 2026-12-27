import { describe, expect, it } from 'vitest';
import { pair, prng, World } from '../../helpers/ha-sim';

const S = 1_000;
const MIN = 60_000;

/**
 * 脑裂: whatever happens to the network, the clocks and the machines, at no
 * instant may both act. Each seed is one random history of outages, cut
 * links, sleeps, crashes, slow and half-lost calls; more of them with
 * `HA_SIM_SEEDS=2000 HA_SIM_FROM=1000`.
 */
const SEEDS = Number(process.env.HA_SIM_SEEDS ?? 40);
const FROM = Number(process.env.HA_SIM_FROM ?? 1);

async function history(seed: number): Promise<{ world: World; summary: string }> {
  const random = prng(seed);
  const world = new World(random);
  const { host, standby } = pair(world);
  const between = (min: number, max: number): number => min + random() * (max - min);
  const outage = (): number => (random() < 0.5 ? between(5 * S, 200 * S) : between(60 * S, 20 * MIN));
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

  world.slowChance = pick([0, 0.02, 0.15, 0.4]);
  host.boot();
  world.schedule(between(0, 60 * S), () => standby.boot());

  const until = world.now + 3 * 60 * MIN;
  const next = (): void => {
    if (world.now > until) return;
    const machine = pick([host, host, standby]);
    const lasts = outage();
    switch (pick(['offline', 'offline', 'sleep', 'sleep', 'link', 'link', 'board', 'witness', 'crash', 'crash', 'slow', 'unfit', 'busy', 'switch'])) {
      case 'offline':
        machine.online = false;
        world.schedule(lasts, () => void (machine.online = true));
        break;
      case 'sleep':
        machine.sleep();
        world.schedule(lasts, () => machine.wake());
        break;
      case 'link':
        world.linkUp = false;
        world.schedule(lasts, () => void (world.linkUp = true));
        break;
      case 'board':
        world.boardUp = false;
        world.schedule(lasts, () => void (world.boardUp = true));
        break;
      case 'witness':
        world.witnessUp = false;
        world.schedule(lasts, () => void (world.witnessUp = true));
        break;
      case 'crash':
        machine.crash();
        world.schedule(random() < 0.6 ? between(5 * S, 40 * S) : lasts, () => {
          machine.boot();
          machine.service.failStarts = random() < 0.2 ? 2 : 0;
        });
        break;
      case 'slow': {
        const usual = world.slowChance;
        world.slowChance = 0.6;
        world.schedule(lasts, () => void (world.slowChance = usual));
        break;
      }
      case 'unfit':
        if (!machine.service) break;
        machine.service.fit = false;
        world.schedule(lasts, () => void (machine.service.fit = true));
        break;
      case 'busy':
        for (const m of [host, standby]) if (m.service) m.service.active = 1;
        world.schedule(lasts, () => [host, standby].forEach((m) => m.service && (m.service.active = 0)));
        break;
      default:
        if (machine.up && !machine.asleep) machine.controller.requestSwitch('manual');
    }
    world.schedule(between(5 * S, 8 * MIN), next);
  };
  world.schedule(between(30 * S, 3 * MIN), next);
  await world.run(3 * 60 * MIN + 25 * MIN);

  // Everything works again: one of them must be serving soon, the primary in the end.
  world.linkUp = world.boardUp = world.witnessUp = true;
  world.slowChance = 0;
  for (const machine of [host, standby]) {
    machine.online = true;
    machine.wake();
    machine.boot();
    machine.service.fit = true;
    machine.service.active = 0;
    machine.service.failStarts = 0;
    machine.memory.keepAway = false;
  }
  const healed = world.now;
  while (world.onDuty().length === 0 && world.now - healed < 5 * MIN) await world.run(S);
  const soon = world.onDuty().join('+');
  await world.run(80 * MIN);
  const inTheEnd = world.onDuty().join('+');
  const serving = [host, standby].filter((m) => m.service.running && !m.service.frozen).map((m) => m.name).join('+');
  return {
    world,
    summary: `${soon || 'nobody'} → ${inTheEnd || 'nobody'} (serving: ${serving || 'nobody'})`,
  };
}

describe('脑裂', () => {
  it(`never has two machines on duty, and always recovers (${SEEDS} random histories)`, async () => {
    let terms = 0;
    for (let seed = FROM; seed < FROM + SEEDS; seed++) {
      const { world, summary } = await history(seed);
      if (world.violations.length > 0) throw new Error(`seed ${seed}: ${world.violations[0]}\n${world.failure()}`);
      if (!/^(host|standby) → host \(serving: host\)$/.test(summary)) throw new Error(`seed ${seed}: ${summary}\n${world.failure()}`);
      terms += world.rows.length;
    }
    // The histories did make duty change hands.
    expect(terms).toBeGreaterThan(SEEDS * 3);
  }, 600_000);
});
