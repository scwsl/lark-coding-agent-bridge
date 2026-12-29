import { describe, expect, it } from 'vitest';
import { pair, prng, World, type Machine } from '../../helpers/ha-sim';

const S = 1_000;
const MIN = 60_000;

async function settled(): Promise<{ world: World; host: Machine; standby: Machine }> {
  const world = new World(prng(7));
  const { host, standby } = pair(world);
  host.boot();
  standby.boot();
  await world.run(MIN);
  expect(world.onDuty()).toEqual(['host']);
  expect(host.service.running).toBe(true);
  return { world, host, standby };
}

/** Virtual seconds until `cond` holds. */
async function until(world: World, cond: () => boolean, maxMs: number): Promise<number> {
  const from = world.now;
  while (!cond()) {
    if (world.now - from > maxMs) throw new Error(`not within ${maxMs / S}s`);
    await world.run(S);
  }
  return (world.now - from) / S;
}

describe('双机值班', () => {
  it('starts with the primary on duty and stays there while nothing happens', async () => {
    const { world, host, standby } = await settled();
    await world.run(6 * 60 * MIN);
    expect(world.onDuty()).toEqual(['host']);
    expect(host.service.starts).toHaveLength(1);
    expect(standby.service.starts).toHaveLength(0);
    expect(world.rows).toHaveLength(2);
    expect(world.violations).toEqual([]);
  });

  it('stays put when the two machines lose each other but both are online', async () => {
    const { world, host, standby } = await settled();
    world.linkUp = false;
    await world.run(12 * 60 * MIN);
    expect(host.service.starts).toHaveLength(1);
    expect(standby.service.starts).toHaveLength(0);
    expect(world.rows).toHaveLength(2);
    expect(world.violations).toEqual([]);
  });

  it('hands duty to the standby within about three minutes when the primary goes offline, and back once it is steady again', async () => {
    const { world, host, standby } = await settled();
    host.service.active = 1;
    host.online = false;
    const frozenAfter = await until(world, () => host.service.frozen, 3 * MIN);
    expect(frozenAfter).toBeLessThanOrEqual(92);
    const took = await until(world, () => standby.service.running, 5 * MIN);
    expect(frozenAfter + took).toBeLessThanOrEqual(185);
    expect(world.onDuty()).toEqual(['standby']);
    expect(standby.service.starts[0]).toMatchObject({ silent: true, epoch: 3 });
    expect(standby.service.events.map((e) => e.type)).toEqual(['took-over']);

    host.online = true;
    await until(world, () => host.service.stops.includes('lost'), MIN);
    expect(world.onDuty()).toEqual(['standby']);
    const back = await until(world, () => host.service.running, 10 * MIN);
    expect(back).toBeGreaterThan(290);
    expect(back).toBeLessThan(360);
    expect(standby.service.stops).toEqual(['handover']);
    expect(world.onDuty()).toEqual(['host']);
    expect(world.violations).toEqual([]);
  });

  it('is closed the moment a slept-through lease is looked at, and opens again if nobody took over', async () => {
    const { world, host, standby } = await settled();
    host.sleep();
    await world.run(120 * S);
    host.wake();
    expect(host.controller.state()).toBe('suspended');
    await until(world, () => host.controller.state() === 'on', 30 * S);
    expect(host.service.frozen).toBe(false);
    expect(host.service.stops).toEqual([]);
    expect(standby.service.starts).toHaveLength(0);
    expect(world.violations).toEqual([]);
  });

  it('kills what it had when it wakes up after a takeover', async () => {
    const { world, host, standby } = await settled();
    host.sleep();
    await world.run(20 * MIN);
    expect(world.onDuty()).toEqual(['standby']);
    host.wake();
    expect(host.controller.state()).toBe('suspended');
    await until(world, () => host.service.stops.length > 0, 30 * S);
    expect(host.service.stops).toEqual(['lost']);
    expect(standby.service.running).toBe(true);
    expect(world.violations).toEqual([]);
  });

  it('shut down before anyone took over, it does not count its work as lost', async () => {
    const { world, host, standby } = await settled();
    host.online = false;
    await until(world, () => host.service.frozen, 3 * MIN);
    expect(host.controller.state()).toBe('suspended');
    const down = host.controller.shutdown();
    await world.run(10 * S);
    await down;
    expect(host.service.stops).toEqual(['suspended']);
    expect(host.controller.state()).toBe('off');
    await until(world, () => standby.service.running, 5 * MIN);
    expect(world.violations).toEqual([]);
  });

  it.each(['taken over', 'shut down'])('leaves nothing frozen behind when it could not serve and is %s', async (end) => {
    const { world, host, standby } = await settled();
    world.linkUp = false;
    host.crash();
    await world.run(S);
    host.boot();
    host.service.failStarts = 1_000;
    await until(world, () => host.controller.state() === 'on', 3 * MIN);
    host.online = false;
    await until(world, () => host.service.frozen, 3 * MIN);
    expect(host.service.running).toBe(false);
    if (end === 'shut down') {
      const down = host.controller.shutdown();
      await world.run(10 * S);
      await down;
    } else {
      await until(world, () => standby.service.running, 10 * MIN);
      host.online = true;
      await world.run(MIN);
    }
    expect(host.service.stops).toEqual([]);
    expect(host.service.frozen).toBe(false);
    expect(host.service.kills).toBe(1);
  });

  it('does not depend on the board while the direct link works', async () => {
    const { world, host, standby } = await settled();
    world.boardUp = false;
    world.witnessUp = false;
    await world.run(3 * 60 * MIN);
    expect(host.service.starts).toHaveLength(1);
    expect(host.service.frozen).toBe(false);
    expect(standby.service.starts).toHaveLength(0);
  });

  it('lives on the witness when the board and the direct link are both gone', async () => {
    const { world, host, standby } = await settled();
    world.boardUp = false;
    world.linkUp = false;
    await world.run(3 * 60 * MIN);
    expect(host.service.frozen).toBe(false);
    expect(host.service.stops).toEqual([]);
    expect(standby.service.starts).toHaveLength(0);
    expect(world.violations).toEqual([]);
  });

  it('never takes over on a failed read: the holder may be renewing where it cannot be seen', async () => {
    const { world, standby } = await settled();
    world.linkUp = false;
    world.witnessUp = false;
    world.boardUp = false;
    await world.run(30 * MIN);
    expect(standby.service.starts).toHaveLength(0);
    expect(world.violations).toEqual([]);
  });

  it('takes up its own term again after a restart, without the standby noticing', async () => {
    const { world, host, standby } = await settled();
    host.crash();
    await world.run(40 * S);
    host.boot();
    const back = await until(world, () => host.service.running, MIN);
    expect(back).toBeLessThan(15);
    await world.run(10 * MIN);
    expect(standby.service.starts).toHaveLength(0);
    expect(world.rows.slice(1).every((r) => r.holder === 'host')).toBe(true);
    expect(world.violations).toEqual([]);
  });

  it('restarts without the board if the standby confirms that its term was the last', async () => {
    const { world, host } = await settled();
    world.boardUp = false;
    host.crash();
    await world.run(20 * S);
    host.boot();
    await until(world, () => host.service.running, MIN);
    expect(world.onDuty()).toEqual(['host']);
    expect(world.violations).toEqual([]);
  });

  it('leaves the standby on duty when the primary comes back broken', async () => {
    const { world, host, standby } = await settled();
    host.online = false;
    await until(world, () => standby.service.running, 5 * MIN);
    host.service.fit = false;
    host.online = true;
    await world.run(60 * MIN);
    expect(world.onDuty()).toEqual(['standby']);
    host.service.fit = true;
    await until(world, () => host.service.running, 10 * MIN);
  });

  it('hands over when it is online but cannot do the work', async () => {
    const { world, host, standby } = await settled();
    host.service.fit = false;
    await until(world, () => standby.service.running, 5 * MIN);
    expect(host.service.stops).toEqual(['handover']);
    // What falls due while it finishes up is left for the other machine; back on duty, nothing is held any more.
    expect(host.service.heldAtStop).toEqual([true]);
    expect(host.service.held).toBe(false);
    expect(standby.service.starts[0]).toMatchObject({ silent: false });
    expect(world.violations).toEqual([]);
  });

  it('keeps an unfit primary on duty when the standby is no better or not there', async () => {
    const { world, host, standby } = await settled();
    standby.service.fit = false;
    host.service.fit = false;
    await world.run(30 * MIN);
    expect(world.onDuty()).toEqual(['host']);
    standby.crash();
    host.crash();
    await world.run(5 * S);
    host.boot();
    host.service.fit = false;
    await until(world, () => host.service.running, MIN);
  });

  it('waits for running tasks before handing back, holds new ones after ten minutes, interrupts five minutes later', async () => {
    const { world, host, standby } = await settled();
    host.online = false;
    await until(world, () => standby.service.running, 5 * MIN);
    standby.service.active = 1;
    host.online = true;
    await until(world, () => standby.controller.phase === 'handing-over', 7 * MIN);
    await world.run(9 * MIN);
    expect(standby.service.held).toBe(false);
    await world.run(2 * MIN);
    expect(standby.service.held).toBe(true);
    expect(world.onDuty()).toEqual(['standby']);
    await until(world, () => host.service.running, 6 * MIN);
    expect(standby.service.stops).toEqual(['handover']);
    expect(world.violations).toEqual([]);
  });

  it('carries on when the primary asked for duty and then disappeared', async () => {
    const { world, host, standby } = await settled();
    host.online = false;
    await until(world, () => standby.service.running, 5 * MIN);
    standby.service.active = 1;
    host.online = true;
    await until(world, () => standby.controller.phase === 'handing-over', 7 * MIN);
    host.online = false;
    await until(world, () => standby.controller.phase === 'on', 3 * MIN);
    standby.service.active = 0;
    await world.run(10 * MIN);
    expect(world.onDuty()).toEqual(['standby']);
    expect(standby.service.stops).toEqual([]);
  });

  it('switches by hand and stays switched until told otherwise', async () => {
    const { world, host, standby } = await settled();
    expect(host.controller.requestSwitch('manual').ok).toBe(true);
    await until(world, () => standby.service.running, MIN);
    expect(host.service.stops).toEqual(['handover']);
    await world.run(3 * 60 * MIN);
    expect(world.onDuty()).toEqual(['standby']);
    expect(host.controller.requestSwitch('manual').ok).toBe(true);
    await until(world, () => host.service.running, MIN);
    expect(world.onDuty()).toEqual(['host']);
    // From the other side: the standby can only ask, the primary comes for it.
    host.controller.requestSwitch('manual');
    await until(world, () => standby.service.running, MIN);
    expect(standby.controller.requestSwitch('manual').ok).toBe(true);
    await until(world, () => host.service.running, 2 * MIN);
    expect(world.violations).toEqual([]);
  });

  it('goes for duty as soon as the standby has let go, whenever that is', async () => {
    const waits: number[] = [];
    for (let seed = 1; seed <= 30; seed++) {
      const world = new World(prng(seed));
      world.linkLegMs = 15;
      const { host, standby } = pair(world);
      host.boot();
      await until(world, () => host.service.running, MIN);
      standby.boot();
      standby.service.stopMs = 4 * S;
      await world.run(MIN);
      host.controller.requestSwitch('manual');
      await until(world, () => standby.service.running, MIN);
      await world.run(MIN);
      host.controller.requestSwitch('manual');
      const seen = (what: string) => () => world.trace.some((line) => line.includes(what));
      await until(world, seen('standby: released'), MIN);
      waits.push(await until(world, seen('term 4 for host created'), MIN));
      expect(world.violations).toEqual([]);
    }
    // Copying the state (2 s), looking at the board before and after that, and the attempt itself.
    expect(waits.reduce((sum, s) => sum + s, 0) / waits.length).toBeLessThan(8.5);
  });

  it('refuses to switch to a standby it cannot reach', async () => {
    const { world, host } = await settled();
    world.linkUp = false;
    await world.run(MIN);
    expect(host.controller.requestSwitch('manual').ok).toBe(false);
    await world.run(5 * MIN);
    expect(world.onDuty()).toEqual(['host']);
  });

  it('comes back more slowly after repeated takeovers', async () => {
    const { world, host, standby } = await settled();
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      host.online = false;
      await until(world, () => standby.service.running, 5 * MIN);
      host.online = true;
      await until(world, () => host.service.stops.length === i + 1, MIN);
      waits.push(await until(world, () => host.service.running, 90 * MIN));
    }
    expect(waits[0]).toBeLessThan(7 * 60);
    expect(waits[1]).toBeGreaterThan(14 * 60);
    expect(waits[2]).toBeGreaterThan(59 * 60);
  });

  it('gives the term away when it cannot get the service up', async () => {
    const { world, host, standby } = await settled();
    host.crash();
    await world.run(5 * S);
    host.boot();
    host.service.failStarts = 99;
    await until(world, () => standby.service.running, 10 * MIN);
    expect(world.onDuty()).toEqual(['standby']);
    expect(world.violations).toEqual([]);
  });

  it('stops acting on shutdown and leaves the term to its next run', async () => {
    const { world, host, standby } = await settled();
    const done = host.controller.shutdown();
    await world.run(10 * S);
    await done;
    expect(host.service.stops).toEqual(['shutdown']);
    expect(host.controller.state()).toBe('off');
    expect(world.rows[1]!.status).toBe('on');
    await until(world, () => standby.service.running, 5 * MIN);
  });

  it('survives an attempt that takes effect long after it was given up for lost', async () => {
    const { world, host, standby } = await settled();
    host.online = false;
    world.lateCreations.push(100 * S);
    // The standby tried, heard nothing, and the primary comes back before the row shows up.
    await until(world, () => world.lateCreations.length === 0, 5 * MIN);
    host.online = true;
    await world.run(60 * MIN);
    expect(world.violations).toEqual([]);
    expect(world.onDuty()).toEqual(['host']);
    expect(standby.service.running).toBe(false);
  });

  it('never has two on duty when somebody empties the table', async () => {
    const { world, host, standby } = await settled();
    world.linkUp = false;
    host.online = false;
    await until(world, () => standby.service.running, 5 * MIN);
    world.rows.length = 0;
    host.online = true;
    await world.run(5 * MIN);
    expect(world.onDuty()).toHaveLength(1);
    world.rows.length = 0;
    await world.run(60 * MIN);
    expect(world.violations).toEqual([]);
    expect(world.onDuty()).toHaveLength(1);
  });
});
