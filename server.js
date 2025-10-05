    const express = require('express');
    const http = require('http');
    const { Server } = require('socket.io');
    const { v4: uuidv4 } = require('uuid');
    const path = require('path');

    const app = express();
    const server = http.createServer(app);
    const io = new Server(server);

    app.use(express.static('public'));

// Room structure stored in-memory
// rooms: Map<roomName, { name, private, password, users: Map(socketId -> {username,avatar,admin}), messages: [], votes: Map(targetId -> {yes:Set, no:Set}), voteActive:false, voteEnds:number, voteCooldownUntil:number, bans: Map(username->expiry), maxUsers:number, creatorId }>
const rooms = new Map();

function ensureRoom(name) {
  if (!rooms.has(name)) {
    rooms.set(name, {
      name,
      private: false,
      password: null,
      users: new Map(),
      messages: [],
      votes: new Map(),
      voteActive: false,
      voteEnds: 0,
      voteCooldownUntil: 0,
      bans: new Map(),
      maxUsers: 50,
      creatorId: null
    });
  }
  return rooms.get(name);
}

function listPublicRooms() {
  const out = [];
  for (const [k, r] of rooms.entries()) {
    if (!r.private) {
      out.push({ name: r.name, count: r.users.size });
    }
  }
  return out;
}

app.get('/rooms', (req, res) => {
  res.json({ rooms: listPublicRooms() });
});

io.on('connection', (socket) => {
  console.log('conn', socket.id);

  socket.on('createOrJoin', ({ username, avatar, room, makePrivate, password, maxUsers }) => {
    try {
      username = (username||'Guest').slice(0,32);
      room = (room||'General').slice(0,64);
      const r = ensureRoom(room);

      // Check ban by username
      const banExpiry = r.bans.get(username);
      if (banExpiry && banExpiry > Date.now()) {
        socket.emit('joinError', { message: 'You are temporarily banned from this room.' });
        return;
      } else if (banExpiry) {
        r.bans.delete(username);
      }

      // Prevent duplicate usernames
      for (const u of r.users.values()) {
        if (u.username === username) {
          socket.emit('joinError', { message: 'That username is already in use in this room.' });
          return;
        }
      }

      // Enforce max users
      if (r.users.size >= (maxUsers || r.maxUsers)) {
        socket.emit('joinError', { message: 'Room is full.' });
        return;
      }

      // If room private and has password set, require it unless creator is creating
      if (r.private && r.password && r.password !== password) {
        socket.emit('joinError', { message: 'Incorrect password for private room.' });
        return;
      }

      // If creating with private flag, set room private and password
      if (makePrivate) {
        r.private = true;
        r.password = password || null;
      }

      // set creator if none
      if (!r.creatorId) {
        r.creatorId = socket.id;
      }

      // set maxUsers if creator passed it
      if (maxUsers && socket.id === r.creatorId) {
        r.maxUsers = Math.max(1, Math.min(200, parseInt(maxUsers) || r.maxUsers));
      }

      // store socket data
      socket.data.username = username;
      socket.data.avatar = avatar || 'avatars/av1.svg';
      socket.data.room = room;

      socket.join(room);
      r.users.set(socket.id, { username, avatar: socket.data.avatar, admin: socket.id === r.creatorId });

      // Send history (ephemeral)
      socket.emit('roomJoined', { room: r.name, messages: r.messages, maxUsers: r.maxUsers, private: r.private });

      // Announce join
      const joinMsg = { id: uuidv4(), user: 'System', avatar: null, text: `${username} joined`, ts: Date.now(), system: true };
      r.messages.push(joinMsg);
      io.to(room).emit('message', joinMsg);

      // Broadcast users list
      io.to(room).emit('users', Array.from(r.users.entries()).map(([id,u])=>({ id, username:u.username, avatar:u.avatar, admin:u.admin })));

    } catch (err) {
      console.error('createOrJoin error', err);
      socket.emit('joinError', { message: 'Failed to join room.' });
    }
  });

  socket.on('setMaxUsers', ({ room, max }) => {
    const r = rooms.get(room);
    if (!r) return;
    if (socket.id !== r.creatorId) {
      socket.emit('actionError', { message: 'Only the room creator can change the max user limit.' });
      return;
    }
    r.maxUsers = Math.max(1, Math.min(200, parseInt(max) || r.maxUsers));
    io.to(room).emit('maxUsersChanged', { maxUsers: r.maxUsers });
  });

  socket.on('sendMessage', (text) => {
    const room = socket.data.room;
    if (!room) return;
    const r = rooms.get(room);
    if (!r) return;
    const msg = { id: uuidv4(), user: socket.data.username||'Guest', avatar: socket.data.avatar||null, text: String(text).slice(0,1000), ts: Date.now() };
    r.messages.push(msg);
    io.to(room).emit('message', msg);
  });

  socket.on('startVote', ({ targetId }) => {
    const room = socket.data.room;
    if (!room) return;
    const r = rooms.get(room);
    if (!r) return;

    // cooldown check
    if (r.voteCooldownUntil && r.voteCooldownUntil > Date.now()) {
      socket.emit('actionError', { message: 'Votes are on cooldown in this room.' });
      return;
    }

    if (r.voteActive) {
      socket.emit('actionError', { message: 'A vote is already active.' });
      return;
    }

    if (!r.users.has(targetId)) {
      socket.emit('actionError', { message: 'Target not found.' });
      return;
    }

    // No voting against self
    if (targetId === socket.id) {
      socket.emit('actionError', { message: "You can't start a vote against yourself." });
      return;
    }

    // initialize vote
    const voteObj = { yes: new Set(), no: new Set(), targetId };
    r.votes.set(targetId, voteObj);
    r.voteActive = true;
    r.voteEnds = Date.now() + 60*1000; // 1 minute
    io.to(room).emit('voteStarted', { targetId, endsAt: r.voteEnds, targetName: r.users.get(targetId).username });

    // helper to finish vote
    const finishVote = () => {
      if (!r.voteActive) return;
      const v = r.votes.get(targetId);
      const total = r.users.size;
      const yes = v ? v.yes.size : 0;
      const no = v ? v.no.size : 0;
      // if majority >50% yes -> kick
      const kicked = (yes > total / 2);
      if (kicked) {
        const victim = r.users.get(targetId);
        if (victim) {
          // ban by username for 3 minutes
          const banExpiry = Date.now() + 3*60*1000;
          r.bans.set(victim.username, banExpiry);

          // notify and kick
          io.to(room).emit('message', { id: uuidv4(), user: 'System', avatar: null, text: `${victim.username} was kicked by vote.`, ts: Date.now(), system: true });
          io.to(targetId).emit('kicked', { reason: 'vote' });
          // ensure socket leaves
          try { io.sockets.sockets.get(targetId)?.leave(room); } catch(e){}
          r.users.delete(targetId);
        }
      } else {
        io.to(room).emit('message', { id: uuidv4(), user: 'System', avatar: null, text: `Vote ended: not enough votes to kick.`, ts: Date.now(), system: true });
      }
      // cleanup vote
      r.votes.delete(targetId);
      r.voteActive = false;
      r.voteEnds = 0;
      r.voteCooldownUntil = Date.now() + 3*60*1000; // 3 minute cooldown
      // update users list and possibly delete room if empty
      io.to(room).emit('users', Array.from(r.users.entries()).map(([id,u])=>({ id, username:u.username, avatar:u.avatar, admin:u.admin })));
      if (r.users.size === 0) {
        rooms.delete(r.name);
        return;
      }
    };

    // set timer to finish vote
    setTimeout(() => {
      finishVote();
    }, 60*1000);
  });

  socket.on('vote', ({ targetId, choice }) => {
    const room = socket.data.room;
    if (!room) return;
    const r = rooms.get(room);
    if (!r) return;
    if (!r.voteActive) {
      socket.emit('actionError', { message: 'No active vote.' });
      return;
    }
    const v = r.votes.get(targetId);
    if (!v) {
      socket.emit('actionError', { message: 'Vote target not found.' });
      return;
    }
    // prevent double voting by same socket: remove from both sets first
    v.yes.delete(socket.id);
    v.no.delete(socket.id);
    if (choice === 'yes') v.yes.add(socket.id);
    else v.no.add(socket.id);

    io.to(room).emit('voteUpdate', { targetId, yes: v.yes.size, no: v.no.size });

    // if everyone voted, end early
    const total = r.users.size;
    const votesCount = v.yes.size + v.no.size;
    if (votesCount >= total) {
      // finish immediately
      // call finish routine (reuse by just invoking startVote's closure? we'll implement small finish here)
      const yes = v.yes.size;
      const kicked = (yes > total / 2);
      if (kicked) {
        const victim = r.users.get(targetId);
        if (victim) {
          const banExpiry = Date.now() + 3*60*1000;
          r.bans.set(victim.username, banExpiry);
          io.to(room).emit('message', { id: uuidv4(), user: 'System', avatar: null, text: `${victim.username} was kicked by vote.`, ts: Date.now(), system: true });
          io.to(targetId).emit('kicked', { reason: 'vote' });
          try { io.sockets.sockets.get(targetId)?.leave(room); } catch(e){} 
          r.users.delete(targetId);
        }
      } else {
        io.to(room).emit('message', { id: uuidv4(), user: 'System', avatar: null, text: `Vote ended: not enough votes to kick.`, ts: Date.now(), system: true });
      }
      r.votes.delete(targetId);
      r.voteActive = false;
      r.voteEnds = 0;
      r.voteCooldownUntil = Date.now() + 3*60*1000;
      io.to(room).emit('users', Array.from(r.users.entries()).map(([id,u])=>({ id, username:u.username, avatar:u.avatar, admin:u.admin })));
      if (r.users.size === 0) {
        rooms.delete(r.name);
        return;
      }
    }
  });

  socket.on('kickUser', ({ targetId }) => {
    const room = socket.data.room;
    if (!room) return;
    const r = rooms.get(room);
    if (!r) return;
    // only admin can kick manually
    if (socket.id !== r.creatorId) {
      socket.emit('actionError', { message: 'Only room creator can kick manually.' });
      return;
    }
    if (!r.users.has(targetId)) return;
    const victim = r.users.get(targetId);
    r.bans.set(victim.username, Date.now() + 3*60*1000); // short ban too
    io.to(room).emit('message', { id: uuidv4(), user: 'System', avatar: null, text: `${victim.username} was kicked by room creator.`, ts: Date.now(), system: true });
    io.to(targetId).emit('kicked', { reason: 'creator' });
    try { io.sockets.sockets.get(targetId)?.leave(room); } catch(e){}
    r.users.delete(targetId);
    io.to(room).emit('users', Array.from(r.users.entries()).map(([id,u])=>({ id, username:u.username, avatar:u.avatar, admin:u.admin })));
    if (r.users.size === 0) {
      rooms.delete(r.name);
      return;
    }
  });

  socket.on('leaveRoom', () => {
    const room = socket.data.room;
    if (!room) return;
    const r = rooms.get(room);
    if (!r) return;
    r.users.delete(socket.id);
    socket.leave(room);
    io.to(room).emit('message', { id: uuidv4(), user: 'System', avatar: null, text: `${socket.data.username || 'Guest'} left`, ts: Date.now(), system: true });
    // if creator left, assign new creator/admin
    if (socket.id === r.creatorId) {
      const first = r.users.keys().next();
      if (!first.done) {
        r.creatorId = first.value;
        const u = r.users.get(first.value);
        if (u) u.admin = true;
        io.to(room).emit('message', { id: uuidv4(), user: 'System', avatar: null, text: `${u.username} is now the room creator.`, ts: Date.now(), system: true });
      } else {
        // empty room: delete
        rooms.delete(r.name);
      }
    }
    socket.data.room = null;
    io.to(room).emit('users', Array.from(r.users.entries()).map(([id,u])=>({ id, username:u.username, avatar:u.avatar, admin:u.admin })));
  });

  socket.on('disconnect', () => {
    const room = socket.data.room;
    if (!room) return;
    const r = rooms.get(room);
    if (!r) return;
    r.users.delete(socket.id);
    io.to(room).emit('message', { id: uuidv4(), user: 'System', avatar: null, text: `${socket.data.username || 'Guest'} disconnected`, ts: Date.now(), system: true });
    // if creator left, assign new creator/admin
    if (socket.id === r.creatorId) {
      const first = r.users.keys().next();
      if (!first.done) {
        r.creatorId = first.value;
        const u = r.users.get(first.value);
        if (u) u.admin = true;
        io.to(room).emit('message', { id: uuidv4(), user: 'System', avatar: null, text: `${u.username} is now the room creator.`, ts: Date.now(), system: true });
      } else {
        // empty room: delete
        rooms.delete(r.name);
      }
    }
    socket.data.room = null;
    if (r) io.to(room).emit('users', Array.from(r.users.entries()).map(([id,u])=>({ id, username:u.username, avatar:u.avatar, admin:u.admin })));
  });

});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Sadya running on', PORT));
