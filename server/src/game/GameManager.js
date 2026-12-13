const Room = require('./Room');
const { getPair, getCustomPair, applyEloResult } = require('../db');
const { DISCONNECT_GRACE_MS } = require('./constants');
const log = require('../lib/logger');

const rooms = new Map();
const socketToRoom = new Map();

const disconnectTimers = new Map();
const lobbyStartTimers = new Map();

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function applyEloIfEligible(room, results) {
  if (!room.options.ranked || results.players.length !== 2) return results;
  if (!results.winnerSocketId) return results;

  const winner = results.players.find(p => p.socketId === results.winnerSocketId);
  const loser  = results.players.find(p => p.socketId !== results.winnerSocketId);
  if (!winner?.userId || !loser?.userId || room.isOut(winner)) return results;

  const eloResult = applyEloResult(
    { userId: winner.userId, username: winner.username },
    { userId: loser.userId,  username: loser.username },
  );
  if (!eloResult) return results;

  results.players = results.players.map(p => {
    if (p.userId === eloResult.winner.userId) return { ...p, elo: eloResult.winner };
    if (p.userId === eloResult.loser.userId)  return { ...p, elo: eloResult.loser };
    return p;
  });

  return results;
}

function createRoom(socketId, user, options = {}) {
  const code = generateCode();
  const room = new Room(code, socketId, options);
  room.addPlayer(socketId, user);
  rooms.set(code, room);
  socketToRoom.set(socketId, code);
  return room;
}

function joinRoom(code, socketId, user) {
  const room = rooms.get(code.toUpperCase());
  if (!room) return { error: 'Room not found' };
  if (room.state === 'results') return { error: 'This match has ended' };
  if (room.state !== 'lobby') return { error: 'Game already in progress' };
  const added = room.addPlayer(socketId, user);
  if (!added) return { error: 'Room is full' };
  socketToRoom.set(socketId, code.toUpperCase());
  return { room };
}

function clearLobbyStartTimer(code) {
  const timer = lobbyStartTimers.get(code);
  if (timer) clearTimeout(timer);
  lobbyStartTimers.delete(code);
  const room = rooms.get(code);
  if (room) room.lobbyAutoStartAt = null;
}

function startMatchmakingRoom(io, code) {
  const room = rooms.get(code);
  if (!room || room.state !== 'lobby' || !room.options.matchmaking) return;
  if (room.players.size < 2) return closeMatchmakingLobby(io, code, 'Opponent left before the match started.');
  clearLobbyStartTimer(code);
  room.startMatch();
  startNextRound(io, code);
}

function armMatchmakingStartTimer(io, code, ms = 30000) {
  const room = rooms.get(code);
  if (!room || !room.options.matchmaking || room.state !== 'lobby') return;
  clearLobbyStartTimer(code);
  room.lobbyAutoStartAt = Date.now() + ms;
  io.to(code).emit('room-updated', room.getPublicState());
  lobbyStartTimers.set(code, setTimeout(() => startMatchmakingRoom(io, code), ms));
}

function closeMatchmakingLobby(io, code, message = 'Match cancelled.') {
  const room = rooms.get(code);
  if (!room) return null;
  clearLobbyStartTimer(code);
  io.to(code).emit('match-cancelled', { message });
  for (const socketId of room.players.keys()) {
    socketToRoom.delete(socketId);
    const s = io.sockets.sockets.get(socketId);
    if (s) s.leave(code);
  }
  rooms.delete(code);
  return { code, roomEmpty: true, cancelled: true };
}

function leaveRoom(socketId, io = null) {
  const code = socketToRoom.get(socketId);
  if (!code) return null;
  const room = rooms.get(code);
  if (!room) return null;
  room.removePlayer(socketId);
  socketToRoom.delete(socketId);
  if (room.state === 'lobby' && room.options.matchmaking && room.players.size < 2) {
    return io ? closeMatchmakingLobby(io, code, 'Opponent left before the match started.') : { code, roomEmpty: true };
  }
  if (room.players.size === 0) {
    room.cancelPhaseTimer();
    clearLobbyStartTimer(code);
    rooms.delete(code);
    return { code, roomEmpty: true };
  }
  return { code, room };
}

function clearDisconnectTimer(code, socketId) {
  const timerKey = `${code}:${socketId}`;
  clearTimeout(disconnectTimers.get(timerKey));
  disconnectTimers.delete(timerKey);
}

function removeDisconnected(room) {
  const gone = Array.from(room.players.values()).filter(p => p.disconnected);
  for (const { socketId } of gone) {
    clearDisconnectTimer(room.code, socketId);
    socketToRoom.delete(socketId);
    room.removePlayer(socketId);
  }
  if (room.players.size === 0) rooms.delete(room.code);
}

function endMatch(io, room, { byForfeit = false } = {}) {
  if (!room.inMatch()) return;
  const results = room.pair ? room.getResults() : null;
  removeDisconnected(room);

  if (results) {
    room.enterPhase('results');
    io.to(room.code).emit('game-over', { ...applyEloIfEligible(room, results), byForfeit });
  } else {
    room.resetForRematch();
  }
  io.to(room.code).emit('room-updated', room.getPublicState());
}

function endIfOneLeft(io, room) {
  if (!room.inMatch() || room.pendingMatchOver) return false;
  const contenders = room.contenders();
  if (contenders.length > 1 || contenders[0]?.disconnected) return false;
  endMatch(io, room, { byForfeit: true });
  return true;
}

function handleDisconnect(io, socketId) {
  const code = socketToRoom.get(socketId);
  if (!code) return null;
  const room = rooms.get(code);
  if (!room) return null;

  if (room.state === 'lobby' || room.state === 'results') {
    return leaveRoom(socketId, io);
  }

  const player = room.players.get(socketId);
  if (!player) return leaveRoom(socketId, io);

  player.disconnected = true;

  const graceExpiresAt = Date.now() + DISCONNECT_GRACE_MS;
  player.graceExpiresAt = graceExpiresAt;
  io.to(code).emit('player-moved', {
    socketId, username: player.username, clicks: player.clicks,
    finished: player.finished, score: player.score, disconnected: true,
    graceExpiresAt,
  });

  const timerKey = `${code}:${socketId}`;
  disconnectTimers.set(timerKey, setTimeout(() => finalizeForfeit(io, code, socketId), DISCONNECT_GRACE_MS));

  return { code, room, grace: true };
}

function finalizeForfeit(io, code, socketId) {
  disconnectTimers.delete(`${code}:${socketId}`);
  const room = rooms.get(code);
  if (!room) return;
  const player = room.players.get(socketId);
  if (!player || !player.disconnected || player.eliminated || !room.inMatch()) return;

  if (room.state === 'playing' && !player.finished) {
    player.finished   = true;
    player.finishTime = Date.now();
    player.score      = 0;
    io.to(code).emit('player-moved', {
      socketId, username: player.username, clicks: player.clicks,
      finished: true, score: 0, disconnected: true,
    });
  }

  room.recordElimination(player);
  player.forfeited = true;
  player.hp = 0;
  socketToRoom.delete(socketId);

  io.to(code).emit('player-eliminated', { socketId, username: player.username, reason: 'disconnected' });

  if (endIfOneLeft(io, room) || room.state !== 'playing') return;
  if (room.activePlayers().length > 0 && room.allFinished()) {
    finishCurrentRound(io, code);
  } else {
    io.to(code).emit('room-updated', room.getPublicState());
  }
}

function attemptReconnect(io, socket, requestedCode, seatToken = null) {
  const room = getRoom(requestedCode);
  if (!room || room.state === 'results') return null;
  const seat = room.findSeat(socket.user?.userId, seatToken);
  if (!seat) return null;

  const { code } = room;
  const oldSocketId = seat.socketId;
  clearDisconnectTimer(code, oldSocketId);
  room.reattachPlayer(oldSocketId, socket.id);
  socketToRoom.delete(oldSocketId);
  socketToRoom.set(socket.id, code);
  socket.join(code);

  const oldSocket = io.sockets.sockets.get(oldSocketId);
  if (oldSocket) {
    oldSocket.leave(code);
    oldSocket.emit('seat-taken');
    oldSocket.disconnect(true);
  }

  io.to(code).emit('room-updated', room.getPublicState());
  return { code, room };
}

async function startGame(io, code, socketId) {
  const room = rooms.get(code);
  if (!room) return { error: 'Room not found' };
  if (room.hostSocketId !== socketId) return { error: 'Only the host can start' };
  if (room.state !== 'lobby') return { error: 'Game already started' };
  if (room.players.size < 2) return { error: 'Need at least 2 players to start' };

  room.startMatch();
  startNextRound(io, code);
  return { room };
}

function beginRound(io, code, { consumesRoundSlot }) {
  const room = rooms.get(code);
  if (!room) return;

  let pair;
  if (room.options.customPair) {
    pair = getCustomPair(room.options.customPair.startTitle, room.options.customPair.endTitle);
  } else {
    pair = getPair(room.options.difficulty, room.options.pathLength);
  }
  if (!pair) {
    io.to(code).emit('room-error', { error: 'No pairs available for this difficulty' });
    return;
  }

  room.enterPhase('countdown');
  io.to(code).emit('game-countdown', {
    seconds:   3,
    roundNum:  consumesRoundSlot ? room.roundNum + 1 : room.roundNum,
    maxRounds: room.maxRounds,
    mode:      room.options.mode,
    standings: room.getStandings(),
    pair: {
      startTitle:  pair.start_title,
      endTitle:    pair.end_title,
      pathLength:  pair.path_length,
    },
  });

  room.schedulePhaseEnd(3000, () => startPlaying(io, room, pair, consumesRoundSlot));
}

function startPlaying(io, room, pair, consumesRoundSlot) {
  if (consumesRoundSlot) {
    room.startRound(pair);
  } else {
    room.restartRoundAfterSkip(pair);
  }

  io.to(room.code).emit('game-started', {
    pair: { startTitle: pair.start_title, endTitle: pair.end_title },
    startTime: room.startTime,
    roundNum:  room.roundNum,
    maxRounds: room.maxRounds,
    options:   room.options,
  });

  if (room.options.timeout) {
    room.schedulePhaseEnd(room.options.timeout * 1000, () => forceEndRound(io, room.code));
  }
}

function startNextRound(io, code) {
  beginRound(io, code, { consumesRoundSlot: true });
}

function handleSkipVote(io, socketId) {
  const code = socketToRoom.get(socketId);
  if (!code) return null;
  const room = rooms.get(code);
  if (!room) return null;

  const result = room.voteSkip(socketId);
  if (!result) return null;

  io.to(code).emit('skip-vote-update', {
    count: result.count, required: result.required,
    exhausted: result.exhausted, skipsUsed: result.skipsUsed, maxSkips: result.maxSkips,
    voters: result.voters,
  });

  if (result.reached) {
    room.enterPhase('round-skipped');
    io.to(code).emit('round-skipped', { roundNum: room.roundNum, maxRounds: room.maxRounds });

    room.schedulePhaseEnd(2000, () => beginRound(io, code, { consumesRoundSlot: false }));
  }

  return result;
}

function forceEndRound(io, code) {
  const room = rooms.get(code);
  if (!room) return;
  for (const player of room.activePlayers()) {
    if (!player.finished) {
      player.finished   = true;
      player.finishTime = Date.now();
      player.score      = 0;
      io.to(code).emit('player-moved', {
        socketId: player.socketId, username: player.username,
        clicks: player.clicks, finished: true, score: 0,
      });
    }
  }
  finishCurrentRound(io, code);
}

function advanceAfterRoundOver(io, code, matchOver) {
  const room = rooms.get(code);
  if (!room) return;
  try {
    if (matchOver) {
      endMatch(io, room);
    } else {
      startNextRound(io, code);
    }
  } catch (err) {
    log.error('[finishCurrentRound] unhandled error advancing room:', err);
    io.to(code).emit('room-error', { error: 'Something went wrong, please rejoin' });
  }
}

function finishCurrentRound(io, code, forfeit = null) {
  const room = rooms.get(code);
  if (!room) return;

  const { matchOver, eliminatedThisRound } = room.finishRound(forfeit);
  const lastRound = room.roundHistory[room.roundHistory.length - 1];

  room.enterPhase('round-over');
  room.continueVotes.clear();
  room.pendingMatchOver = matchOver;
  io.to(code).emit('round-over', {
    round:      lastRound,
    standings:  room.getStandings(),
    mode:       room.options.mode,
    roundNum:   room.roundNum,
    maxRounds:  room.maxRounds,
    eliminatedThisRound,
    matchOver,
  });

  room.schedulePhaseEnd(20000, () => advanceAfterRoundOver(io, code, matchOver));
}

function handleContinueVote(io, socketId) {
  const code = socketToRoom.get(socketId);
  if (!code) return null;
  const room = rooms.get(code);
  if (!room) return null;

  const result = room.voteContinue(socketId);
  if (!result) return null;

  io.to(code).emit('continue-update', result);
  if (result.reached) {
    advanceAfterRoundOver(io, code, room.pendingMatchOver ?? false);
  }
  return result;
}

function handleClick(io, socketId, toArticle) {
  const code = socketToRoom.get(socketId);
  if (!code) return null;
  const room = rooms.get(code);
  if (!room) return null;

  const result = room.handleLinkClick(socketId, toArticle);
  if (!result) return null;

  const player = room.players.get(socketId);
  io.to(code).emit('player-moved', {
    socketId,
    username:       player.username,
    currentArticle: result.currentArticle,
    clicks:         result.clicks,
    finished:       result.finished,
    score:          result.score,
  });

  if (result.finished) {
    io.to(code).emit('player-finished', {
      username: player.username,
      clicks:   result.clicks,
      score:    result.score,
    });

    const finishedCount = room.contenders().filter(p => p.reachedEnd).length;
    if (finishedCount === 1 && !room.allFinished()) {
      const sprintMs = room.options.sprintSeconds * 1000;
      const expiresAt = Date.now() + sprintMs;
      room.sprintExpiresAt = expiresAt;
      io.to(code).emit('sprint-started', { expiresAt });
      room.schedulePhaseEnd(sprintMs, () => forceEndRound(io, code));
    }
  }

  if (room.allFinished()) {
    finishCurrentRound(io, code);
  }

  return result;
}

function handleGiveUp(io, socketId) {
  const room = getRoomBySocket(socketId);
  if (!room || room.state !== 'playing') return;
  const player = room.players.get(socketId);
  if (!player || player.finished || player.eliminated) return;

  player.finished   = true;
  player.finishTime = Date.now();
  player.score      = 0;
  player.gaveUp     = true;

  io.to(room.code).emit('player-moved', {
    socketId,
    username: player.username,
    clicks:   player.clicks,
    finished: true,
    score:    0,
    gaveUp:   true,
  });

  const stillPlaying = room.activePlayers().filter(p => !p.finished);
  const mustFinish = ['score', 'clicks', 'speedrun'].includes(room.options.mode) || room.contenders().some(p => p.reachedEnd);
  if (!mustFinish && stillPlaying.length === 1) {
    finishCurrentRound(io, room.code, { winnerSocketId: stillPlaying[0].socketId });
  } else if (room.allFinished()) {
    finishCurrentRound(io, room.code);
  }
}

function handleNavMove(io, socketId, toArticle) {
  const code = socketToRoom.get(socketId);
  if (!code) return null;
  const room = rooms.get(code);
  if (!room) return null;

  const result = room.handleNavMove(socketId, toArticle);
  if (!result) return null;

  const player = room.players.get(socketId);
  io.to(code).emit('player-moved', {
    socketId,
    username:       player.username,
    currentArticle: result.currentArticle,
    clicks:         result.clicks,
    finished:       false,
    score:          player.score,
  });

  return result;
}

function getRoomBySocket(socketId) {
  const code = socketToRoom.get(socketId);
  return code ? rooms.get(code) : null;
}

function getRoom(code) {
  return rooms.get(code ? code.toUpperCase() : '');
}

function kickPlayer(io, hostSocketId, targetSocketId) {
  const code = socketToRoom.get(hostSocketId);
  if (!code) return { error: 'Room not found' };
  const room = rooms.get(code);
  if (!room) return { error: 'Room not found' };
  if (room.hostSocketId !== hostSocketId) return { error: 'Only the host can remove players' };
  if (room.state !== 'lobby') return { error: 'Can only remove players before the match starts' };
  if (targetSocketId === hostSocketId) return { error: 'Cannot remove yourself' };
  if (!room.players.has(targetSocketId)) return { error: 'Player not found' };

  room.removePlayer(targetSocketId);
  socketToRoom.delete(targetSocketId);

  const targetSocket = io.sockets.sockets.get(targetSocketId);
  if (targetSocket) {
    targetSocket.emit('kicked');
    targetSocket.leave(code);
  }
  io.to(code).emit('room-updated', room.getPublicState());
  return { ok: true };
}

function handleToggleReady(io, socketId) {
  const code = socketToRoom.get(socketId);
  if (!code) return null;
  const room = rooms.get(code);
  if (!room) return null;
  const ready = room.toggleReady(socketId);
  if (ready === null) return null;
  io.to(code).emit('room-updated', room.getPublicState());
  if (room.options.matchmaking && room.players.size >= 2 && Array.from(room.players.values()).every(p => p.ready)) {
    startMatchmakingRoom(io, code);
  }
  return { ready };
}

function rematch(io, code, socketId) {
  const room = rooms.get(code);
  if (!room) return { error: 'Room not found' };
  if (room.hostSocketId !== socketId) return { error: 'Only the host can rematch' };
  if (room.options.ranked) return { error: 'Ranked matches cannot be rematched' };
  if (room.state !== 'results') return { error: 'The match is not over yet' };
  room.resetForRematch();
  io.to(code).emit('room-updated', room.getPublicState());
  return { ok: true };
}

module.exports = {
  eraseAccount: (userId, io) => {
    for (const room of rooms.values()) {
      if (room.recentChat) room.recentChat = room.recentChat.filter(message => message.userId !== userId);
      const sockets = [...room.playerAccounts].filter(([, id]) => id === userId).map(([socketId]) => socketId);
      for (const round of room.roundHistory) {
        round.results = round.results.filter(player => !sockets.includes(player.socketId));
        if (sockets.includes(round.winnerSocketId)) round.winnerSocketId = null;
        round.eliminatedThisRound = round.eliminatedThisRound.filter(id => !sockets.includes(id));
      }
      for (const socketId of sockets) {
        room.playerAccounts.delete(socketId);
        clearDisconnectTimer(room.code, socketId);
        leaveRoom(socketId, io);
      }
      if (sockets.length && rooms.has(room.code)) io.to(room.code).emit('room-updated', room.getPublicState());
    }
  },
  rematch,
  createRoom,
  joinRoom,
  leaveRoom,
  handleDisconnect,
  attemptReconnect,
  endIfOneLeft,
  startGame,
  handleClick,
  handleNavMove,
  handleGiveUp,
  handleSkipVote,
  handleContinueVote,
  kickPlayer,
  handleToggleReady,
  finishCurrentRound,
  armMatchmakingStartTimer,
  startMatchmakingRoom,
  getRoomBySocket,
  getRoom,
};
