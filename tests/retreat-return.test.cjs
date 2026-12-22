"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

// Keep navigation, operation dispatch and error handling real. The scene,
// Crimewatch, command service and operation store stay local to each case.
function extract(name, names, constants) {
  const base = "../integration/server/server/src/services/playerbots/playerBot";
  const source = fs.readFileSync(require.resolve(base + name + "Runtime"), "utf8").replaceAll("\r", "");
  const lines = source.split("\n").filter(line => constants.some(key => line.startsWith("const " + key + " =")));
  for (const key of names) {
    const start = source.search(new RegExp("^(async )?function " + key + "\\(", "m"));
    const end = source.indexOf("\n}", start);
    assert.ok(start >= 0 && end > start, key);
    lines.push(source.slice(start, end + 2));
  }
  return lines.join("\n");
}

const script = new vm.Script([
  extract("Operation", ["travelToStation", "advanceThreatRetreat", "requestThreatRetreat", "setMiningIncomingThreat",
    "simulateLocalHopFromSpace"],
    ["ACTIVE_STATUSES", "STEP_DELAY_MS", "TRAVEL_DELAY_MS", "DOCK_WARP_RANGE_METERS", "LOCAL_HOP_MS"]),
  extract("Space", ["getSpaceState", "getSurfaceDistanceBetweenEntities", "vectorDistance",
    "resolveInterdictionNavigation", "retreatStationAction", "warp", "dock", "describeError"],
    ["MIN_WARP_DISTANCE_METERS"]),
].join("\n"));

function fixture(meters, radius = 2000) {
  const calls = [];
  const station = { itemID: 60013471, kind: "station", solarSystemID: 77, radius, position: { x: 0, y: 0, z: 0 } };
  const bot = { characterID: 1, characterName: "Evacuee" };
  const session = { ...bot, solarsystemid: 77, _space: { simTimeMs: 100 } };
  const entity = { itemID: 101, radius: 100, position: { x: radius + 100 + meters, y: 0, z: 0 } };
  const operation = { ...bot, kind: "threat-retreat", status: "active",
    threatRetreat: { destinationStationID: station.itemID, attackerEntityID: 21, reason: "combat: out of ammunition" } };
  const character = { solarSystemID: 77 };
  const scene = {
    now: 500, expires: 0, checks: [],
    getCurrentSimTimeMs: () => scene.now,
    getShipEntityForSession: () => entity,
    getEntityByID: id => id === station.itemID ? station : null,
    hasQueuedMovementChange: () => !!scene.queued,
  };
  const reject = name => { throw Object.assign(Error("wrapped"), { machoErrorResponse: { name } }); };
  class Commands {
    Handle_CmdWarpToStuff([, id]) {
      calls.push(["warp", id]);
      if (scene.refuseWarp || entity.position.x - station.radius - 2 * entity.radius < 150000) reject("CustomNotify");
    }
    Handle_CmdDock([id]) {
      calls.push(["dock", id]);
      if (scene.refuseDock) reject("DockingRequestDenied");
      if (entity.position.x - station.radius - entity.radius > 2500) {
        entity.dockingTargetID = id;
        reject("DockingApproach");
      }
      if (scene.now < scene.expires) reject("DockingRequestDenied");
      entity.pendingDock = { stationID: id };
    }
  }
  const noop = () => {};
  const c = {
    normalizePositiveID: Number, normalizePositiveInteger: Number,
    getCharacterRecord: () => character, readCharacterRecord: () => character, stationSystemID: () => 77,
    getActorSession: () => session, isDockedSession: () => false, getTasks: () => null,
    actorSessions: new Map([[bot.characterID, session]]), spaceRuntime: { getSceneForSession: () => scene },
    ensureActorInSpace: () => ({ session, scene, entity }), getSpace: () => c,
    distance: (a, b) => Math.abs(a.x - b.x), worldData: { getStationByID: () => station },
    isUserErrorMachoError: Boolean, getMachoUserErrorMessage: error => error.name,
    resolveBotByID: () => bot, getOperation: () => operation,
    queueInterruption: () => { calls.push(["interrupt"]); return true; },
    interruptions: { hasPending: () => !!scene.pending },
    saveOperation: noop, clearRouteTask: noop, wakeThreatenedBot: noop, stopMining: noop,
    findThreatEvacuationStation: () => station.itemID, minerEvacuationStation: () => station.itemID,
    record: noop, process: { env: {} }, getActorSpace: () => ({ scene, entity, session }),
    log: { info: noop }, repairShipInStation: noop,
    finishDurable: op => { op.status = "completed"; return { done: true }; },
    OPERATION_STORE: { save: noop, block(op, status, message) {
      Object.assign(op, { status, lastError: message });
      return { done: true };
    } },
    require(path) {
      if (path === "../ship/beyonceService") return Commands;
      if (path === "../../space/runtime/destinyMovementEngine") return {
        getStationWarpTargetPosition: target => target.position,
        getWarpStopDistanceForTarget: (ship, target) => target.radius + ship.radius * 2,
      };
      if (path === "../../space/modules/hostileModuleRuntime") return { getEntityWarpScrambleStatus: () => scene.tackle };
      if (path === "../../space/runtime/stationDockingGeometry") return {
        canShipDockAtStation: (ship, target) => ship.position.x - ship.radius - target.radius <= 2500,
      };
      if (path === "../security/crimewatchState") return { hasActiveWeaponTimer(id, at) {
        scene.checks.push([id, at]);
        return scene.expires > at;
      } };
      if (path === "./playerBotRearmRuntime") return { rearm: () => ({ needed: false }) };
      if (path === "./playerBotFidelityRuntime") return { shouldSimulate: () => scene.quiet };
      if (path === "../../space/transitions") return {
        jumpSessionToStation(session, id) { calls.push(["simulate", id]); return { success: true }; },
      };
      if (path === "./playerBotCombatRuntime") return {
        getControlledDrones: () => [],
        requestSafeRetreat(op, bot, reason) {
          Object.assign(op, { stage: "return", withdrawRequested: true, withdrawReason: reason });
        },
      };
      assert.fail(path);
    },
  };
  script.runInNewContext(c);
  const step = () => operation.threatRetreat && !["combat", "mine"].includes(operation.kind)
    ? c.advanceThreatRetreat(operation, bot)
    : c.travelToStation(operation, bot, station.itemID);
  return { calls, scene, operation, station, character, entity, step, c };
}

test("retreat flies the final leg once and completes only after docking", async () => {
  const { calls, entity, station, operation, step, character } = fixture(85000);
  for (let i = 0; i < 4; i++) assert.ok((await step()).delayMs >= 5000);
  assert.deepEqual(calls, [["dock", station.itemID]]);
  assert.equal(operation.status, "active");
  entity.position.x = station.radius + entity.radius;
  await step();
  assert.ok(entity.pendingDock);
  await step();
  assert.equal(calls.length, 2);
  assert.equal(operation.status, "active");
  character.stationID = station.itemID;
  assert.ok((await step()).done);
  assert.equal(operation.status, "completed");
});

test("use the requested warp path at 50 and 150 km, including a large station", async () => {
  for (const radius of [2000, 200000]) {
    for (const meters of [49999, 50000, 50001, 149999, 150000, 150099, 150100, 150101, 250000]) {
      const { calls, step, station, operation } = fixture(meters, radius);
      await step();
      assert.deepEqual(calls, [[meters < 150100 ? "dock" : "warp", station.itemID]], String(meters));
      assert.equal(operation.status, "active");
    }
  }
});

test("weapon timer waits on scene time through renewal then uses normal docking", async () => {
  const { scene, calls, station, step, operation } = fixture(2000);
  scene.expires = 60500;
  for (const now of [500, 25500, 60500, 85499]) {
    scene.now = now;
    if (now === 25500) scene.expires = now + 60000;
    const result = await step();
    assert.equal(operation.status, "active");
    assert.ok(result.delayMs >= 5000 && result.delayMs <= 30000);
    assert.deepEqual(calls, []);
  }
  scene.now = scene.expires;
  await step();
  assert.deepEqual(calls, [["dock", station.itemID]]);
  assert.deepEqual(scene.checks, [500, 25500, 60500, 85499, 85500].map(now => [1, now]));
});

test("combat and mining evacuation keep moving until in range, even with a timer", async () => {
  for (const props of [{ kind: "combat", emergencyRetreat: true }, { kind: "mine", incomingThreat: { action: "retreat" } }]) {
    const { scene, station, calls, operation, entity, step } = fixture(90000);
    delete operation.threatRetreat;
    Object.assign(operation, props, { stage: "return" });
    scene.expires = 90000;
    await step();
    entity.position.x = station.radius + entity.radius;
    await step();
    assert.deepEqual(calls, [["dock", station.itemID]]);
    assert.equal(operation.status, "active");
  }
});

test("queued movement, accepted docking and scramble cannot be overwritten", async () => {
  const { scene, entity, calls, step } = fixture(85000);
  scene.queued = true;
  await step();
  scene.queued = false;
  entity.pendingDock = { stationID: 7 };
  await step();
  delete entity.pendingDock;
  scene.tackle = 1;
  assert.ok((await step()).escapeBlocked);
  assert.deepEqual(calls, []);
});

test("bubble obstruction, unrelated warp failures and dock denials still block", async () => {
  for (const [meters, props, reason] of [
    [85000, { getInterdictionVolumes: () => ({ resolveWarpOutcome: () => ({ disruptorID: 99 }) }) }, /interdiction/],
    [200000, { refuseWarp: true }, /CustomNotify/],
    [2000, { refuseDock: true }, /DockingRequestDenied/],
  ]) {
    const { scene, operation, step, calls } = fixture(meters);
    Object.assign(scene, props);
    await step();
    assert.equal(operation.status, "blocked");
    assert.match(operation.lastError, reason);
    assert.ok(calls.length <= 1);
  }
});

test("ordinary return keeps the original 50 km cutoff and refusal semantics", async () => {
  for (const meters of [2000, 85000]) {
    const { scene, operation, step, calls } = fixture(meters);
    delete operation.threatRetreat;
    Object.assign(operation, { kind: "combat", stage: "return", emergencyRetreat: false });
    scene.expires = 90000;
    await step();
    assert.equal(operation.status, "blocked");
    assert.equal(calls[0][0], meters > 50000 ? "warp" : "dock");
    assert.deepEqual(scene.checks, []);
  }
});

test("duplicate evacuation requests do not keep preempting an active retreat", () => {
  const { c, calls, operation } = fixture(85000);
  c.requestThreatRetreat(1, 21, "combat: out of ammunition");
  assert.deepEqual(calls, []);
  operation.status = "blocked";
  c.requestThreatRetreat(1, 21, "combat: out of ammunition");
  assert.deepEqual(calls, [["interrupt"]]);
});

test("combat only coalesces an identical committed evacuation with a destination", () => {
  const { c, scene, calls, operation, station } = fixture(85000);
  delete operation.threatRetreat;
  Object.assign(operation, { kind: "combat", stage: "return", emergencyRetreat: true,
    withdrawRequested: true, withdrawReason: "Incoming aggression from 21; dry." });
  c.requestThreatRetreat(1, 21, "dry");
  assert.equal(calls.length, 1);
  operation.homeStationID = station.itemID;
  c.requestThreatRetreat(1, 21, "dry");
  assert.equal(calls.length, 1);
  c.requestThreatRetreat(1, 22, "dry");
  c.requestThreatRetreat(1, 21, "damaged");
  scene.pending = true;
  c.requestThreatRetreat(1, 21, "dry");
  assert.equal(calls.length, 4);
});

for (const kind of ["combat", "mine"]) {
  test(kind + " still applies a repeated threat after reactivation from blocked or review", async () => {
    for (const status of ["blocked", "review"]) {
      const { c, operation, station, step, calls } = fixture(2000);
      delete operation.threatRetreat;
      Object.assign(operation, { kind, status, stage: "outbound" });
      c.queueInterruption = () => false; // Applying the delivered mailbox intent.
      c.requestThreatRetreat(1, 21, "dry");
      assert.equal(operation.status, "active");
      assert.equal(operation.threatRetreat.resumeStatus, status);
      assert.equal(operation.kind, kind);
      c.requestThreatRetreat(1, 21, "dry");
      assert.equal(operation.stage, "return");
      if (kind === "combat") {
        assert.equal(operation.emergencyRetreat, true);
        assert.equal(operation.homeStationID, station.itemID);
      } else {
        assert.equal(operation.incomingThreat.action, "retreat");
        assert.equal(operation.threatReturnStationID, station.itemID);
      }
      await step();
      assert.deepEqual(calls, [["dock", station.itemID]]);
    }
  });
}

test("a leftover generic retreat marker does not turn ordinary combat or mining travel into evacuation", async () => {
  for (const kind of ["combat", "mine"]) {
    const { operation, step, station, calls } = fixture(85000);
    Object.assign(operation, { kind, stage: "return" });
    await step();
    assert.deepEqual(calls, [["warp", station.itemID]]);
    assert.equal(operation.status, "blocked");
  }
});

test("unwatched emergency combat returns retain quiet travel after the weapons timer expires", async () => {
  const { operation, step, station, scene, calls } = fixture(2000);
  delete operation.threatRetreat;
  Object.assign(operation, { kind: "combat", stage: "return", emergencyRetreat: true });
  scene.quiet = true;
  scene.expires = 60000;
  assert.ok((await step()).delayMs >= 5000);
  assert.deepEqual(calls, []);
  scene.now = scene.expires;
  assert.equal((await step()).delayMs, 30000);
  assert.deepEqual(calls, [["simulate", station.itemID]]);
});

test("unwatched combat can simulate long returns and ordinary hops keep their original rules", async () => {
  for (const emergencyRetreat of [true, false]) {
    const { operation, step, station, scene, calls } = fixture(250000);
    delete operation.threatRetreat;
    Object.assign(operation, { kind: "combat", stage: "return", emergencyRetreat });
    scene.quiet = true;
    scene.expires = emergencyRetreat ? 0 : 60000;
    assert.equal((await step()).delayMs, 30000);
    assert.deepEqual(calls, [["simulate", station.itemID]]);
    assert.equal(scene.checks.length, emergencyRetreat ? 1 : 0);
  }
});
