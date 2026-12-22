"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

// Execute the actual reaction, combat and mailbox modules together. Substitute
// the world, storage, timeouts and combat verdicts, never the withdrawal checks.
function fixture(env = {}) {
  const calls = [], timers = [];
  const bot = { characterID: 1, characterName: "Guard", corporationID: 8, specialty: "security" };
  const job = { ...bot, kind: "combat", mode: "security", status: "active", stage: "engage", homeStationID: 55 };
  const retreat = () => Object.assign(job, { stage: "return", emergencyRetreat: true });
  const session = { characterID: 9, solarsystemid2: 7, _space: {} };
  const ship = { itemID: 101, typeID: 20, position: { x: 0, y: 0, z: 0 } };
  const intruder = { itemID: 901, kind: "ship", session, position: { x: 500000, y: 0, z: 0 } };
  const scene = {
    systemID: 7, dynamicEntities: new Map([[901, intruder]]),
    getEntityByID: id => scene.dynamicEntities.get(id),
    getShipEntityForSession: () => intruder, getVisibleEntitiesForSession: () => [intruder],
  };
  const attached = { session: { ...bot, stationID: 0 }, entity: ship, scene };
  const state = { distanceTo: () => intruder.position.x, warpScrambleStatus: 0 };
  const space = {
    getActorSpace: () => attached, getActorSession: () => attached.session,
    getSpaceState: () => state, getBotPresenceInfo: () => ({ inSpace: true, solarSystemID: 7 }),
    inSpaceActors: () => new Map([[1, 7]]),
    warp: (_, id) => calls.push(["warp", id]), lockTarget: (_, id) => calls.push(["lock", id]),
  };
  const rows = new Map();
  const repo = {
    ensureTable() {}, flushRowsSync: () => ({ success: true }),
    read(table, path) {
      if (path === "/_playerBotOperation_1") return { success: true, data: { playerBotOperationRecord: job } };
      return { success: true, data: rows.get(path) };
    },
    write(table, path, value) { rows.set(path, value); return { success: true }; },
  };
  const drone = { itemID: 300, typeID: 51, kind: "drone", controllerID: 101, flagID: 87 };
  const bay = [];
  const modules = {
    "../../common/clone": { cloneValue: structuredClone },
    "../../gameStore/tableRepository": { createTableRepository: () => repo },
    "../../space/worldData": { getSolarSystemByID: () => ({ security: 0.2 }) },
    "../../space/runtime": { getSceneForSession: () => scene },
    "../../space/destiny/identity/interactionScope": { canEntitiesInteractLocally: () => true },
    "../character/characterState": { peekCharacterRecord: () => ({ corporationID: 10 }) },
    "../chat/sessionRegistry": { getSessions: () => [session] },
    "../fitting/liveFittingState": {
      getFittedModuleItems: () => job.noGuns ? [] : [{ itemID: 70, typeID: 700, flagID: 27 }],
      getTypeAttributeValue: () => 0, isEffectivelyOnlineModule: () => true,
      typeHasEffectName: (_, name) => name === "useMissiles", getLoadedChargeByFlag: () => null,
    },
    "../../space/combat/weaponDogma": { resolveWeaponFamily: () => "missileLauncher", isChargeOptionalTurretWeapon: () => false },
    "../inventory/itemStore": { peekItemById: () => ship, listContainerItems: () => bay, listCharacterItems: () => bay, ITEM_FLAGS: { DRONE_BAY: 87 } },
    "../inventory/itemTypeRegistry": { resolveItemByTypeID: () => ({ groupID: 100 }) },
    "../drone/droneRuntime": {
      commandReturnBay: () => calls.push(["recall"]),
      commandEngage: (_, ids, target) => calls.push(["drone", ids, target]),
      launchDronesForSession() { calls.push(["launch"]); if (!state.launchDenied) scene.dynamicEntities.set(drone.itemID, drone); },
    },
    "./playerBotInventoryRuntime": { unitsOf: () => 1 },
    "./playerBotRuntime": { getPlanningRoster: () => [bot], getBotByCharacterID: () => bot },
    "./playerBotTaskRuntime": { hasBlockingLease: () => false, getTask: () => null },
    "./playerBotSpaceRuntime": space,
    "./playerBotCombatRangeRuntime": { profile: () => ({ weapons: [], lockRange: 50000 }) },
    "./playerBotCombatFitRuntime": { buildCombatFitSnapshot: () => ({ fit: {} }) },
    "./playerBotEngagementPolicy": { decide: () => state.verdict || { action: "continue" } },
    "../../space/npc/pirateFactionPolicy": { PIRATE_FACTION_BY_FACTION_ID: {}, resolvePirateFactionForSystem: () => ({}) },
    "../corporation/corporationState": { getCorporationRecord: () => ({}) },
    "../security/crimewatchState": { isCharacterSuspect: () => !state.illegal, isCharacterCriminal: () => false, hasActiveLimitedEngagement: () => false },
    "../corporation/warRuntimeState": { areCharactersLegalWarOpponents: () => false },
    "../fleets/fleetRuntime": { getFleetForCharacter: () => null },
    "./playerBotLocalDefenseAdapter": { hasLiveAttack: () => false },
    "./playerBotLifeRuntime": { traits: () => ({ risk: 1 }) },
    "./playerBotGrievanceRuntime": { isHostileCorporation: () => true },
    "./playerBotTerritoryClaimsRuntime": { getClaims: () => ({}), systemsNearTerritory: () => new Set([2]) },
    "./playerBotFleetCommandRuntime": { _combatKit: { weaponModules: () => job.noGuns ? [] : [1], fireWeapons: (_, __, id) => { if (job.noGuns) return 0; calls.push(["fire", id]); return 1; } } },
    "./playerBotAutonomyRuntime": { async wakeIndustryCycleStep() { calls.push(["wake"]); } },
    "./playerBotLocalDefenseConfig": { get: () => ({ enabled: false }) },
  };
  function load(name, hooks = "", suffix = "Runtime") {
    const file = "./playerBot" + name + suffix;
    const source = fs.readFileSync(require.resolve("../integration/server/server/src/services/playerbots/" + file.slice(2)), "utf8");
    const mod = { exports: {} };
    new Function("require", "module", "setTimeout", "job", "process", source + "\n" + hooks)(
      key => modules[key] || {}, mod, callback => { timers.push(callback); return {}; }, job, { env });
    return modules[file] = mod.exports;
  }
  const mailbox = load("Interrupt");
  const ops = load("Operation", `
    saveOperation = saveOperationAsyncFlush = op => Object.assign(job, op);
    findThreatEvacuationStation = () => 55;
  `);
  load("FitTactics", "", "");
  const doctrines = load("FitDoctrines", "", "");
  load("CombatPolicy", "", "");
  const combat = load("Combat");
  const step = load("CombatStep");
  const fight = load("FightBack");
  const proactive = load("ProactiveEngage");
  const response = load("ThreatResponse");
  const hit = () => response.handleIncomingThreat({ characterID: 1, scene, attackerEntity: intruder },
    { corpHelp: { request() {} }, miningEscortRuntime: {}, logger: {} });
  const advance = () => combat.advanceCombat(job, bot, {
    space, record() {}, save() {}, travelToStation(_, __, id) { calls.push(["home", id]); return { delayMs: 5000 }; },
  });
  const security = load("SecurityCall");
  const gangs = load("Gang");
  return { security, gangs, doctrines, job, calls, timers, retreat, ops, fight, step, advance, proactive, hit, mailbox, bot, state, ship, intruder, scene, drone, bay };
}

test("intruders cannot pull an emergency return into pursuit or change its route", () => {
  const w = fixture();
  w.retreat();
  w.job.routeTaskID = "home";
  const before = structuredClone(w.job);
  assert.equal(w.fight.scanIntruders(), 0);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.job, before);
});

test("ordinary return can defend, emergency return overrides the 6 s cache and force", () => {
  const w = fixture();
  w.job.stage = "return";
  assert.equal(w.fight.scanIntruders(), 1);
  assert.equal(w.job.stage, "engage");
  assert.equal(w.job.defensiveResumeStage, "return");
  assert.deepEqual(w.calls[0], ["warp", 901]);
  assert.equal(w.fight.engage(w.bot, 901).refreshed, false);
  w.retreat();
  w.calls.length = 0;
  for (const force of [false, true]) assert.equal(w.fight.engage(w.bot, 901, { force }).engaged, false);
  assert.deepEqual(w.calls, []);
  w.job.emergencyRetreat = false;
  assert.equal(w.fight.engage(w.bot, 901, { force: true }).engaged, true);
  assert.deepEqual(w.calls, [["warp", 901]]);
});

test("a hit during withdrawal cannot reschedule, engage or change course", async () => {
  const w = fixture();
  w.retreat();
  assert.equal((await w.hit()).handled, true);
  assert.deepEqual(w.calls, []);
  assert.equal(w.job.stage, "return");
});

test("a queued retreat prevents pursuit and a fresh defense cannot cancel its owner again", () => {
  const w = fixture();
  const owner = w.mailbox.acquire(1, "combat");
  w.ops.requestThreatRetreat(1, 42, "unsafe");
  const pending = w.mailbox.pending(1);
  assert.equal(pending.pending.kind, "retreat");
  w.calls.length = 0;
  w.ops.setDefensiveCombatTarget(1, 901);
  assert.deepEqual(w.mailbox.pending(1), pending);
  assert.equal(w.fight.engage(w.bot, 901).engaged, false);
  assert.deepEqual(w.calls, []);
  w.mailbox.release(owner);
  assert.equal(w.ops.drainInterruptions(1), true);
  assert.equal(w.job.emergencyRetreat, true);
  assert.equal(w.job.stage, "return");
});

test("a stale queued engage is consumed without restarting or replacing the retreat", () => {
  const w = fixture();
  const owner = w.mailbox.acquire(1, "combat");
  w.ops.setDefensiveCombatTarget(1, 901);
  assert.equal(w.mailbox.pending(1).pending.kind, "engage");
  w.retreat();
  w.job.status = "holding";
  const before = structuredClone(w.job);
  w.calls.length = 0;
  w.mailbox.release(owner);
  assert.equal(w.ops.drainInterruptions(1), true);
  assert.equal(w.mailbox.hasPending(1), false);
  assert.deepEqual(w.job, before);
  assert.deepEqual(w.calls, []);
});

test("a combat step requesting withdrawal is never counted or cached as an engagement", () => {
  const w = fixture();
  w.state.verdict = { action: "withdraw", reason: "damaged" };
  const result = w.fight.engage(w.bot, 901, { force: true });
  assert.equal(w.job.stage, "return");
  assert.equal(result.engaged, false);
  w.job.emergencyRetreat = false;
  w.state.verdict = null;
  assert.equal(w.fight.engage(w.bot, 901).engaged, true);
  assert.deepEqual(w.calls.at(-1), ["warp", 901]);
});

test("an already scheduled lock follow-up rechecks withdrawal before chasing", () => {
  for (const withdraw of [false, true]) {
    const w = fixture();
    w.intruder.position.x = 1000;
    w.step.step(w.bot, 901);
    assert.equal(w.timers.length, 1);
    w.intruder.position.x = 500000;
    if (withdraw) w.retreat();
    w.calls.length = 0;
    w.timers.shift()();
    assert.deepEqual(w.calls, withdraw ? [] : [["warp", 901]]);
    assert.equal(w.timers.length, 0);
  }
});

test("proactive refresh forgets a withdrawing pilot and permits fresh engagement after recovery", () => {
  const w = fixture();
  w.intruder.position.x = 1000;
  assert.equal(w.proactive.sweep(), 1);
  w.retreat();
  w.job.defensiveTargetID = null;
  w.calls.length = 0;
  assert.equal(w.proactive.sweep(), 0);
  assert.equal(w.proactive.status().tracked, 0);
  assert.deepEqual(w.calls, []);
  assert.equal(w.job.stage, "return");
  w.job.emergencyRetreat = false;
  assert.equal(w.proactive.sweep(), 1);
});

for (const mode of ["deployed", "bay", "none"]) {
  test("warp scramble during return: " + mode + " drones, then resume the trip", async () => {
    const w = fixture();
    w.retreat();
    w.state.warpScrambleStatus = 1;
    w.ship.hostileModuleState = { incomingEffects: new Map([
      [1, { family: "warpScrambler", sourceBallID: 902, scrambleStrength: 2, rangeMultiplier: 1 }],
    ]) };
    w.scene.dynamicEntities.set(902, { itemID: 902, kind: "ship", npcEntityType: "npc", factionID: 500001 });
    if (mode === "deployed") w.scene.dynamicEntities.set(300, w.drone);
    if (mode === "bay") w.bay.push(w.drone);
    const result = await w.advance();
    assert.equal(result.delayMs, 5000);
    assert.deepEqual(w.calls, mode === "none" ? [] : [[mode === "bay" ? "launch" : "recall"], ["drone", [300], 902]]);
    assert.equal(w.job.stage, "return");
    w.state.warpScrambleStatus = 0;
    w.calls.length = 0;
    await w.advance();
    assert.deepEqual(w.calls, mode === "none" ? [["home", 55]] : [["recall"], ["home", 55]]);
  });
}

test("a gunboat under attack can still fire at its legal warp disruptor without pursuing or switching jobs", async () => {
  for (const variant of ["attacker", "other", "illegal", "released", "web", "far", "zero-range", "zero-strength", "disabled", "hurt", "busy"]) {
    const w = fixture(variant === "disabled" ? { EVEJS_PLAYER_BOTS_FIGHT_BACK: "0" } : {});
    w.retreat();
    w.state.busy = variant === "busy";
    if (variant === "hurt") w.ship.conditionState = { shieldCharge: 0, armorDamage: 1, damage: 0.9 };
    w.intruder.position.x = variant === "far" ? 500000 : 10000;
    w.ship.lockedTargets = new Map([[901, {}]]);
    w.state.illegal = variant === "illegal";
    w.state.warpScrambleStatus = variant === "released" ? 0 : 1;
    w.ship.hostileModuleState = { incomingEffects: new Map([
      [1, { family: variant === "web" ? "web" : "warpDisruptor", sourceBallID: variant === "other" ? 900 : 901,
        rangeMultiplier: variant === "zero-range" ? 0 : 1, scrambleStrength: variant === "zero-strength" ? 0 : 1 }],
    ]) };
    const before = structuredClone(w.job);
    await w.hit();
    assert.deepEqual(w.calls.filter(c => c[0] === "fire"), variant === "attacker" ? [["fire", 901]] : [], variant);
    assert.deepEqual(w.calls.filter(c => c[0] !== "fire"), [], variant);
    assert.deepEqual(w.job, before);
    assert.equal(w.timers.length, 0);
  }
});

test("a fresh lock during escape never follows a released tackler or schedules pursuit", async () => {
  const w = fixture();
  w.retreat();
  w.intruder.position.x = 5000;
  w.state.warpScrambleStatus = 2;
  w.ship.hostileModuleState = { incomingEffects: new Map([
    [1, { family: "warpScrambler", sourceBallID: 901, rangeMultiplier: 1, scrambleStrength: 2 }],
  ]) };
  await w.hit();
  assert.deepEqual(w.calls, [["lock", 901]]);
  w.ship.lockedTargets = new Map([[901, {}]]);
  w.state.warpScrambleStatus = 0;
  await w.hit();
  assert.deepEqual(w.calls, [["lock", 901]]);
  assert.equal(w.timers.length, 0);
});

test("a reaction that requests retreat never gets a second engagement decision", async () => {
  const w = fixture();
  w.state.verdict = { action: "withdraw", reason: "damaged" };
  const result = await w.hit();
  assert.equal(result.action, "combat-evacuating");
  assert.equal(w.job.stage, "return");
  assert.equal(w.mailbox.pending(1).generation, 1);
});

test("pure drone boats can identify real warp tackle during return even without tactical weapons", async () => {
  for (const smart of ["0", "1"]) {
    for (const family of ["warpScrambler", "warpDisruptor"]) {
      const w = fixture({ EVEJS_PLAYER_BOTS_SMART_AI: smart });
      w.retreat();
      w.job.noGuns = true;
      w.state.warpScrambleStatus = 1;
      const effect = { family, sourceBallID: 901, rangeMultiplier: 1, scrambleStrength: 1 };
      assert.equal(w.doctrines.isTackle(w.bot, w.ship, effect), false);
      w.intruder.position.x = 10000;
      w.ship.hostileModuleState = { incomingEffects: new Map([[1, effect]]) };
      w.bay.push(w.drone);
      await w.advance();
      assert.deepEqual(w.calls, [["launch"], ["drone", [300], 901]]);
      effect.exactRangeMultiplier = 0;
      w.calls.length = 0;
      await w.advance();
      assert.deepEqual(w.calls, [["recall"]]);
      w.state.warpScrambleStatus = 0;
      await w.advance();
      assert.deepEqual(w.calls.at(-1), ["home", 55]);
    }
  }
});

test("only deployed drones need split fire protection; a refused launch still permits gun self-defense", async () => {
  for (const deployed of [true, false]) {
    const w = fixture();
    w.retreat();
    w.intruder.position.x = 10000;
    w.ship.lockedTargets = new Map([[901, {}]]);
    w.state.warpScrambleStatus = 1;
    w.ship.hostileModuleState = { incomingEffects: new Map([
      [1, { family: "warpDisruptor", sourceBallID: 901, rangeMultiplier: 1, scrambleStrength: 1 }],
    ]) };
    if (deployed) w.scene.dynamicEntities.set(300, w.drone);
    else w.bay.push(w.drone);
    w.state.launchDenied = !deployed;
    await w.advance();
    assert.deepEqual(w.calls.at(-1), deployed ? ["drone", [300], 901] : ["launch"]);
    w.calls.length = 0;
    await w.hit();
    assert.deepEqual(w.calls, deployed ? [] : [["fire", 901]]);
    assert.equal(w.job.stage, "return");
  }
});

function securityCall(w, hostile, count = 1) {
  const d = w.security._testing.deps;
  const caller = { itemID: 800, position: { x: 0, y: 0, z: 0 } };
  const roster = Array.from({ length: count }, (_, i) => ({ ...w.bot, characterID: i + 1 }));
  if (hostile) w.scene.dynamicEntities.set(902, { itemID: 902, kind: "ship", npcEntityType: "npc", factionID: 500001 });
  w.scene.getShipEntityForSession = () => caller;
  d.sessions = () => ({ findSessionByCharacterID: () => ({ corporationID: 8, _space: {} }) });
  d.characters = () => ({ getCharacterRecord: () => ({}) });
  d.gangs = () => ({ defend: () => null });
  const flight = d.space();
  d.space = () => ({ ...flight, warp: (bot, id) => w.calls.push(["help", bot.characterID, id]) });
  d.chat = () => ({ onMentioned: async bot => w.calls.push(["answer", bot.characterID]) });
  return w.security.onPlayerMessage({ authorCharacterID: 77, message: "security!", systemID: 7, botsInSystem: () => roster });
}

test("security calls cannot warp a withdrawing guard to the attacker or caller", () => {
  for (const hostile of [false, true]) {
    const w = fixture();
    w.retreat();
    const result = securityCall(w, hostile);
    assert.deepEqual(w.calls, []);
    assert.equal(result.responders, 0);
    assert.equal(result.answered, false);
  }
});

test("a guard withdrawing during the response does not fall back to either warp", () => {
  const w = fixture();
  w.state.verdict = { action: "withdraw", reason: "damaged" };
  const result = securityCall(w, true);
  assert.equal(w.job.stage, "return");
  assert.deepEqual(w.calls.filter(c => c[0] !== "wake"), []);
  assert.equal(result.responders, 0);
});

test("pending retreats leave all eight security call slots for normal responders", () => {
  const w = fixture();
  w.mailbox.acquire(1, "combat");
  w.ops.requestThreatRetreat(1, 42, "unsafe");
  w.calls.length = 0;
  const result = securityCall(w, false, 9);
  assert.equal(result.responders, 8);
  assert.equal(result.warped, 8);
  assert.deepEqual(w.calls, [...Array.from({ length: 8 }, (_, i) => ["help", i + 2, 800]), ["answer", 2]]);
});

test("defense gang recruitment and QRF preemption protect both pending and committed evacuations", () => {
  for (const mode of ["pending", "committed", "ordinary"]) {
    const w = fixture();
    w.ops.hasRoleShipFit = () => true;
    w.job.routeTaskID = "home";
    if (mode === "pending") {
      w.mailbox.acquire(1, "combat");
      w.ops.requestThreatRetreat(1, 42, "unsafe");
    } else if (mode === "committed") w.retreat();
    else w.job.stage = "return";
    const before = structuredClone(w.job);
    const available = w.gangs._testing.available(w.bot, "defense");
    const result = w.ops.preemptOperationForQrf(1);
    assert.equal(result.preempted, mode === "ordinary");
    assert.equal(available, mode === "ordinary");
    if (mode !== "ordinary") assert.deepEqual(w.job, before);
    else assert.equal(w.job.status, "stopped");
  }
});
