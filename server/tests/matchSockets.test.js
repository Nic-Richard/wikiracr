const assert = require('node:assert/strict');
const { test, before, after, afterEach } = require('node:test');
const http = require('node:http');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');

function stub(file, exports) {
  const id = require.resolve(file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
const pair = { start_title: 'Alpha', end_title: 'Charlie', path_length: 2, optimal_path: '["Alpha","Bravo","Charlie"]' };
stub('../src/db', { getPair: () => pair, isChatBanned: () => false });
stub('../src/lib/alerts', { sendAlert() {} });
let linkCheck = async () => true;
stub('../src/game/validator', { isValidLink: (from, to) => linkCheck(from, to) });
stub('../src/lib/socketAuth', {
  resolveSocketUser: async auth => ({ userId: auth.account || null, username: auth.account || 'Guest', isPro: false }),
});
require('../src/game/constants').DISCONNECT_GRACE_MS = 300;
const gm = require('../src/game/GameManager');
const { setupSocketHandlers } = require('../src/socket/handlers');

let server, io, url;
const sockets = [];

before(async () => {
  server = http.createServer();
  io = new Server(server);
  setupSocketHandlers(io);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { for (const socket of sockets.splice(0)) socket.disconnect(); });
after(() => new Promise(resolve => io.close(resolve)));

async function open(account = null) {
  const socket = connect(url, { auth: { account }, forceNew: true, reconnection: false });
  socket.received = [];
  socket.onAny((event, payload) => socket.received.push({ event, payload }));
  sockets.push(socket);
  await new Promise(resolve => socket.once('connect', resolve));
  return socket;
}
const ask = (socket, event, payload) => new Promise(resolve => socket.emit(event, payload, resolve));
const closed = socket => new Promise(resolve => socket.once('disconnect', resolve));

async function startedMatch(hostAccount, otherAccount) {
  const host = await open(hostAccount);
  const other = await open(otherAccount);
  const { state: { code } } = await ask(host, 'create-room', {});
  const hostJoin = await ask(host, 'join-room', { code });
  const otherJoin = await ask(other, 'join-room', { code });
  assert.equal((await ask(host, 'start-game', { code })).ok, true);
  return { code, host, other, hostJoin, otherJoin };
}

test('a guest gets their seat back with the token, even before the old connection drops', async () => {
  const { code, host, other, otherJoin } = await startedMatch(null, null);
  const oldId = other.id;
  const gone = closed(other);
  const back = await open();
  const reply = await ask(back, 'join-room', { code, seatToken: otherJoin.seatToken });

  assert.equal(reply.ok, true);
  assert.equal(reply.seatToken, otherJoin.seatToken);
  assert.deepEqual(reply.state.players.map(p => p.socketId).sort(), [host.id, back.id].sort());
  await gone;
  assert.ok(other.received.some(e => e.event === 'seat-taken'));
  assert.equal(gm.getRoomBySocket(oldId), null);
  await new Promise(resolve => setTimeout(resolve, 400));
  const seat = gm.getRoom(code).players.get(back.id);
  assert.equal(seat.disconnected, false);
  assert.equal(seat.eliminated, false);
});

test('a guest gets their seat back after the old connection drops', async () => {
  const { code, other, otherJoin } = await startedMatch(null, null);
  other.disconnect();
  const back = await open();
  assert.equal((await ask(back, 'join-room', { code, seatToken: otherJoin.seatToken })).ok, true);
  assert.equal(gm.getRoom(code).players.get(back.id).disconnected, false);
});

test('a missing or wrong token does not give up a guest seat', async () => {
  const { code, host, other } = await startedMatch(null, null);
  for (const seatToken of [undefined, null, '', 'wrong', 7, {}, host.id]) {
    const stranger = await open();
    assert.equal((await ask(stranger, 'join-room', { code, seatToken })).ok, false);
  }
  assert.equal(other.connected, true);
  assert.equal(gm.getRoom(code).players.has(other.id), true);
});

test('seat tokens only reach the guest they belong to', async () => {
  const { host, other, hostJoin, otherJoin } = await startedMatch(null, null);
  assert.ok(hostJoin.seatToken.length >= 32);
  assert.notEqual(hostJoin.seatToken, otherJoin.seatToken);
  const broadcast = JSON.stringify([host.received, other.received, hostJoin.state, otherJoin.state]);
  assert.equal(broadcast.includes(hostJoin.seatToken), false);
  assert.equal(broadcast.includes(otherJoin.seatToken), false);
});

test('a signed-in player takes over their own seat', async () => {
  const { code, host, other, hostJoin } = await startedMatch('ann', 'bob');
  assert.equal(hostJoin.seatToken, undefined);
  const gone = closed(host);
  const back = await open('ann');
  const reply = await ask(back, 'join-room', { code });
  assert.equal(reply.ok, true);
  assert.equal(reply.state.hostSocketId, back.id);
  await gone;
  assert.equal(other.connected, true);

  const stranger = await open('eve');
  assert.equal((await ask(stranger, 'join-room', { code })).ok, false);
});

test('joining again on the same connection keeps the seat', async () => {
  const { code, host } = await startedMatch('ann', null);
  const reply = await ask(host, 'join-room', { code });
  assert.equal(reply.ok, true);
  assert.equal(host.connected, true);
  assert.equal(reply.state.players.length, 2);
  assert.equal(host.received.some(e => e.event === 'seat-taken'), false);
});

test('opening a lobby twice on one account keeps one seat', async () => {
  const first = await open('ann');
  const { state: { code } } = await ask(first, 'create-room', {});
  const gone = closed(first);
  const second = await open('ann');
  const reply = await ask(second, 'join-room', { code });
  await gone;
  assert.equal(reply.state.players.length, 1);
  assert.equal(reply.state.hostSocketId, second.id);
  assert.ok(gm.getRoom(code));
});

test('rejoining on the round summary brings it back, votes included', async () => {
  const { code, host, other } = await startedMatch('ann', 'bob');
  const room = gm.getRoom(code);
  room.startRound(pair);
  gm.handleClick(io, host.id, 'Charlie');
  gm.handleGiveUp(io, other.id);
  assert.equal(room.state, 'round-over');
  const oldId = host.id;
  await new Promise(resolve => host.emit('continue-round', resolve));

  const back = await open('ann');
  const { roundOver } = await ask(back, 'join-room', { code });
  assert.equal(roundOver.round.winnerSocketId, back.id);
  assert.equal(roundOver.standings[0].socketId, back.id);
  assert.equal(JSON.stringify(roundOver).includes(oldId), false);
  assert.deepEqual(roundOver.continued, { count: 1, required: 2, mine: true });
  const live = other.received.find(e => e.event === 'round-over').payload;
  assert.deepEqual(Object.keys(roundOver).filter(key => key !== 'continued').sort(), Object.keys(live).sort());

  const otherBack = await open('bob');
  const second = await ask(otherBack, 'join-room', { code });
  assert.deepEqual(second.roundOver.continued, { count: 1, required: 2, mine: false });
  await new Promise(resolve => otherBack.emit('continue-round', resolve));
  assert.equal(room.state, 'countdown');
});

test('a link only counts from the page it was checked against', async () => {
  const { code, host } = await startedMatch('ann', 'bob');
  const room = gm.getRoom(code);
  room.startRound(pair);
  const waiting = [];
  linkCheck = () => new Promise(resolve => waiting.push(() => resolve(true)));
  const checks = async count => { while (waiting.length < count) await new Promise(resolve => setTimeout(resolve, 5)); };
  try {
    const clicks = [ask(host, 'click-link', { to: 'Bravo' }), ask(host, 'click-link', { to: 'Delta' })];
    await checks(2);
    waiting.splice(0).forEach(finish => finish());
    assert.deepEqual((await Promise.all(clicks)).map(reply => reply.ok), [true, false]);
    assert.deepEqual(room.players.get(host.id).path, ['Alpha', 'Bravo']);

    const late = ask(host, 'click-link', { to: 'Charlie' });
    await checks(1);
    await new Promise(resolve => setTimeout(resolve, 5));
    room.startRound(pair);
    waiting.splice(0).forEach(finish => finish());
    assert.equal((await late).ok, false);
    assert.deepEqual(room.players.get(host.id).path, ['Alpha']);
  } finally {
    linkCheck = async () => true;
  }
});
