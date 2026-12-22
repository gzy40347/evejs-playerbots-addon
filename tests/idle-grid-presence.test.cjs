"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const base = "../integration/server/server/src/services/playerbots/playerBot";
const read = name => fs.readFileSync(require.resolve(base + name + "Runtime"), "utf8").replaceAll("\r", "");
const capacity = require(base + "CapacityRuntime");
const source = read("Space");
const operations = read("Operation");

// Exercise the production decision paths without starting the server or opening a store.
function functions(text, names) {
  return names.split(" ").map(name => {
    const start = text.search(new RegExp("^(async )?function " + name + "\\(", "m"));
    const end = text.indexOf("\n}", start);
    assert.ok(start >= 0 && end > start, name);
    return text.slice(start, end + 2);
  }).join("\n");
}
const script = new vm.Script([
  operations.split("\n").filter(line => /^const (ACTIVE_STATUSES|DOCK_WARP_RANGE_METERS|TRAVEL_DELAY_MS|WAIT_DELAY_MS|STEP_DELAY_MS) =/.test(line)).join("\n"),
  functions(operations, "advanceThreatRetreat travelToStation blockDurable prepareBlockOperation listActiveOperationRecords"),
  functions(source, "warp dock detachBotActorFromSpace ensureActorInSpace getActorSpace inSpaceActors activeWorkCharacterIDs getBotPresenceInfo checkArrivals"),
  source.slice(source.indexOf("function reconcileActorConnections("), source.indexOf("function ensureCorporationBotsConnected(")),
  functions(read("ThreatSighting"), "scan"),
].join("\n"));

function fixture(count = 1) {
  const bots = Array.from({ length: count }, (_, i) => ({ characterID: i + 1 }));
  const actors = new Map();
  const events = [];
  const sessions = new Map();
  const ops = {};
  const registered = new Set();
  const metrics = { grid: 0, scans: 0 };
  const scene = {
    sessions,
    getShipEntityForSession: session => session._space?.entity,
    getEntityByID: itemID => ({ itemID, position: {} }),
    isOnSessionGrid(player, entity) {
      metrics.grid++;
      return player.grid === entity.grid;
    },
  };
  const values = sessions.values.bind(sessions);
  sessions.values = () => { metrics.scans++; return values(); };
  const entity = id => ({ itemID: 10000 + id, grid: 1, position: {} });
  for (const { characterID: id } of bots) {
    const actor = { characterID: id, _space: { entity: entity(id) }, _playerBotActor: true, socket: {}, solarsystemid: 77 };
    sessions.set(id, actor);
    actors.set(id, actor);
    registered.add(actor);
  }
  function observe(props = {}) {
    const player = { _space: { entity: entity(9000) }, grid: 1, socket: {}, ...props };
    sessions.set(player, player);
    registered.add(player);
    return player;
  }
  const registry = { getSessions: () => [...registered], isRegisteredSession: s => registered.has(s) };
  const noop = () => {};
  const c = {
    started: true, actorSessions: actors, spaceSessionRegistryRef: registry, spaceCapacityRuntimeRef: capacity,
    directorProcessOwnsWork: () => false, overrideOn: () => false, isDockedSession: () => false,
    buildConnectionPlan: () => ({ characterIDs: bots.map(b => b.characterID), selectedCount: bots.length }),
    syncLocalPresence: noop, syncScopedChannelPresence: noop, syncListedPresence: noop, syncListedGuests: noop,
    getConnectedBotCharacterIDs: () => actors, unregisterPresence: s => registered.delete(s),
    normalizePositiveInteger: Number, normalizePositiveID: Number, positive: Number,
    getCharacterRecord: () => ({ solarSystemID: 77 }), stationSystemID: () => 77, getTasks: () => null,
    getActorSession: bot => actors.get(bot.characterID),
    spaceRuntime: {
      getSceneForSession: s => s._space && (s.otherScene || scene),
      detachSession(s, options) {
        events.push([s.characterID, options.lifecycleReason]);
        sessions.delete(s.characterID);
        s._space = null;
      },
      attachSession(s, ship, options) {
        events.push([s.characterID, options.universeSiteReconcileReason]);
        sessions.set(s.characterID, s);
        s._space = { entity: entity(s.characterID) };
        return s._space.entity;
      },
    },
    worldData: { getStationByID: () => ({ solarSystemID: 77 }) },
    resolveInterdictionNavigation: () => ({}),
    require(path) {
      if (path === "./playerBotCapacityRuntime") return capacity;
      assert.equal(path, "../ship/beyonceService");
      return class {
        Handle_CmdWarpToStuff() { throw Error("WARP_DISTANCE_TOO_CLOSE"); }
        Handle_CmdDock() { throw Error("DockingRequestDenied"); }
      };
    },
    describeError: String, log: { warn: assert.fail, info: noop }, saveOperationDurable: noop, record: noop,
    readOperationMap: () => ops, spaceOpRecordsRef: { listReadOnlyActiveOperations: () => c.listActiveOperationRecords() },
    spaceOpRuntimeRef: {}, spaceCycleRuntimeRef: { listActiveCycles: () => [] },
    readCharacterRecord: () => ({ solarSystemID: 77 }), getActiveShipRecord: () => ({}), systemActorCapacityError: () => null,
    enabled: () => true, stats: { scans: 0 }, size: () => 1, deps: { space: () => c, operations: () => ({}) },
    lastReaction: new Map(), MAX_REACTIONS_PER_SCAN: 40, SIGHT_METERS: 100000,
    botAffiliation: () => ({}), distance: () => Infinity, STARTUP_CONNECT_SLICE_MS: 0, setImmediate,
  };
  script.runInNewContext(c);
  c.OPERATION_STORE = { blockDurable: c.blockDurable };
  const reconcile = (gradual = false) => c.reconcileActorConnections({ bots, humanCorporations: new Set(), gradual });
  const scan = () => c.scan([{ systemID: 77, shipID: 99, scene }], new Map(bots.map(b => [b.characterID, b])));
  return { c, bots, actors, observe, registered, ops, events, metrics, reconcile, scan };
}

for (const [distance, error] of [[85000, "WARP_DISTANCE_TOO_CLOSE"], [2000, "DockingRequestDenied"]]) {
  test("visible retreat survives idle reconciliation and threat scan after " + error, async () => {
    const { c, bots, actors, observe, ops, events, reconcile, scan } = fixture();
    const player = observe();
    const original = actors.get(1)._space.entity;
    c.getSpace = () => ({ getSpaceState: () => ({ inSpace: true, distanceTo: () => distance }), warp: c.warp, dock: c.dock });
    ops[1] = { characterID: 1, kind: "threat-retreat", status: "active", threatRetreat: { destinationStationID: 60013471 } };
    await c.advanceThreatRetreat(ops[1], bots[0]);
    assert.match(ops[1].lastError, new RegExp(error));
    assert.equal(ops[1].status, "blocked");
    for (let i = 0; i < 3; i++) {
      reconcile();
      scan();
      assert.deepEqual(events, []);
      assert.equal(actors.get(1)._space.entity, original);
    }
    player.grid = 2;
    for (let i = 0; i < 3; i++) {
      reconcile();
      scan();
    }
    assert.deepEqual(events, [[1, "playerbot-idle"]]);
  });
}

test("only a live registered human on the same grid protects an idle ship", () => {
  const { actors, observe, registered, reconcile, events } = fixture();
  observe({ grid: 2 });
  observe({ _playerBotActor: true });
  observe({ socket: { playerBotSink: true } });
  observe({ socket: { destroyed: true } });
  observe({ _characterControlDisconnected: true });
  observe({ _space: null });
  observe({ _space: {} });
  observe({ otherScene: {} });
  registered.delete(observe());
  const a = observe(), b = observe();
  reconcile();
  a.grid = 2;
  reconcile();
  assert.deepEqual(events, []);
  b._space = null;
  reconcile();
  assert.equal(actors.get(1)._space, null);
  assert.deepEqual(events, [[1, "playerbot-idle"]]);
});

test("a gradual pass sees arrivals and departures between slices", async () => {
  const { c, observe, reconcile, events } = fixture(3);
  let player;
  c.setImmediate = resume => {
    if (!player) player = observe();
    else player.grid = 2;
    setImmediate(resume);
  };
  await reconcile(true);
  assert.deepEqual(events, [[1, "playerbot-idle"], [3, "playerbot-idle"]]);
});

test("real work, rotation and disconnected transports keep their own rules", () => {
  const { c, actors, observe, reconcile, events, metrics, ops } = fixture(4);
  observe();
  ops[1] = { characterID: 1, status: "active" };
  c.spaceCycleRuntimeRef.listActiveCycles = () => [{ characterID: 2 }];
  actors.get(4).socket.destroyed = true;
  c.buildConnectionPlan = () => ({ characterIDs: [1, 2], selectedCount: 2 });
  reconcile();
  assert.deepEqual(events, [[3, "playerbot-connection-rotation"], [4, "playerbot-connection-recovery"]]);
  assert.equal(metrics.grid + metrics.scans, 0);
});

test("one observer lookup per scene in a synchronous pass", () => {
  const { observe, reconcile, events, metrics } = fixture(100);
  observe();
  observe();
  reconcile();
  assert.deepEqual(events, []);
  assert.equal(metrics.grid, 100);
  assert.ok(metrics.scans <= 1);
});

test("an idle ship on a different grid stays detached during repeated threat scans", () => {
  const { c, actors, observe, events, reconcile, scan } = fixture();
  observe({ grid: 2 });
  for (let i = 0; i < 3; i++) {
    reconcile();
    assert.equal(c.inSpaceActors().get(1), 77, "the cached session is still enumerated");
    scan();
  }
  assert.deepEqual(events, [[1, "playerbot-idle"]]);
  assert.equal(actors.get(1)._space, null);
});

// Use fresh production modules so the reaction cooldowns and target list are isolated.
function reactions(world) {
  const { c, bots, ops } = world;
  const opened = [];
  const bot = Object.assign(bots[0], { specialty: "security", corporationID: 12 });
  function load(name) {
    const module = { exports: {} };
    vm.runInNewContext(read(name), { module, process: { env: {} } });
    Object.assign(module.exports._testing.deps, {
      space: () => c, bots: () => ({ getBotByCharacterID: id => bots[id - 1] }),
      operations: () => ({ peekOperation: id => ops[id] }),
      characters: () => ({ peekCharacterRecord: () => ({ allianceID: 23 }) }),
      hulls: () => ({ hullSize: () => 1 }), worldData: () => ({ getSolarSystemByID: () => ({ security: 0 }) }),
      grievance: () => ({ atWar: () => true, isHostileCorporation: () => true }),
      crimewatch: () => ({ isCharacterCriminal: () => true }),
      fightBack: () => ({ engage: (pilot, id) => { opened.push([pilot.characterID, id]); return { engaged: true }; } }),
    });
    return module.exports;
  }
  return { bot, opened, proactive: load("ProactiveEngage"), threat: load("ThreatSighting") };
}

for (const refresh of [false, true]) {
  test("proactive " + (refresh ? "refresh" : "candidate sweep") + " cannot restore a detached pilot", () => {
    const world = fixture();
    const { proactive } = reactions(world);
    world.observe({ grid: 2 });
    world.reconcile();
    const { state, refreshFights } = proactive._testing;
    if (refresh) {
      state.lastTarget.set(1, { targetID: 99 });
      assert.equal(refreshFights(100000), 0);
      assert.equal(state.lastTarget.size, 0);
    } else {
      assert.equal(proactive.sweep(100000), 0);
    }
    assert.deepEqual(world.events, [[1, "playerbot-idle"]]);
  });
}

test("first arrival wakes sleeping work and the recovered ship can defend itself", async () => {
  const world = fixture(2);
  const { c, actors, bots, ops, observe, reconcile, events, scan } = world;
  const { threat, proactive, bot, opened } = reactions(world);
  reconcile();
  ops[1] = { characterID: 1, kind: "combat", status: "active" };
  const woken = [];
  const systems = new Set([77]);
  const noop = () => {};
  Object.assign(c, {
    directorProcessOwnsWork: () => true, lastRingIDs: new Set(), lastWatchedKey: "", lastPlayerSystems: new Set(),
    splitWork: () => ({ live: new Set([1]), sleeping: new Map() }), invalidateWorkSplit: noop,
    lastSleeping: new Map([[1, {}]]), WAKES_PER_CHECK: 200, playerSystemIDs: () => systems,
    playerBots: { listBots: () => bots }, getHumanConnectedCorporationIDs: () => new Set(),
    dockUnseenIdle: noop, dockStaleUnseen: noop, releaseBotSkillCaches: noop, arrivalReconcile: null, startupConnection: null,
    require: path => ({
      "./playerBotQuietTravelRuntime": { watchedSystems: () => systems, playerSystems: () => systems },
      "./playerBotAutonomyRuntime": { wakeStep: async id => woken.push(id) },
      "./playerBotTaskRuntime": { listQueuedTasksOfKind: () => [] },
    })[path],
  });
  observe();
  scan();
  c.checkArrivals();
  assert.equal((await c.arrivalReconcile).attached, 1);
  assert.deepEqual(woken, [1]);
  assert.deepEqual(events, [[1, "playerbot-idle"], [2, "playerbot-idle"], [1, "playerbot-actor-recovery"]]);
  assert.equal(actors.get(2)._space, null, "arrival does not create ships for idle, detached sessions");
  const { scene, entity } = c.getActorSpace(bot);
  entity.position = { x: 0, y: 0, z: 0 };
  scene.getEntityByID = itemID => ({ itemID, position: { x: 1000, y: 0, z: 0 } });
  const intruder = { systemID: 77, shipID: 99, scene, player: { corporationID: 88 } };
  assert.equal(threat.scan([intruder], new Map([[1, bot]]), 100000), 1);
  proactive._testing.state.lastTarget.set(1, { targetID: 99 });
  assert.equal(proactive._testing.refreshFights(104000), 1);
  assert.deepEqual(opened, [[1, 99], [1, 99]]);
  assert.equal(events.length, 3);
});
