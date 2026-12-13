import { io } from 'socket.io-client';
import { NATIVE_APP, API_ORIGIN } from './platform';

const SERVER_URL = NATIVE_APP ? API_ORIGIN : (import.meta.env.VITE_SERVER_URL || window.location.origin);
const GUEST_USER = { userId: null, username: 'Guest', isPro: false };

let socket = null;
let authKey = '';
export function resumeSocket() { if (socket && !socket.connected) socket.connect(); }

function makeAuth(user = null) {
  return { user: user || GUEST_USER, token: null };
}

function keyFor(auth) {
  return auth.user?.userId || 'guest';
}

export function getSocket(user = null) {
  if (!socket) {
    const auth = makeAuth(user);
    authKey = keyFor(auth);
    socket = io(SERVER_URL, { autoConnect: false, auth });
  }
  return socket;
}

export function connectSocket(user, getToken) {
  const s = getSocket(user);
  const auth = makeAuth(user);
  const nextKey = keyFor(auth);

  if (s.connected && authKey !== nextKey) {
    s.disconnect();
  }

  // Sign-in tokens expire within about a minute, so each reconnect needs a new one.
  s.auth = callback => {
    if (!auth.user?.userId) return callback(auth);
    getToken().then(token => callback({ ...auth, token })).catch(() => callback(auth));
  };
  authKey = nextKey;
  if (!s.connected) s.connect();
  return s;
}

export function disconnectSocket() {
  if (socket?.connected) socket.disconnect();
  socket = null;
  authKey = '';
}
