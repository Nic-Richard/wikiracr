import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';

function fixture(connected = true, storage = {}) {
  const socket = new EventEmitter();
  Object.assign(socket, { connected, id: 'current-socket' });
  const joins = [], state = {};
  let room = { state: 'lobby', players: [] }, cancelled = false, seatToken, joinError, roundOver;
  socket.timeout = () => ({ emit: (event, payload, callback) => { joins.push({ event, payload }); callback(null, joinError ? { ok: false, error: joinError } : { ok: true, state: room, seatToken, roundOver }); } });
  const source = readFileSync(new URL('../src/lib/gameSocket.js', import.meta.url), 'utf8')
    .replace("import { connectSocket } from './socket';", '')
    .replace('export async function', 'async function');
  const sessionStorage = { getItem: key => storage[key] ?? null, setItem: (key, value) => { storage[key] = value; } };
  const context = vm.createContext({ connectSocket: () => socket, Date, sessionStorage });
  vm.runInContext(source, context);
  const args = new Proxy({ code: 'TEST', user: null, isPro: false, getToken: async () => null, socketRef: {}, startTimeRef: {}, isCancelled: () => cancelled }, {
    get: (target, key) => key in target ? target[key] : key.startsWith('set') ? value => { state[key] = value; } : () => {},
  });
  return { socket, joins, state, args, start: () => context.connectMultiplayerRoom(args), room: value => { room = value; }, token: value => { seatToken = value; }, fail: value => { joinError = value; }, summary: value => { roundOver = value; }, storage, cancel: () => { cancelled = true; } };
}

test('room joins once initially and restores authoritative progress after reconnect', async () => {
  const f = fixture();
  await f.start();
  assert.equal(f.joins.length, 1);
  f.room({ state: 'playing', startTime: Date.now() - 12000, pair: { startTitle: 'Alpha', endTitle: 'Charlie', pathLength: 2 }, players: [{ socketId: 'current-socket', path: ['Alpha', 'Bravo'], clicks: 1 }] });
  f.socket.emit('connect');
  assert.equal(f.joins.length, 2);
  assert.equal(f.joins[1].payload.code, 'TEST');
  assert.deepEqual([...f.state.setNavHist], ['Alpha', 'Bravo']);
  assert.equal(f.state.setClicks, 1);
  assert.equal(f.state.setHistIdx, 1);
  assert.equal(f.state.setPhase, 'playing');
  assert(f.state.setElapsed >= 12);
});

test('new connections wait for transport and stale initialization cannot rejoin', async () => {
  const f = fixture(false);
  await f.start();
  assert.equal(f.joins.length, 0);
  f.socket.emit('connect');
  assert.equal(f.joins.length, 1);
  f.cancel();
  f.socket.emit('connect');
  assert.equal(f.joins.length, 1);
});

test('room updates only move players to the lobby when the room is in the lobby', async () => {
  const f = fixture();
  await f.start();
  const phaseAfter = (roomState, phase) => {
    f.socket.emit('room-updated', { state: roomState, players: [] });
    const next = f.state.setPhase;
    return typeof next === 'function' ? next(phase) : next;
  };
  f.state.setPhase = prev => prev;
  assert.equal(phaseAfter('round-over', 'round-over'), 'round-over');
  assert.equal(phaseAfter('countdown', 'preround'), 'preround');
  assert.equal(phaseAfter('round-skipped', 'round-skipped'), 'round-skipped');
  assert.equal(phaseAfter('playing', 'playing'), 'playing');
  assert.equal(phaseAfter('results', 'results'), 'results');
  assert.equal(phaseAfter('lobby', 'results'), 'lobby');
});

test('guests send their seat token back when they rejoin the same room', async () => {
  const f = fixture();
  f.token('secret');
  await f.start();
  assert.equal(f.joins[0].payload.seatToken, undefined);
  f.socket.emit('connect');
  assert.equal(f.joins[1].payload.seatToken, 'secret');

  const refreshed = fixture(true, f.storage);
  await refreshed.start();
  assert.equal(refreshed.joins[0].payload.seatToken, 'secret');

  const elsewhere = fixture(true, f.storage);
  elsewhere.args.code = 'OTHER';
  await elsewhere.start();
  assert.equal(elsewhere.joins[0].payload.seatToken, undefined);
});

test('a connection that lost its seat does not take it back', async () => {
  const f = fixture();
  await f.start();
  f.socket.emit('seat-taken');
  assert.equal(f.state.setPhase, 'seat-taken');
  f.socket.emit('connect');
  assert.equal(f.joins.length, 1);
  assert.equal(f.state.setPhase, 'seat-taken');
});

test('every connection asks for a fresh sign-in token', async () => {
  const created = [];
  const source = readFileSync(new URL('../src/lib/socket.js', import.meta.url), 'utf8')
    .replace(/^import .*$/gm, '').replace(/^export /gm, '').replace('import.meta.env.VITE_SERVER_URL', 'null');
  const context = vm.createContext({
    NATIVE_APP: false, API_ORIGIN: '', window: { location: { origin: 'http://test' } },
    io: (_url, options) => { const s = { connected: false, auth: options.auth, connect() {} }; created.push(s); return s; },
  });
  vm.runInContext(source, context);
  let issued = 0;
  context.connectSocket({ userId: 'ann' }, async () => `token${++issued}`);
  const auth = () => new Promise(resolve => created[0].auth(resolve));
  assert.equal((await auth()).token, 'token1');
  assert.equal((await auth()).token, 'token2');
  context.connectSocket({ userId: null, username: 'Guest' }, async () => `token${++issued}`);
  assert.equal((await auth()).token, null);
  assert.equal(issued, 2);
});

test('rejoining restores the round, standings, sprint, skips and current article', async () => {
  const f = fixture();
  f.room({
    state: 'playing', roundNum: 3, maxRounds: 7, startTime: Date.now(), sprintExpiresAt: 123456,
    standings: [{ socketId: 'rival', roundWins: 2 }], skips: { count: 1, required: 2, exhausted: true, voters: ['rival'] },
    pair: { startTitle: 'Alpha', endTitle: 'Charlie', pathLength: 2 },
    players: [{ socketId: 'current-socket', path: ['Alpha', 'Bravo', 'Delta'], currentArticle: 'Bravo', clicks: 3, finished: true }],
  });
  await f.start();
  assert.equal(f.state.setMpRoundNum, 3);
  assert.equal(f.state.setMpMaxRounds, 7);
  assert.equal(f.state.setStandings[0].roundWins, 2);
  assert.equal(f.state.setSprintExpiresAt, 123456);
  assert.equal(f.state.setSkipCount, 1);
  assert.equal(f.state.setSkipsExhausted, true);
  assert.equal(f.state.setHistIdx, 1);
  assert.equal(f.state.setPhase, 'playing');
});

test('a short drop during a countdown stays on that screen', async () => {
  const f = fixture();
  await f.start();
  f.socket.emit('disconnect');
  assert.equal(f.state.setConnectionLost, true);
  f.room({ state: 'countdown', players: [] });
  f.socket.emit('connect');
  assert.equal(f.state.setConnectionLost, false);
  assert.equal(f.state.setPhase('preround'), 'preround');
  assert.equal(f.state.setPhase('loading'), 'reconnect-wait');
});

test('rejoining on the round summary shows it with the continue votes', async () => {
  const f = fixture();
  f.room({ state: 'round-over', players: [], standings: [{ socketId: 'current-socket' }] });
  f.summary({
    round: { roundNum: 2, winnerSocketId: 'current-socket', results: [] }, standings: [{ socketId: 'current-socket', roundWins: 1 }],
    roundNum: 2, maxRounds: 3, eliminatedThisRound: [], matchOver: false, continued: { count: 1, required: 2, mine: true },
  });
  await f.start();
  assert.equal(f.state.setPhase, 'round-over');
  assert.equal(f.state.setRoundBanner.winnerSocketId, 'current-socket');
  assert.equal(f.state.setMpRoundNum, 2);
  assert.equal(f.state.setContinueCount, 1);
  assert.equal(f.state.setContinueRequired, 2);
  assert.equal(f.state.setIHaveContinued, true);
});

test('losing a seat is explained, but a bad code still reads as one', async () => {
  const f = fixture();
  await f.start();
  f.fail('Room not found');
  f.socket.emit('connect');
  assert.equal(f.state.setPhase, 'seat-lost');
  const stranger = fixture();
  stranger.fail('Room not found');
  await stranger.start();
  assert.equal(stranger.state.setPhase, 'join-error');
  assert.equal(stranger.state.setJoinError, 'Room not found');
});
